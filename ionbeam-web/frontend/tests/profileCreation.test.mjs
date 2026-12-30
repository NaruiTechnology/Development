import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { Provider } from "react-redux";
import { act, create } from "react-test-renderer";
import {createServer} from "vite";

test("profile creation is opt-in for all patterns and the gray level filter starts enabled", async () => {
  const vite = await createServer({configFile: false, server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    const {shouldCreateProfile} = await vite.ssrLoadModule("/src/lib/profileScope.ts");
    const {default: reducer, setProfileCreation, setProfileGrayFilter, setStartMetal, setExposureRepeat, exposurePreparing,
      exposurePrepared, profileProgressStarted, exposurePassCompleted} =
      await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    let state = reducer(undefined, {type: "init"});
    assert.equal(state.profileCreation, false);
    assert.equal(state.startMetal, 8);
    assert.equal(state.startLayer, "Auto");
    assert.equal(state.profileGrayFilter, true);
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
    assert.equal(shouldCreateProfile(true, state.profileCreation, "SolidBoxModel"), false);
    state = reducer(state, setProfileCreation(true));
    for (const model of ["SolidBoxModel", "OpenBoxModel", "LineModel", "CleaningLineModel", "CircleModel", "RingModel", "FreeHandModel"])
      assert.equal(shouldCreateProfile(true, state.profileCreation, model), true, model);
    assert.equal(shouldCreateProfile(true, state.profileCreation, "StairCutModel"), true);
    assert.equal(shouldCreateProfile(false, state.profileCreation, "SolidBoxModel"), false);
    const bypassed = reducer(state, setProfileGrayFilter(false));
    assert.equal(bypassed.profileGrayFilter, false);
    assert.equal(reducer(bypassed, setProfileCreation(false)).profileGrayFilter, false, "the choice is kept");
    assert.equal(reducer(reducer(state, exposurePreparing()), setProfileGrayFilter(false)).profileGrayFilter, true, "locked during a run");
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
    const filterSwitch = () => renderer.root.findByProps({"aria-label": "Gray level filter: Enable"});
    const expanded = () => renderer.root.findByProps({"aria-label": "Gray level filter: Expand Controls"});
    assert.equal(filterSwitch().props.checked, true);
    assert.equal(expanded().props["aria-expanded"], false, "collapsed by default");
    await act(async () => store.dispatch(exposurePreparing()));
    assert.equal(expanded().props["aria-expanded"], false, "Start without Create profile keeps it collapsed");
    await act(async () => store.dispatch({type: "exposure/exposureFinished", payload: {phase: "completed"}}));
    await act(async () => store.dispatch(setProfileCreation(true)));
    assert.equal(expanded().props["aria-expanded"], false);
    await act(async () => store.dispatch(exposurePreparing()));
    assert.equal(renderer.root.findByProps({"aria-label": "Gray level filter: Collapse Controls"}).props["aria-expanded"], true);
    assert.equal(filterSwitch().props.disabled, true);
    assert.equal(renderer.root.findAllByProps({"aria-label": "Capture every N passes"}).length, 0);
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
