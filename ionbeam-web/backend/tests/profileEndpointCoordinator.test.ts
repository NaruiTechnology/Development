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

import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {runQualifiedRecess, type DeliveryReceipt} from "../src/profileEndpointCoordinator";
import {productionRecess} from "../src/recessProduction";

const recess = {equipment:"sim-1", node:"test", pattern:"box", material:"fixture", geometry:"g1",
  target:"boundary:2", calibration:"c1", operator:"tester", doseTolerance:0.01, percent:35, currentPA:100,
  sampleUS:1, dwell:9, minDwell:0, maxDwell:65535, cellUM2:0.00001, layerNM:400, removalUM3PerNC:1};
function calibrated() {
  const {adapter,calls} = fixture();
  const receipt = (operation: DeliveryReceipt["operation"], pass: number, dwell?: number): DeliveryReceipt =>
    ({operation, pass, dwell, runId:plan.runId, measured:true, selectorEvent:"release_acknowledged"});
  adapter.baseline = async () => ({dose:.1,sample:0,receipt:receipt("baseline",0)});
  adapter.expose = async pass => ({dose:.1,complete:true,receipt:receipt("expose",pass,9)});
  adapter.capture = async pass => ({dose:.1,sample:pass,receipt:receipt("capture",pass)});
  adapter.verifyRecess = async () => true;
  adapter.decide = async pass => pass === 2
    ? {kind:"target",confirmedTarget:recess.target,referenceVersion:plan.referenceVersion} : {kind:"continue"};
  adapter.exposeRecess = async (pass,dwell) => {
    calls.push("tail:" + pass + ":" + dwell);
    return {dose:(dwell+1)/100,complete:true,receipt:receipt("recess",pass,dwell)};
  };
  return {adapter,calls};
}
test("recess uses calibrated timing and rejects unachievable settings", () => {
  const result = productionRecess(plan,recess);
  assert.equal(result.passes,2);
  assert.equal(result.finalDwell,3);
  assert.ok(Math.abs(result.effective-35)<1e-9);
  for (const invalid of [{minDwell:4},{percent:0.01},{percent:101},{sampleUS:0},{calibration:""},{layerNM:NaN}])
    assert.throws(() => productionRecess(plan,{...recess,...invalid}));
});
test("unconfirmed target, registration loss and insufficient allowance never deliver a tail", async () => {
  for (const failure of ["target","registration","dose","passes","missing"]) {
    const {adapter,calls} = calibrated();
    if (failure === "target") adapter.decide = async () => ({kind:"target"});
    if (failure === "registration") adapter.verifyRecess = async (_,p) => p < 2;
    if (failure === "missing") delete adapter.exposeRecess;
    const run = new ProfileEndpointCoordinator({...plan,recess,
      hardDoseLimit:failure === "dose" ? 2 : 5, maxPasses:failure === "passes" ? 3 : 5},adapter);
    const result = await run.run();
    assert.ok(["fault","hold"].includes(result.status));
    assert.equal(calls.some(x=>x.startsWith("tail:")),false);
  }
});
test("uncertain recess delivery faults before the next pass", async () => {
  const {adapter,calls} = calibrated();
  adapter.exposeRecess = async () => ({dose:0,complete:false});
  const result = await new ProfileEndpointCoordinator({...plan,recess},adapter).run();
  assert.equal(result.status,"fault");
  assert.match(result.reason,/uncertain/);
  assert.equal(calls.includes("audit:recess-start:4"),false);
});
test("production entry defaults locked and journals each qualified fixture pass once", async () => {
  const {adapter,calls} = calibrated();
  const directory = await mkdtemp(join(tmpdir(),"recess-audit-"));
  const prior = process.env.IONBEAM_PRODUCTION_RECESS;
  const start = () => runQualifiedRecess({...plan,recess},adapter,directory,new AbortController().signal);
  try {
    delete process.env.IONBEAM_PRODUCTION_RECESS;
    await assert.rejects(start(),/locked/);
    assert.deepEqual(calls,[]);
    process.env.IONBEAM_PRODUCTION_RECESS="1";
    const result = await start();
    assert.equal(result.status,"target");
    assert.deepEqual(calls.filter(x=>x.startsWith("tail:")),["tail:3:9","tail:4:3"]);
    const records = (await readFile(join(directory,"run-1.jsonl"),"utf8")).trim().split("\n").map(row=>JSON.parse(row).value);
    assert.equal(records[0].schedule.finalDwellUS,4);
    assert.deepEqual(records.filter(x=>x.kind==="recess-complete").map(x=>x.delivered),[.1,.04]);
    assert.equal(records.at(-1).result.blankVerified,true);
    await assert.rejects(start(),/EEXIST/);
  } finally {
    if (prior === undefined) delete process.env.IONBEAM_PRODUCTION_RECESS;
    else process.env.IONBEAM_PRODUCTION_RECESS=prior;
    await rm(directory,{recursive:true,force:true});
  }
});

test("release acknowledgements, physical measurement and correct pass identity are all required", async () => {
  for (const change of [{runId:"stale"},{pass:1},{operation:"capture" as const},{measured:false},
      {selectorEvent:"release_unconfirmed"},{dwell:0},{selectorEvent:"release_failed"}]) {
    const {adapter,calls} = calibrated();
    const expose = adapter.exposeRecess!;
    adapter.exposeRecess = async (...args) => {
      const value = await expose(...args);
      return {...value,receipt:{...value.receipt!,...change}};
    };
    const result = await new ProfileEndpointCoordinator({...plan,recess},adapter).run();
    assert.equal(result.status,"fault");
    assert.match(result.reason,/receipt/);
    assert.equal(calls.includes("tail:4:3"),false);
  }
});
test("a reported complete scan with unexpected charge prevents another pass", async () => {
  const {adapter,calls} = calibrated();
  const expose = adapter.exposeRecess!;
  adapter.exposeRecess = async (...args) => ({...await expose(...args),dose:.15});
  const result = await new ProfileEndpointCoordinator({...plan,recess},adapter).run();
  assert.equal(result.status,"fault");
  assert.match(result.reason,/tolerance/);
  assert.equal(calls.includes("tail:4:3"),false);
});
