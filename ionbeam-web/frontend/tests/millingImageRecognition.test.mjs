import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { Provider } from "react-redux";
import { act, create } from "react-test-renderer";
import { createServer } from "vite";
import {
  millingOffset, millingRegistrationBounds, profileCaptureRoi, registrationMask, registrationPitch, registrationRadius,
  placeRegistrationSamples, registrationRaster,
} from "../.test-dist/lib/millingRegistration.js";
import { millingSpotPositions } from "../.test-dist/lib/millingLiveView.js";

test("Image recognition switch bypasses drift compensation and defaults to on", {timeout: 20_000}, async () => {
  const previous = {window: globalThis.window, fetch: globalThis.fetch, WebSocket: globalThis.WebSocket};
  const events = [];
  const lensLookup = JSON.parse(readFileSync(new URL("../../../GlasgowDataIO/Json/processingPatterns.json", import.meta.url))).LensLookup;
  globalThis.window = {
    location: {hostname: "example.test", protocol: "http:", host: "example.test"},
    localStorage: {getItem: () => null, setItem() {}},
    addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout, setInterval, clearInterval,
  };
  const success = payload => Response.json(payload);
  let capabilities = {is_production: true, exposure_cell_ranges: true, exposure_session_stream: true,
    milling_drift_registration: true, raster: {}, vector: {}};
  const matches = new Map([[0, [0, 0]], [2, [32, -64]], [3, [-96, 32]]]);
  let axisOnly = false;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/api/defaults")) return success(capabilities);
    if (String(url).endsWith("/api/admin/iobeam/custom-patterns")) return success({patterns: []});
    if (!String(url).endsWith("/milling-registration"))
      return success({ok: true, registered: true, user: {is_active: true, role: 5}});
    const request = JSON.parse(options.body);
    events.push({kind: "match", request});
    const offset = matches.get(request.pass_index);
    return success(offset ? {offset, tracked_axes: axisOnly ? ["x"] : ["x", "y"], correlation: 0.91, threshold_percent: 91, retries: 7}
      : {offset: null, reason: "low_correlation"});
  };
  const profileResolution = 256;
  const isProfileCapture = ({kind, request}) => kind === "raster" && request.resolution === profileResolution;
  const registrationCaptures = () => events.filter(event => event.kind === "raster" && !isProfileCapture(event));
  const profileCaptures = () => events.filter(isProfileCapture);
  let captures = 0;
  class Socket {
    static OPEN = 1;
    static CLOSING = 2;
    readyState = 0;
    constructor() {
      queueMicrotask(() => {
        this.readyState = Socket.OPEN;
        this.onopen?.();
      });
    }
    send(data) {
      const event = JSON.parse(data);
      events.push(event);
      queueMicrotask(() => {
        const {kind, request} = event;
        let pixels;
        if (kind === "raster") {
          assert.ok(request.resolution <= 1024, "mock registration raster is bounded");
          pixels = new Uint16Array(request.resolution ** 2).fill(isProfileCapture(event) ? 120 * 257 : ++captures * 257);
        } else {
          let count = 0;
          for (const _ of millingSpotPositions(request.lattice)) {
            assert.ok(++count <= 512, "mock exposure feedback is bounded per segment");
          }
          pixels = new Uint16Array(count);
        }
        this.onmessage({data: pixels.buffer});
        this.onmessage({data: JSON.stringify({event: "done"})});
      });
    }
    close() { this.readyState = 3; }
  }
  globalThis.WebSocket = Socket;
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    const {getWorkspaceStore} = await vite.ssrLoadModule("/src/store/index.ts");
    const {ProcessingPatternsPanel} = await vite.ssrLoadModule("/src/components/ProcessingPatternsPanel.tsx");
    const {fetchProcessingPatterns, setPatternRoi} = await vite.ssrLoadModule("/src/store/processingSlice.ts");
    const {setExposureMode, setMillingReferenceSelection} = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    const {updateRaster, updateROI} = await vite.ssrLoadModule("/src/store/scanSlice.ts");
    const {fetchDefaultsMetadata} = await vite.ssrLoadModule("/src/store/statusSlice.ts");
    const store = getWorkspaceStore("processing");
    store.dispatch({type: "status/defaults/fulfilled", payload: capabilities});
    const values = {beamCurrent: 150, dwell: 8192, overlap: 50, axis: "x", depth: 0.001, removalRate: 1, loops: 4};
    const parameters = Object.entries(values).map(([name, value]) => ({
      name, label: name, type: typeof value === "string" ? "choice" : "float",
      default: value, min: null, max: null, step: 1, choices: typeof value === "string" ? [value] : [],
    }));
    store.dispatch(fetchProcessingPatterns.fulfilled({lensLookup, patterns: [
      {key: "box", caption: "Box", model: "SolidBoxModel", roi: "rect", icon: "patternSolidBox", parameters},
    ]}, "advanced-milling"));
    store.dispatch(updateROI({x_origin: 0, x_end: 20, y_origin: 0, y_end: 20,
      selection: {x_start: 1, x_end: 3, y_start: 1, y_end: 3}}));
    store.dispatch(updateRaster({resolution: 256, dwell: 8}));
    store.dispatch(setExposureMode("milling"));
    const initialScan = store.getState().scan;
    const panelElement = imageAvailable => React.createElement(Provider, {store}, React.createElement(
      ProcessingPatternsPanel, {disabled: false, imageAvailable}));

    await act(async () => { renderer = create(panelElement(true)); });
    await act(async () => store.dispatch(setPatternRoi({key: "box", roi: {x_start: 9, x_end: 11, y_start: 9, y_end: 11}})));
    const toggle = () => renderer.root.findByProps({"aria-label": "Image recognition: Enable"});
    const start = () => renderer.root.findAllByType("button").find(button => button.children.includes("Start"));
    const flip = checked => act(async () => toggle().props.onChange({target: {checked}}));
    const run = async () => {
      let unsubscribe;
      const finished = new Promise(resolve => {
        unsubscribe = store.subscribe(() => {
          if (["completed", "error"].includes(store.getState().exposure.phase)) resolve();
        });
      });
      try {
        await act(async () => { start().props.onClick(); await finished; });
      } finally { unsubscribe(); }
    };
    assert.equal(toggle().props.checked, true, "on by default");

    // An ROI without room for the drift margin blocks Start only while compensation is on.
    await act(async () => store.dispatch(setPatternRoi({key: "box", roi: {x_start: 0.2, x_end: 2.2, y_start: 9, y_end: 11}})));
    assert.equal(start().props.disabled, true);
    await flip(false);
    assert.equal(store.getState().exposure.millingImageRecognition, false);
    assert.equal(start().props.disabled, false);

    await run();
    assert.equal(store.getState().exposure.phase, "completed", store.getState().exposure.error);
    assert.equal(events.filter(event => event.kind === "match").length, 0);
    assert.equal(registrationCaptures().length, 0, "no reference or per-pass raster");
    const vectors = events.filter(event => event.kind === "vector");
    assert.ok(vectors.length > 0);
    assert.ok(vectors.every(event => event.request.lattice.dac_offset === undefined));
    assert.equal(store.getState().exposure.millingProgress, null);

    events.length = 0;
    await act(async () => store.dispatch(setPatternRoi({key: "box", roi: {x_start: 9, x_end: 11, y_start: 9, y_end: 11}})));
    await flip(true);
    matches.set(4, [0, 0]);
    await run();
    assert.equal(store.getState().exposure.phase, "completed", store.getState().exposure.error);
    assert.ok(events.some(event => event.kind === "match"), "compensation resumes when switched back on");
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
});
