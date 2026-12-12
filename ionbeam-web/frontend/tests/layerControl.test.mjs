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
    const captures = [];
    const surface = {getBoundingClientRect: () => ({left: 0, top: 0, width: 64, height: 64}),
      setPointerCapture: pointerId => captures.push(pointerId)};
    const event = (x, y) => ({button: 0, clientX: x * 2, clientY: y * 2, pointerId: 1, currentTarget: surface});
    await act(async () => {svg().props.onPointerDown(event(4, 4)); svg().props.onPointerMove(event(28, 28)); svg().props.onPointerUp(event(28, 28));});
    assert.equal(svg().findByType("rect").props.width, 24);
    const automaticPreview = svg().findByType("path").props;
    assert.equal(automaticPreview.stroke, "#ff3030", "drawing the rectangle immediately shows the red semicircle");
    assert.equal(automaticPreview.vectorEffect, "non-scaling-stroke");
    assert.equal(svg().findByType("circle").props.cx, 16, "the preview anchors to the edge nearest the center");
    assert.equal(svg().findByType("circle").props.cy, 16);

    const button = label => renderer.root.findAllByType("button").find(item => item.props.children === label);
    await act(async () => button("Choose another edge").props.onClick());
    assert.equal(svg().findByType("path").props.d, automaticPreview.d);
    const candidates = svg().findAllByType("circle").filter(candidate => candidate.props.fill === "#ffd43b");
    assert.ok(candidates.length > 0);
    const selected = candidates[0].props;
    await act(async () => {svg().props.onPointerDown(event(selected.cx, selected.cy));});
    assert.deepEqual(captures, [1, 1]);
    const selectedPreview = svg().findByType("path").props.d;
    assert.notEqual(selectedPreview, automaticPreview.d);
    const end = event(selected.cx + 8, selected.cy);
    await act(async () => {svg().props.onPointerMove(end);});
    const preview = svg().findByType("path").props;
    assert.notEqual(preview.d, selectedPreview);
    await act(async () => {svg().props.onPointerUp(end);});
    assert.equal(svg().findByType("path").props.d, preview.d);

    await act(async () => button("Choose another edge").props.onClick());
    const click = event(selected.cx, selected.cy - 3);
    await act(async () => svg().props.onPointerDown(click));
    await act(async () => svg().props.onPointerUp(click));
    assert.equal(svg().findByType("path").props.d, selectedPreview, "a click near the candidate preserves its default radius");
    await act(async () => svg().props.onPointerDown(click));
    await act(async () => svg().props.onPointerUp(end));
    assert.equal(svg().findByType("path").props.d, preview.d);

    await act(async () => button("Redraw notch").props.onClick());
    assert.equal(svg().findAllByType("path").length, 0);
    await act(async () => {svg().props.onPointerDown(event(20, 8)); svg().props.onPointerUp(event(30, 24));});
    assert.equal(svg().findByType("path").props.stroke, "#ff3030", "a low-contrast rectangle still has a preview");
    assert.equal(svg().findByType("circle").props.cx, 25);
    assert.equal(svg().findByType("circle").props.cy, 16);
    assert.equal(button("Choose another edge").props.disabled, true);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
});
