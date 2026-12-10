import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "vite";

test("gray layer profile gate: simulation only, Select rows highlight, no selection bails out", async () => {
  const vite = await createServer({configFile: false, server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  try {
    const {profileExposureGateApplies, profileExposureGateDecision, profilePointReached} = await vite.ssrLoadModule("/src/lib/profileScope.ts");
    const {default: reducer, exposurePreparing, profileGatePublished, profileHighlightSet, profileRunStarted} =
      await vite.ssrLoadModule("/src/store/exposureSlice.ts");

    const base = {isProduction: false, profileSwitchOn: true, model: "SolidBoxModel", technologyNode: "7"};
    assert.equal(profileExposureGateApplies(base), true);
    assert.equal(profileExposureGateApplies({...base, isProduction: true}), false, "IsProduction == true is never gated");
    assert.equal(profileExposureGateApplies({...base, isProduction: undefined}), false, "unknown mode is not simulation");
    assert.equal(profileExposureGateApplies({...base, profileSwitchOn: false}), false, "slide switch off");
    assert.equal(profileExposureGateApplies({...base, technologyNode: null}), false, "no Tech node selected");
    assert.equal(profileExposureGateApplies({...base, model: "StairCutModel"}), false, "Stair Cut has no Create profile switch");

    assert.deepEqual(profileExposureGateDecision({status: "unavailable", selectedRows: []}), {kind: "proceed"});
    assert.deepEqual(profileExposureGateDecision({status: "available", selectedRows: ["pass:3:after"]}),
      {kind: "highlight", rows: ["pass:3:after"]});
    assert.deepEqual(profileExposureGateDecision({status: "available", selectedRows: []}), {kind: "bail", reason: "noSelection"});
    assert.deepEqual(profileExposureGateDecision({status: "error", selectedRows: ["pass:3:after"]}), {kind: "bail", reason: "unverified"});
    assert.deepEqual(profileExposureGateDecision({status: "loading", selectedRows: []}), {kind: "bail", reason: "unverified"});
    assert.deepEqual(profileExposureGateDecision(undefined), {kind: "bail", reason: "unverified"});

    const pass = n => ({pass: n}), frame = n => ({image: `${n}.png`, replayIndex: n});
    assert.equal(profilePointReached([], pass(0), 0), false, "no progress yet");
    assert.equal(profilePointReached([pass(0), pass(3)], pass(3), 5), true, "same pass reached");
    assert.equal(profilePointReached([pass(0), pass(3)], pass(4), 1), false, "pass not reached yet");
    assert.equal(profilePointReached([pass(0), pass(6)], pass(4), 9), true, "a capture interval can step past the point");
    assert.equal(profilePointReached([frame(0), frame(1)], frame(1), 1), true);
    assert.equal(profilePointReached([frame(0)], frame(1), 1), false);
    assert.equal(profilePointReached([frame(0), frame(1)], pass(7), 1), true, "mixed kinds compare plot order");
    assert.equal(profilePointReached([frame(0), frame(1)], pass(7), 2), false);
    assert.equal(profilePointReached([pass(0)], undefined, -1), false, "a missing Before point is never reached");

    let state = reducer(undefined, {type: "init"});
    assert.deepEqual(state.profileGates, {});
    assert.equal(state.profileHighlight, null);
    const key = JSON.stringify(["R1", 1, "7", "solidBox"]);
    state = reducer(state, profileGatePublished({key, gate: {status: "available", selectedRows: ["frame:2:before"]}}));
    assert.deepEqual(state.profileGates[key], {status: "available", selectedRows: ["frame:2:before"]});
    state = reducer(state, profileHighlightSet({key, rows: ["frame:2:before"]}));
    assert.deepEqual(state.profileHighlight, {key, rows: ["frame:2:before"], tracking: false});
    state = reducer(state, profileRunStarted({key: JSON.stringify(["other"]), patternKey: "other"}));
    assert.equal(state.profileHighlight.tracking, false, "another card's run does not count");
    state = reducer(state, profileRunStarted({key, patternKey: "solidBox"}));
    assert.equal(state.profileHighlight.tracking, true, "this run's samples count from now on");
    state = reducer(state, exposurePreparing());
    assert.equal(state.profileHighlight, null, "each Start re-evaluates the highlight");
    state = reducer(state, profileGatePublished({key, gate: null}));
    assert.equal(key in state.profileGates, false, "an unmounted Profile card withdraws its report");
  } finally {
    await vite.close();
  }
});
