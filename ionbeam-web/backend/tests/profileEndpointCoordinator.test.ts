import test from "node:test";
import assert from "node:assert/strict";
import {ProfileEndpointCoordinator, type EndpointAdapter, type EndpointPlan} from "../src/profileEndpointCoordinator";

const plan: EndpointPlan = {runId: "run-1", referenceVersion: "ref-1", controllerVersion: "ctrl-1",
  hardDoseLimit: 5, maxPassDose: 1, maxProfileDose: .1, maxPasses: 5};
function fixture() {
  const calls: string[] = [];
  const adapter: EndpointAdapter<number> = {
    acquireLease: async () => { calls.push("lease"); }, releaseLease: async () => { calls.push("release"); },
    validate: async () => { calls.push("validate"); }, blankAndVerify: async () => { calls.push("blank"); return true; },
    baseline: async () => { calls.push("baseline"); return {dose: .1, sample: 0}; },
    expose: async pass => { calls.push(`expose:${pass}`); return {dose: 1, complete: true}; },
    capture: async pass => { calls.push(`capture:${pass}`); return {dose: .1, sample: pass}; },
    decide: async pass => { calls.push(`decide:${pass}`); return {kind: pass === 2 ? "target" : "continue"}; },
    audit: async event => { calls.push(`audit:${event.kind}:${event.pass}`); }, abort: async () => { calls.push("abort"); },
  };
  return {calls, adapter};
}

test("endpoint serializes capture, decision and durable audit before the next pass", async () => {
  const {calls, adapter} = fixture();
  const coordinator = new ProfileEndpointCoordinator(plan, adapter);
  const result = await coordinator.run();
  assert.equal(result.status, "target"); assert.equal(result.pass, 2); assert.equal(result.blankVerified, true);
  assert.ok(calls.indexOf("capture:1") < calls.indexOf("decide:1"));
  assert.ok(calls.indexOf("audit:decision:1") < calls.indexOf("expose:2"));
  assert.deepEqual(calls.slice(-3), ["blank", "release", "audit:terminal:2"]);
  await coordinator.requestStop(); assert.equal(calls.includes("abort"), false);
  await assert.rejects(() => coordinator.run(), /already started/);
});

test("guard, partial delivery and unverified blank never report target", async () => {
  const a = fixture();
  const held = await new ProfileEndpointCoordinator({...plan, hardDoseLimit: 1.1}, a.adapter).run();
  assert.equal(held.status, "hold"); assert.equal(a.calls.some(x => x.startsWith("expose:")), false);
  const b = fixture(); b.adapter.expose = async () => ({dose: .5, complete: false});
  const partial = await new ProfileEndpointCoordinator(plan, b.adapter).run();
  assert.equal(partial.status, "fault"); assert.equal(partial.pass, 0); assert.equal(partial.dose, .6);
  const c = fixture(); c.adapter.blankAndVerify = async () => false;
  const fault = await new ProfileEndpointCoordinator(plan, c.adapter).run();
  assert.equal(fault.status, "fault"); assert.equal(fault.blankVerified, false);
  assert.equal(c.calls.some(x => x.startsWith("expose:")), false);
});

test("audit failure stops the run and still requests blank", async () => {
  const {calls, adapter} = fixture();
  adapter.audit = async event => { calls.push(`audit:${event.kind}:${event.pass}`); if (event.kind === "decision") throw new Error("audit unavailable"); };
  const result = await new ProfileEndpointCoordinator(plan, adapter).run();
  assert.equal(result.status, "fault"); assert.match(result.reason, /audit unavailable/);
  assert.equal(calls.includes("expose:2"), false); assert.equal(result.blankVerified, true);
});

test("stopping during an unacknowledged pass records an uncertain-delivery fault", async () => {
  const {calls, adapter} = fixture();
  let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  adapter.expose = async (_pass, signal) => {
    calls.push("expose:pending"); started();
    return await new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")), {once: true}));
  };
  const coordinator = new ProfileEndpointCoordinator(plan, adapter);
  const pending = coordinator.run(); await entered; await coordinator.requestStop();
  const result = await pending;
  assert.equal(result.status, "fault"); assert.match(result.reason, /uncertain/);
  assert.equal(result.blankVerified, true); assert.ok(calls.includes("abort"));
  assert.equal(calls.some(x => x.startsWith("capture:")), false);
});

test("operator stop racing with target audit is not reported as target", async () => {
  const {adapter} = fixture();
  adapter.decide = async () => ({kind: "target"});
  let entered!: () => void, release!: () => void;
  const auditing = new Promise<void>(resolve => { entered = resolve; });
  const resume = new Promise<void>(resolve => { release = resolve; });
  adapter.audit = async event => { if (event.kind === "decision") { entered(); await resume; } };
  const coordinator = new ProfileEndpointCoordinator(plan, adapter);
  const pending = coordinator.run(); await auditing; await coordinator.requestStop(); release();
  const result = await pending;
  assert.equal(result.status, "stopped"); assert.equal(result.blankVerified, true);
});
