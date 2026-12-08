import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "vite";

test("profile creation is opt-in, excludes Stair Cut, and captures the final pass", async () => {
  const vite = await createServer({configFile: false, server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  try {
    const {shouldCreateProfile, shouldCaptureProfilePass} = await vite.ssrLoadModule("/src/lib/profileScope.ts");
    const {default: reducer, setProfileCreation, setProfileCaptureInterval, exposurePreparing} =
      await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    let state = reducer(undefined, {type: "init"});
    assert.equal(state.profileCreation, false);
    assert.equal(shouldCreateProfile(true, state.profileCreation, "SolidBoxModel"), false);
    state = reducer(state, setProfileCreation(true));
    for (const model of ["SolidBoxModel", "OpenBoxModel", "LineModel", "CleaningLineModel", "CircleModel", "RingModel", "FreeHandModel"])
      assert.equal(shouldCreateProfile(true, state.profileCreation, model), true, model);
    assert.equal(shouldCreateProfile(true, state.profileCreation, "StairCutModel"), false);
    assert.equal(shouldCreateProfile(false, state.profileCreation, "SolidBoxModel"), false);
    state = reducer(state, setProfileCaptureInterval(3));
    assert.deepEqual(Array.from({length: 7}, (_, i) => i + 1).filter(pass =>
      shouldCaptureProfilePass(pass, state.profileCaptureInterval, pass === 7)), [3, 6, 7]);
    state = reducer(state, exposurePreparing());
    assert.equal(reducer(state, setProfileCreation(false)).profileCreation, true, "locked during a run");
  } finally { await vite.close(); }
});
