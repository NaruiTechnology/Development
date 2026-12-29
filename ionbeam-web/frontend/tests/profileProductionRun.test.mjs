import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import React from "react";
import {Provider} from "react-redux";
import {act, create} from "react-test-renderer";
import {createServer} from "vite";

const lensLookup = JSON.parse(readFileSync(new URL("../../../GlasgowDataIO/Json/processingPatterns.json", import.meta.url))).LensLookup;

/** Drives the real exposure hook against a scripted instrument and database, IsProduction=true. */
async function productionRun({shortFrames = [], failWrite, grayFilter = false, createProfile = true, bound = false, supported = false, filteredTarget = false, guardConfig, onPause, changing = false} = {}) {
  const previous = {window: globalThis.window, WebSocket: globalThis.WebSocket, fetch: globalThis.fetch};
  const storage = new Map([["ionbeam:selectedEquipmentId", "7"],
    ["ionbeam:selectedEquipmentRegion", JSON.stringify({id: 7, region: "Test region"})],
    ["ionbeam:adminAuth", JSON.stringify({session_token: "signed-in"})]]);
  globalThis.window = {location: {hostname: "example.test", protocol: "http:", host: "example.test"},
    localStorage: {getItem: key => storage.get(key) ?? JSON.stringify({session_token: "signed-in"}), setItem() {}},
    setInterval, clearInterval, setTimeout, clearTimeout, addEventListener() {}, removeEventListener() {},
    // Stands in for the LiveView canvas answering a capture request.
    dispatchEvent: event => { event.detail?.reply?.({image: "data:image/png;base64,TElWRQ==", width: 4, height: 4,
      bounds: {x_start: 0, x_end: 1, y_start: 0, y_end: 1}, displayBounds: {x_start: 0, x_end: 1, y_start: 0, y_end: 1}}); return true; }};
  storage.set("ionbeam:selectedEquipmentId", "7");
  if (guardConfig) storage.set('ionbeam:profileGuard:["Test region",7,"7nm"]', JSON.stringify(guardConfig));
  const frames = [], events = [], requests = [], writes = [], diagnostics = [], pauses = [];
  let captures = 0, store, feedbackLookup;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/diagnostics")) diagnostics.push(JSON.parse(init.body));
    if (url.includes("profile-history") && init?.method && init.method !== "GET") writes.push(url);
    if (url.endsWith("/defaults") && supported)
      return Response.json({is_production: true, profile_gray_mask: true, exposure_cell_ranges: true});
    if (url.includes("/profile-history?") && !createProfile) {
      assert.equal(new URL(url, "http://example.test").searchParams.get("technologyNode"), "7nm");
      return Response.json({document: bound ? {patternKey: "other", samples: [{pass: 0, grayLevel: 30}]} : null});
    }
    if (url.includes("current-account")) return Response.json({ok: true, registered: true, user: {is_active: true, role: 5}});
    if (url.endsWith("/profile-history/frames")) {
      const body = JSON.parse(init.body);
      if (body.pass === failWrite) return Response.json({error: "disk full"}, {status: 500});
      frames.push(body);
      events.push(`saved ${body.pass}`);
      return new Response(null, {status: 201});
    }
    return Response.json({});
  };
  class Socket {
    static OPEN = 1; static CONNECTING = 0; static CLOSING = 2; static CLOSED = 3;
    readyState = 0;
    constructor() { queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
    send(raw) {
      const {kind, request} = JSON.parse(raw);
      setTimeout(() => {
        if (kind === "raster") {
          const short = shortFrames.includes(captures++);
          events.push("capture");
          const samples = request.resolution ** 2 - (short ? 1 : 0);
          const pixels = new Uint8Array(samples * 2).fill(changing ? 80+captures*4 : 0x70);
          if (supported) {
            for (let i = 0; i < samples; i++) {
              const x = i % request.resolution;
              const level = x < 3 || x >= 13 ? 250 : captures > 1 && x < 7 ? 200 : 20;
              pixels[2*i] = pixels[2*i+1] = level;
            }
          }
          this.onmessage?.({data: pixels.buffer});
        } else {
          requests.push(request);
          events.push("expose");
          const frame = store.getState().image.millingFrame;
          const {coordinates} = feedbackLookup(request.lattice, frame.projection, frame.bounds, frame.resolution);
          this.onmessage?.({data: new ArrayBuffer(coordinates.length * 2)});
        }
        this.onmessage?.({data: JSON.stringify({event: "done"})});
      }, 0);
    }
    close() { this.readyState = 2; }
  }
  globalThis.WebSocket = Socket;
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    store = (await vite.ssrLoadModule("/src/store/index.ts")).getWorkspaceStore("processing");
    const {useExposureRun} = await vite.ssrLoadModule("/src/hooks/useExposureRun.ts");
    const processing = await vite.ssrLoadModule("/src/store/processingSlice.ts");
    const scan = await vite.ssrLoadModule("/src/store/scanSlice.ts");
    const exposure = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    feedbackLookup = (await vite.ssrLoadModule("/src/lib/millingLiveView.ts")).millingFeedbackLookup;
    store.dispatch({type: "status/defaults/fulfilled", payload: {
      is_production: true, exposure_cell_ranges: true, exposure_session_stream: true, raster: {}, vector: {}}});
    const values = {beamCurrent: 150, dwell: 1, overlap: 50, axis: "x", depth: 0.005, removalRate: 1};
    store.dispatch(processing.fetchProcessingPatterns.fulfilled({patterns: [{key: "box", caption: "Box",
      model: "SolidBoxModel", roi: "rect", parameters: Object.entries(values).map(([name, value]) => ({
        name, label: name, type: typeof value === "string" ? "choice" : "float", default: value,
        choices: typeof value === "string" ? [value] : []}))}], lensLookup}, "session"));
    store.dispatch(processing.setPatternRoi({key: "box", roi: {x_start: 0.4, x_end: 0.6, y_start: 0.4, y_end: 0.6}}));
    store.dispatch(processing.setPatternTechnicalNode({key: "box", nodeName: "7nm"}));
    store.dispatch(scan.updateRaster({resolution: 16}));
    store.dispatch(exposure.setExposureMode("milling"));
    store.dispatch(exposure.setProfileCreation(createProfile));
    store.dispatch(exposure.setProfileGrayFilter(grayFilter));
    if (filteredTarget) {
      const {profileSeriesKey} = await vite.ssrLoadModule("/src/lib/profileScope.ts");
      store.dispatch(exposure.profileGatePublished({key: profileSeriesKey("box", "7nm"),
        gate: {status: "available", transitions: [], grayFiltered: true, stopPass: 3}}));
    }
    let controls;
    function Harness() { controls = useExposureRun(); return null; }
    await act(async () => { renderer = create(React.createElement(Provider, {store}, React.createElement(Harness))); });
    const unsubscribe = store.subscribe(()=>{
      const current = store.getState().exposure;
      if (!current.guardPause || pauses.includes(requests.length)) return;
      pauses.push(requests.length);
      queueMicrotask(()=>{
        controls.resume();
        assert.equal(store.getState().exposure.phase,"paused");
        if (onPause?.(pauses.length) === "stop") void controls.stop();
        else store.dispatch(exposure.guardDecision(undefined));
      });
    });
    await act(async () => { await controls.start(); });
    unsubscribe();
    const state = store.getState().exposure;
    const series = Object.values(state.profileSeries)[0];
    const {ProfileFailureDialog} = await vite.ssrLoadModule("/src/components/ProfileFailureDialog.tsx");
    let dialog;
    await act(async () => { dialog = create(React.createElement(Provider, {store}, React.createElement(ProfileFailureDialog))); });
    const markup = JSON.stringify(dialog.toJSON());
    await act(async () => dialog.unmount());
    return {markup, state, requests, writes, diagnostics, pauses, samples: series?.samples ?? [], frames, events,
      exposures: events.filter(event => event === "expose").length};
  } finally {
    await act(async () => renderer?.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
}

test("production stores every capture and keeps images out of the profile document", async () => {
  const {state, samples, frames, exposures} = await productionRun();
  assert.equal(state.phase, "completed", state.error ?? undefined);
  assert.ok(exposures >= 6, `the recipe must cover the scenarios below, got ${exposures} passes`);
  assert.equal(frames.length, exposures + 1, "baseline plus every pass");
  assert.equal(new Set(frames.map(frame => frame.runId)).size, 1);
  assert.equal(new Set(frames.map(frame => frame.id)).size, frames.length);
  assert.equal(Buffer.from(frames[0].raster, "base64").length, frames[0].width * frames[0].height * 2);
  assert.deepEqual(samples.map(sample => sample.frame), frames.map(({id, runId}) => ({id, runId})));
  assert.doesNotMatch(JSON.stringify(samples), /data:image/);
  assert.equal(frames[0].liveview, null, "the baseline has no LiveView");
  assert.ok(frames.slice(1).every(frame => frame.liveview?.image.startsWith("data:image/png")));
});

// Capture 0 is the pass-0 baseline, so capture N belongs to scheduled pass N at interval 1.
test("three consecutive captures without an image stop the run before the next exposure", async () => {
  const {state, exposures, markup} = await productionRun({shortFrames: [1, 2, 3]});
  assert.match(markup, /alertdialog/);
  assert.match(markup, /No image: the capture failed/);
  assert.equal(state.phase, "error");
  assert.equal(exposures, 3);
  assert.equal(state.profileFailure.kind, "misses");
  assert.deepEqual(state.profileFailure.misses.map(({pass, reason}) => [pass, reason]),
    [[1, "captureFailed"], [2, "captureFailed"], [3, "captureFailed"]]);
});

test("a complete capture resets the count and the baseline never counts", async () => {
  const {state} = await productionRun({shortFrames: [0, 1, 2, 4, 5]});
  assert.equal(state.phase, "completed", state.error ?? undefined);
  assert.equal(state.profileFailure, null);
});

test("the gray level filter switch decides whether the service must support gray masks", async () => {
  const {state, exposures} = await productionRun({grayFilter: true});
  assert.match(state.error, /cannot confirm profile gray filtering/);
  assert.equal(exposures, 0);
});

test("a failed dataset write stops the run immediately", async () => {
  const {state, samples, exposures, markup} = await productionRun({failWrite: 2});
  assert.match(markup, /alertdialog/);
  assert.match(markup, /disk full/);
  assert.equal(state.phase, "error");
  assert.equal(exposures, 2);
  assert.equal(state.profileFailure.kind, "write");
  assert.equal(state.profileFailure.pass, 2);
  assert.match(state.profileFailure.detail, /disk full/);
  assert.equal(samples.at(-1).frame, undefined, "an unsaved capture gets no reference");
});

test("a failed baseline write stops the run before any milling", async () => {
  const {state, exposures} = await productionRun({failWrite: 0});
  assert.equal(state.phase, "error");
  assert.equal(exposures, 0);
});

test("a saved TECH NODE profile enables live masks on regular lattice passes without writing profile data", async () => {
  const {state, requests, events, writes} = await productionRun({
    createProfile: false, grayFilter: true, bound: true, supported: true});
  assert.equal(state.phase, "completed", state.error ?? undefined);
  assert.deepEqual(events, requests.flatMap(() => ["capture", "expose"]));
  assert.equal(state.profileFilterHistory.length, requests.length);
  assert.equal(requests[0].feedback_mode, "standard");
  assert.ok(requests.some(request => request.feedback_mode === "profile_gray_mask" && request.profile_gray_mask));
  assert.deepEqual(writes, []);
  assert.deepEqual(state.profileSeries, {});
});

test("regular exposure bypasses capture when switched off or unbound", async () => {
  for (const bound of [true, false]) {
    const {state, events, requests} = await productionRun({createProfile: false, bound, grayFilter: !bound});
    assert.equal(state.phase, "completed", state.error ?? undefined);
    assert.ok(requests.length && requests.every(request => !request.profile_gray_mask));
    assert.ok(!events.includes("capture"));
  }
});

test("a missing regular filter capture stops before another lattice pass", async () => {
  const {state, exposures, writes} = await productionRun({
    createProfile: false, grayFilter: true, bound: true, supported: true, shortFrames: [1]});
  assert.equal(state.phase, "error");
  assert.equal(exposures, 1);
  assert.deepEqual(writes, []);
});

test("a filtered hardware target requires the filter and stops at the selected pass", async () => {
  const options = {createProfile: false, filteredTarget: true, supported: true};
  const off = await productionRun(options);
  assert.match(off.state.error, /unfiltered hardware milling target/);
  assert.deepEqual(off.events, []);
  const on = await productionRun({...options, grayFilter: true});
  assert.equal(on.state.phase, "completed", on.state.error ?? undefined);
  assert.equal(on.exposures, 3);
  assert.equal(on.state.profileFilterHistory.length, 3);
  assert.deepEqual(on.writes, []);
});

test("flat runs pause between passes, limit extensions and archive on Stop without rebinding", async ()=>{
  const run = await productionRun({guardConfig:{flat:3,extension:2}, onPause:n=>n===2?"stop":"continue"});
  assert.deepEqual(run.pauses,[3,5]);
  assert.equal(run.exposures,5);
  assert.equal(run.state.phase,"stopped");
  assert.equal(run.samples.length,6);
  assert.equal(run.diagnostics[0].detection.quality,"OPERATOR_ABORTED");
  assert.deepEqual(run.diagnostics[0].detection.extensions,[3]);
  assert.ok(!run.writes.some(url=>url.includes("profile-history?")));
});

test("changing gray alone is not a confirmed layer and cannot overwrite a profile", async ()=>{
  const run = await productionRun({guardConfig:{flat:50,changing:3,extension:100},changing:true});
  assert.deepEqual(run.pauses,[3]);
  assert.equal(run.state.phase,"completed");
  assert.equal(run.diagnostics[0].detection.quality,"NO_VALID_TRANSITION");
  assert.ok(!run.writes.some(url=>url.includes("profile-history?")));
});

test("guard counts only valid frames and resets only on sustained transitions", async t=>{
  const vite = await createServer({configFile:false,server:{middlewareMode:true,watch:null,ws:false},
    optimizeDeps:{noDiscovery:true,include:[]},appType:"custom"});
  t.after(()=>vite.close());
  const {createProfileGuard,guardDefaults,guardBindable} = await vite.ssrLoadModule("/src/lib/profileGuard.ts");
  const guard = createProfileGuard(guardDefaults,1.47);
  const sample = (pass,metal=false)=>({pass,grayLevel:109,referenceRelativeGray:0,contrastJump:0,referenceThreshold:2,
    regions:[],structure:{floor:30,peak:metal?180:30,brightFraction:0.4}});
  for(let p=0;p<=20;p++) guard.observe(sample(p));
  assert.equal(guard.snapshot().since,20);
  assert.equal(guard.snapshot().changing,false);
  assert.equal(guard.finish(false,false).quality,"NO_STRUCTURE_DETECTED");
  assert.equal(guardBindable(guard.snapshot()),false);
  const test = createProfileGuard(guardDefaults,1.47);
  for(let p=0;p<=5;p++) test.observe(sample(p));
  test.observe({...sample(6),alignmentUnavailable:true});
  assert.equal(test.snapshot().since,5);
  for(let p=7;p<=9;p++) test.observe(sample(p,true));
  assert.equal(test.snapshot().since,0);
  test.observe(sample(10));
  assert.equal(test.snapshot().since,1);
  assert.equal(test.snapshot().transitions.length,1);
  test.observe(sample(11));test.observe(sample(12));
  assert.deepEqual(test.snapshot().transitions.map(d=>d.direction),["Oxide → Metal","Metal → Oxide"]);
  assert.equal(test.finish(false,false).quality,"VALID");
  const manual = createProfileGuard(guardDefaults,1.47);
  manual.observe(sample(0)); manual.observe(sample(1,true));
  manual.extend({pass:1,action:"metal"});
  assert.equal(manual.finish(false,false).quality,"PARTIAL");
  assert.equal(manual.snapshot().transitions[0].source,"manual");
});

test("review panel distinguishes a stable signal, noise, saturation and a calibrated warning", async t=>{
  const vite = await createServer({configFile:false,server:{middlewareMode:true,watch:null,ws:false},
    optimizeDeps:{noDiscovery:true,include:[]},appType:"custom"});
  t.after(()=>vite.close());
  const {createProfileGuard,guardDefaults} = await vite.ssrLoadModule("/src/lib/profileGuard.ts");
  const {GuardPanel} = await vite.ssrLoadModule("/src/components/GuardPanel.tsx");
  const {store} = await vite.ssrLoadModule("/src/store/index.ts");
  const exposure = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
  const sample = pass=>({pass,grayLevel:109+pass%2,referenceRelativeGray:0,contrastJump:0,referenceThreshold:4,
    regions:[],structure:{floor:30,peak:31,brightFraction:0.4}});
  const guard = createProfileGuard(guardDefaults,1.47,{quality:"VALID",transitions:[{pass:4}]});
  for(let i=0;i<=20;i++) guard.observe(sample(i));
  const report = guard.snapshot();
  assert.equal(report.warning,5);
  assert.equal(report.limit,20);
  assert.equal(report.changing,false);
  assert.equal(report.threshold,4);
  const scope = JSON.stringify(["Test",7,"7nm","box"]);
  store.dispatch(exposure.exposurePrepared([]));
  store.dispatch(exposure.guardPaused(scope));
  let renderer;
  await act(async()=>{renderer = create(React.createElement(Provider,{store},React.createElement(GuardPanel,
    {scope,query:"",busy:true,series:{detection:report,samples:[]}})));});
  assert.match(JSON.stringify(renderer.toJSON()),/No detectable layer structure/);
  const button = renderer.root.findAllByType("button").find(b=>b.children.join("").includes("Continue up to 10"));
  await act(async()=>button.props.onClick());
  assert.equal(store.getState().exposure.phase,"running");
  await act(async()=>renderer.unmount());
  guard.observe(sample(21),new Uint16Array(16));
  assert.equal(guard.finish(false,true).quality,"IMAGE_QUALITY_FAILURE");
});

