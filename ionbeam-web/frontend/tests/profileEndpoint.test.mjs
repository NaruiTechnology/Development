import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "vite";

test("simulation endpoint waits for confirmed gray evidence, honors extra passes and guards missing evidence", async () => {
  const vite = await createServer({server: {middlewareMode: true}, appType: "custom", logLevel: "silent"});
  try {
    const {simulationEndpointStep} = await vite.ssrLoadModule("/src/lib/profileEndpoint.ts");
    const config = {targetFrame: 3, passesPerFrame: 2, extraPasses: 2};
    const sample = (pass, gray, jump) => ({pass, estimatedDepthNM: null, cumulativeDose: pass, grayLevel: gray,
      referenceRelativeGray: gray, contrastJump: jump, referenceThreshold: 5, regions: []});
    const frames = [sample(0, 10, null), sample(1, 10, 0), sample(4, 30, 20)];
    let state = {confirmedPass: null, result: "tracking"};
    state = simulationEndpointStep(config, state, frames, 4);
    assert.equal(state.result, "tracking");
    frames.push(sample(5, 30, 0));
    state = simulationEndpointStep(config, state, frames, 5);
    assert.equal(state.confirmedPass, 5);
    assert.equal(simulationEndpointStep(config, state, frames, 6).result, "tracking");
    assert.equal(simulationEndpointStep(config, state, frames, 7).result, "target");
    assert.equal(simulationEndpointStep(config, {confirmedPass: null, result: "tracking"}, [], 9).result, "guard");
  } finally { await vite.close(); }
});

test("recess converts layer thickness to whole passes and handles missing calibration", async () => {
  const vite = await createServer({server: {middlewareMode: true}, appType: "custom", logLevel: "silent"});
  try {
    const {recessPassCount, recessSchedule} = await vite.ssrLoadModule("/src/lib/profileEndpoint.ts");
    assert.deepEqual(recessSchedule(1.4, 9, 2), {passes: 2, dose: 2.8, finalDwell: 3});
    assert.deepEqual(recessSchedule(0.01, 9, 2), {passes: 0, dose: 0, finalDwell: null});
    assert.deepEqual(recessSchedule(2, 9, 2), {passes: 2, dose: 4, finalDwell: 9});
    assert.equal(recessPassCount(35, 10, 110, 4, 5), 9);
    assert.equal(recessPassCount(50, 0.1, 0.7, 0.1, 6), 3);
    assert.equal(recessPassCount(0, null, null, null, 0), 0);
    assert.equal(recessPassCount(35, null, null, null, 10), 4);
    assert.equal(recessPassCount(50, 20, 10, 1, 5), null);
    assert.equal(recessPassCount(50, 10, 10, 1, 0), null);
  } finally { await vite.close(); }
});
