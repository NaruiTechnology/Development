import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import {Provider} from "react-redux";
import {configureStore} from "@reduxjs/toolkit";
import {act, create} from "react-test-renderer";
import {createServer} from "vite";

test("snapshot captures the painted LiveView window only for the requested completed frame", async () => {
  const previous = {window: globalThis.window, document: globalThis.document};
  const events = new EventTarget(), cropped = [];
  globalThis.window = {location: {hostname: "x", port: "", protocol: "http:", host: "x"},
    localStorage: {getItem: () => null, setItem() {}}, addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events), dispatchEvent: events.dispatchEvent.bind(events)};
  const mainContext = {clearRect() {}, save() {}, beginPath() {}, rect() {}, clip() {}, drawImage() {}, restore() {}};
  globalThis.document = {createElement: () => ({width: 0, height: 0,
    toDataURL: () => "data:image/png;base64,TElWRQ==",
    getContext: () => ({createImageData: (w, h) => ({data: new Uint8ClampedArray(w * h * 4)}),
      putImageData() {}, drawImage(...args) {cropped.push(args);}})})};
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    const {store: defaults} = await vite.ssrLoadModule("/src/store/index.ts");
    const {LiveViewCanvas} = await vite.ssrLoadModule("/src/components/LiveViewCanvas.tsx");
    const {LIVE_VIEW_CAPTURE_EVENT} = await vite.ssrLoadModule("/src/lib/liveViewCapture.ts");
    const state = defaults.getState(), bounds = {x_start: 6000, x_end: 10000, y_start: 5000, y_end: 11000};
    const initial = {...state, scan: {...state.scan, roi: {...state.scan.roi, x_origin: 0, x_end: 16383, y_origin: 0, y_end: 16383}},
      exposure: {...state.exposure, viewZoom: 2}, processing: {...state.processing, activeKey: "circle"},
      image: {...state.image, millingFrame: {key: "circle:1", pass: 2, passComplete: true, revision: 7, resolution: 16,
        lattice: {shape: {kind: "ellipse", cx: 8000, cy: 8000, rx: 2000, ry: 3000}, pitch_x: 250, pitch_y: 375, axis: "x", dwell: 0, passes: 1},
        projection: {x_origin: 0, x_end: 16383, y_origin: 0, y_end: 16383, scanGeometry: null}, bounds,
        pixels: new Uint16Array(256).fill(200), valid: new Uint8Array(256).fill(1), counts: new Uint32Array(256).fill(1), changePercent: new Float32Array(256).fill(-1)}}};
    const store = configureStore({middleware: () => [], reducer: (current = initial) => current});
    await act(async () => { renderer = create(React.createElement(Provider, {store}, React.createElement(LiveViewCanvas,
      {contrastHost: null, toolsHost: null, pointerWorld: () => ({x: 0, y: 0})})),
      {createNodeMock: node => node.type === "canvas" ? {width: 640, height: 640, getContext: () => mainContext} : null}); });
    let result;
    const request = revision => events.dispatchEvent(new CustomEvent(LIVE_VIEW_CAPTURE_EVENT,
      {detail: {workspace: "scan", key: "circle:1", revision, reply: value => {result = value;}}}));
    request(6);
    assert.equal(result, undefined, "a different revision must never be saved for the transition");
    events.dispatchEvent(new CustomEvent(LIVE_VIEW_CAPTURE_EVENT,
      {detail: {workspace: "processing", key: "circle:1", revision: 7, reply: value => {result = value;}}}));
    assert.equal(result, undefined, "a different workspace must not satisfy the request");
    request(7);
    assert.equal(result.image, "data:image/png;base64,TElWRQ==");
    assert.deepEqual(result.bounds, bounds);
    assert.ok(result.displayBounds && result.width > 0 && result.height > 0);
    assert.equal(cropped.at(-1).length, 9, "the displayed LiveView rectangle is cropped from the painted canvas");
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
});
