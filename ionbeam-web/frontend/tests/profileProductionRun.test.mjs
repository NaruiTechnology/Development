import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import React from "react";
import {Provider} from "react-redux";
import {act, create} from "react-test-renderer";
import {createServer} from "vite";

const lensLookup = JSON.parse(readFileSync(new URL("../../../GlasgowDataIO/Json/processingPatterns.json", import.meta.url))).LensLookup;

/** Drives the real exposure hook against a scripted instrument and database, IsProduction=true. */
async function productionRun({shortFrames = [], failWrite, grayFilter = false, createProfile = true, bound = false, supported = false, filteredTarget = false} = {}) {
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
  const frames = [], events = [], requests = [], writes = [];
  let captures = 0, store, feedbackLookup;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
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
          const pixels = new Uint8Array(samples * 2).fill(0x70);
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
    await act(async () => { await controls.start(); });
    const state = store.getState().exposure;
    const series = Object.values(state.profileSeries)[0];
    const {ProfileFailureDialog} = await vite.ssrLoadModule("/src/components/ProfileFailureDialog.tsx");
    let dialog;
    await act(async () => { dialog = create(React.createElement(Provider, {store}, React.createElement(ProfileFailureDialog))); });
    const markup = JSON.stringify(dialog.toJSON());
    await act(async () => dialog.unmount());
    return {markup, state, requests, writes, samples: series?.samples ?? [], frames, events,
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
