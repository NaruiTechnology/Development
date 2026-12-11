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

test("reference controller matches ordered gray evidence and holds on unsafe input", async () => {
  const vite = await createServer({server: {middlewareMode: true}, appType: "custom", logLevel: "silent"});
  try {
    const {buildGrayEndpointReference, grayEndpointStep} = await vite.ssrLoadModule("/src/lib/profileEndpoint.ts");
    const sample = (pass, gray, jump) => ({pass, estimatedDepthNM: null, cumulativeDose: pass, grayLevel: gray,
      referenceRelativeGray: gray, contrastJump: jump, referenceThreshold: 5, regions: []});
    const samples = [sample(0, 10, null), sample(1, 10, 0), sample(4, 30, 20), sample(5, 30, 0)];
    assert.throws(() => buildGrayEndpointReference({samples}, "box"), /pattern/);
    assert.throws(() => buildGrayEndpointReference({samples, patternKey: "other"}, "box"), /pattern/);
    const ref = buildGrayEndpointReference({samples, patternKey: "box"}, "box");
    assert.deepEqual(ref.boundaries, [{pass: 4, dose: 4, direction: 1}]);
    assert.throws(() => buildGrayEndpointReference({samples, patternKey: "box", transitionSettings:
      {"pass:4:after": {selected: true, action: "link"}}}, "box"), /no confirmed/);
    const initial = {next: 0, lastEventPass: -1, result: "tracking"};
    assert.equal(grayEndpointStep(ref, 0, .35, initial, samples).result, "target");
    assert.equal(grayEndpointStep(ref, 0, .35, initial, [...samples.slice(0, -1), {...samples[3], alignmentUnavailable: true}]).reason, "Alignment unavailable");
    const wrong = samples.map(s => ({...s})); wrong[2].contrastJump = -20;
    assert.equal(grayEndpointStep(ref, 0, .35, initial, wrong).result, "tracking");
    assert.equal(grayEndpointStep(ref, 0, .35, initial, [sample(7, 10, 0)]).reason, "Dose guard");
  } finally { await vite.close(); }
});

test("saved replay profiles can be played with explicit simulated dose", async () => {
  const vite = await createServer({server: {middlewareMode: true}, appType: "custom", logLevel: "silent"});
  try {
    const {prepareProfilePlayback, grayEndpointStep} = await vite.ssrLoadModule("/src/lib/profileEndpoint.ts");
    const sample = (replayIndex, gray, jump) => ({image: `${replayIndex + 1}.png`, replayIndex, recordedDepthNM: null,
      grayLevel: gray, referenceRelativeGray: gray, contrastJump: jump, referenceThreshold: 5, regions: []});
    const document = {samples: [sample(0, 10, null), sample(1, 10, 0), sample(2, 30, 20), sample(3, 30, 0)]};
    const replay = prepareProfilePlayback(document, "box");
    assert.equal(replay.syntheticDose, true);
    assert.deepEqual(replay.reference.boundaries, [{pass: 2, dose: 2, direction: 1}]);
    let state = {next: 0, lastEventPass: -1, result: "tracking"};
    for (let count = 1; count <= replay.samples.length && state.result === "tracking"; count++)
      state = grayEndpointStep(replay.reference, 0, 1, state, replay.samples.slice(0, count));
    assert.equal(state.result, "target");
  } finally { await vite.close(); }
});

test("saved controller keeps extra passes and applies the dose guard after confirmation", async () => {
  const vite = await createServer({server: {middlewareMode: true}, appType: "custom", logLevel: "silent"});
  try {
    const {buildProfileSeries} = await vite.ssrLoadModule("/src/lib/profileSeries.ts");
    const {grayEndpointStep} = await vite.ssrLoadModule("/src/lib/profileEndpoint.ts");
    const sample = (pass, gray, jump) => ({pass, estimatedDepthNM: null, cumulativeDose: pass, grayLevel: gray,
      referenceRelativeGray: gray, contrastJump: jump, referenceThreshold: 5, regions: []});
    const samples = [sample(0, 10, null), sample(1, 10, 0), sample(4, 30, 20), sample(5, 30, 0)];
    const controller = {target: "pass:4", tolerance: .9, extraPasses: 2, doseGuard: 7};
    assert.deepEqual(buildProfileSeries({samples, controller}).controller, controller);
    const ref = {patternKey: "box", boundaries: [{pass: 4, dose: 4, direction: 1}]};
    let state = grayEndpointStep(ref, 0, .9, {next: 0, lastEventPass: -1, result: "tracking"}, samples, 2, 7);
    assert.equal(state.result, "tracking");
    assert.equal(state.confirmedPass, 5);
    state = grayEndpointStep(ref, 0, .9, state, [...samples, sample(6, 30, 0)], 2, 7);
    assert.equal(state.result, "tracking");
    assert.equal(grayEndpointStep(ref, 0, .9, state, [...samples, sample(7, 30, 0)], 2, 7).result, "target");
    assert.equal(grayEndpointStep(ref, 0, .9, state, [...samples, sample(8, 30, 0)], 2, 7).reason, "Dose guard");
  } finally { await vite.close(); }
});
