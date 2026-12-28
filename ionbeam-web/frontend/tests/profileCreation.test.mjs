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

test("Profile spinner accepts zero, resets and changes color at the run average threshold", async t => {
  const vite = await createServer({configFile:false, server:{middlewareMode:true,watch:null,ws:false},
    optimizeDeps:{noDiscovery:true,include:[]},appType:"custom"});
  t.after(() => vite.close());
  const {store} = await vite.ssrLoadModule("/src/store/index.ts");
  const p = await vite.ssrLoadModule("/src/store/processingSlice.ts");
  const a = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
  const {PatternProfilePanel} = await vite.ssrLoadModule("/src/components/PatternProfilePanel.tsx");
  const send = store.dispatch;
  send({type:"status/defaults/fulfilled",payload:{is_production:false,raster:{},vector:{}}});
  send(p.fetchProcessingPatterns.fulfilled({patterns:[{key:"solidBox",caption:"Box",model:"SolidBoxModel",
    roi:"rect",parameters:[]}],materials:[],lensLookup:null},"score"));
  send(p.selectPattern("profile"));
  send(a.setProfileCreation(true));
  let renderer;
  await act(async()=>{renderer=create(React.createElement(Provider,{store},React.createElement(PatternProfilePanel)));});
  t.after(()=>renderer.unmount());
  const spinner = () => renderer.root.findByProps({"aria-label":"Score (0–5)"});
  assert.equal(spinner().props.value,"");
  await act(async()=>renderer.root.findByProps({className:"profile-training"}).findByType("input").props.onChange({target:{checked:true}}));
  await act(async()=>{send(a.exposurePreparing());send(a.exposurePrepared([]));});
  for (let pass=1;pass<=11;pass++) {
    await act(async()=>{
      send(a.profileFilterPreviewed({pass,action:{mode:"skip",threshold:80},resolution:1,
        histogram:[1],mask:"AQ==",protectedFraction:0,live:null}));
      send(a.reviewProfilePass(pass));
    });
    assert.equal(spinner().props.value,"");
    const submit = () => renderer.root.findByProps({className:"profile-training"}).findByProps({className:"btn"});
    assert.equal(submit().props.disabled,true);
    await act(async()=>spinner().props.onChange({target:{value:pass===11?"0":pass===10?"4":"5"}}));
    await act(async()=>{submit().props.onClick(); send(a.exposureResumed());});
    assert.equal(spinner().parent.props.className.includes("profile-score-good"),pass<=10);
  }
  assert.equal(store.getState().exposure.ratings.at(-1).score,0);
});
