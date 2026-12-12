import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import {Provider} from "react-redux";
import {act, create} from "react-test-renderer";
import {createServer} from "vite";

test("inline LayerControl zooms the canvas and draws a recess in image coordinates", async () => {
  const previous = {window: globalThis.window, Image: globalThis.Image};
  const events = new EventTarget();
  globalThis.window = {addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events)};
  globalThis.Image = class {naturalWidth = 32; naturalHeight = 32; set src(_value) {queueMicrotask(() => this.onload());}};
  const pixels = new Uint8ClampedArray(32 * 32 * 4);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const i = (y * 32 + x) * 4;
    pixels[i] = pixels[i + 1] = pixels[i + 2] = x >= 16 ? 255 : 0;
    pixels[i + 3] = 255;
  }
  const canvas = {width: 0, height: 0, getContext: () => ({drawImage() {}, getImageData: () => ({data: pixels})})};
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    const {store} = await vite.ssrLoadModule("/src/store/index.ts");
    const {LayerControl} = await vite.ssrLoadModule("/src/components/LayerControl.tsx");
    await act(async () => {renderer = create(React.createElement(Provider, {store}, React.createElement(LayerControl,
      {image: "data:image/png;base64,AQ==", captureStatus: "", captureKey: "test", captureChoices: [],
        tolerance: 35, extraPasses: 0, doseGuard: "", guardValid: true, samePattern: true, playIndex: 0, sampleCount: 4})),
      {createNodeMock: node => node.type === "canvas" ? canvas : null}); await Promise.resolve();});
    assert.equal(renderer.root.findAllByProps({role: "dialog"}).length, 0);
    const zoom = renderer.root.findByProps({"aria-label": "Profile image zoom"});
    await act(async () => zoom.props.onChange({target: {value: "2"}}));
    assert.equal(renderer.root.findByProps({className: "layer-control__canvas-wrap"}).props.style.width, "min(200%, 64px)");
    assert.equal(canvas.width, 32, "zoom changes the display without resampling detector pixels");
    const svg = () => renderer.root.findByProps({"aria-label": "Notch and recess drawing"});
    const surface = {getBoundingClientRect: () => ({left: 0, top: 0, width: 64, height: 64}), setPointerCapture() {}};
    const event = (x, y) => ({button: 0, clientX: x * 2, clientY: y * 2, pointerId: 1, currentTarget: surface});
    await act(async () => {svg().props.onPointerDown(event(4, 4)); svg().props.onPointerMove(event(28, 28)); svg().props.onPointerUp(event(28, 28));});
    const candidates = svg().findAllByType("circle");
    assert.ok(candidates.length > 0);
    assert.equal(svg().findByType("rect").props.width, 24);
    const selected = candidates[0].props;
    await act(async () => {svg().props.onPointerDown(event(selected.cx, selected.cy));});
    await act(async () => {svg().props.onPointerDown(event(selected.cx, selected.cy)); svg().props.onPointerMove(event(selected.cx + 12, selected.cy)); svg().props.onPointerUp(event(selected.cx + 12, selected.cy));});
    assert.equal(svg().findByType("path").props.stroke, "#ff3030");
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
});
