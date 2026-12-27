import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { Provider } from "react-redux";
import { act, create } from "react-test-renderer";
import {createServer} from "vite";

test("profile creation is opt-in for all patterns and captures the final pass", async () => {
  const vite = await createServer({configFile: false, server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    const {shouldCreateProfile, shouldCaptureProfilePass} = await vite.ssrLoadModule("/src/lib/profileScope.ts");
    const {default: reducer, setProfileCreation, setProfileGrayFilter, setStartMetal, setProfileCaptureInterval, setExposureRepeat, exposurePreparing,
      exposurePrepared, profileProgressStarted, exposurePassCompleted} =
      await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    let state = reducer(undefined, {type: "init"});
    assert.equal(state.profileCreation, false);
    assert.equal(state.startMetal, 8);
    assert.equal(state.profileCaptureInterval, 1);
    assert.equal(state.repeat, 1);
    state = reducer(state, setStartMetal(0));
    assert.equal(state.startMetal, 0);
    state = reducer(state, setStartMetal(10));
    assert.equal(state.startMetal, 10);
    state = reducer(state, setStartMetal(11));
    assert.equal(state.startMetal, 10);
    state = reducer(state, setExposureRepeat(2));
    assert.equal(state.repeat, 2);
    state = reducer(state, setExposureRepeat(0));
    assert.equal(state.repeat, 2);
    state = reducer(state, setExposureRepeat(1001));
    assert.equal(state.repeat, 2);
    assert.equal(shouldCaptureProfilePass(1, state.profileCaptureInterval, false), true);
    assert.equal(shouldCreateProfile(true, state.profileCreation, "SolidBoxModel"), false);
    state = reducer(state, setProfileCreation(true));
    for (const model of ["SolidBoxModel", "OpenBoxModel", "LineModel", "CleaningLineModel", "CircleModel", "RingModel", "FreeHandModel"])
      assert.equal(shouldCreateProfile(true, state.profileCreation, model), true, model);
    assert.equal(shouldCreateProfile(true, state.profileCreation, "StairCutModel"), true);
    assert.equal(shouldCreateProfile(false, state.profileCreation, "SolidBoxModel"), false);
    state = reducer(state, setProfileCaptureInterval(3));
    assert.equal(state.profileGrayFilter, false);
    const filtered = reducer(state, setProfileGrayFilter(true));
    assert.equal(filtered.profileCaptureInterval, 1);
    assert.equal(reducer(filtered, setProfileCaptureInterval(2)).profileCaptureInterval, 1);
    assert.equal(reducer(filtered, setProfileGrayFilter(false)).profileCaptureInterval, 3);
    assert.equal(reducer(reducer(filtered, exposurePreparing()), setProfileGrayFilter(false)).profileGrayFilter, true);
    assert.deepEqual(Array.from({length: 7}, (_, i) => i + 1).filter(pass =>
      shouldCaptureProfilePass(pass, state.profileCaptureInterval, pass === 7)), [3, 6, 7]);
    state = reducer(state, exposurePreparing());
    assert.equal(reducer(state, setProfileCreation(false)).profileCreation, true, "locked during a run");
    state = reducer(state, profileProgressStarted({key: "stairs", boundary: 2}));
    state = reducer(state, exposurePrepared([{id: "step1", exposure: {}}, {id: "step2", exposure: {}}]));
    state = reducer(state, exposurePassCompleted("step1"));
    state = reducer(state, exposurePassCompleted("step1"));
    state = reducer(state, exposurePassCompleted("step2"));
    assert.equal(state.profileProgress.pass, 3, "progress remains cumulative across recipe steps");
    const {store} = await vite.ssrLoadModule("/src/store/index.ts");
    const {PatternProfilePanel} = await vite.ssrLoadModule("/src/components/PatternProfilePanel.tsx");
    await act(async () => {
      renderer = create(React.createElement(Provider, {store}, React.createElement(PatternProfilePanel)));
    });
    await act(async () => renderer.root.findByProps({role: "switch"}).props.onChange({target: {checked: true}}));
    assert.equal(renderer.root.findByProps({"aria-label": "Capture every N passes"}).props.value, "1");
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
  }
});
