import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import {Provider} from "react-redux";
import {act, create} from "react-test-renderer";
import {createServer} from "vite";

test("semicircle LiveView draws only this pattern's frame, clipped and placed by physical bounds", async () => {
  const previous = {document: globalThis.document, Path2D: globalThis.Path2D};
  const calls = [], masks = [];
  globalThis.Path2D = class {constructor(path) {this.path = path;}};
  globalThis.document = {createElement: () => ({getContext: () => ({
    createImageData: (w, h) => ({data: new Uint8ClampedArray(w * h * 4)}), putImageData(image) {masks.push([...image.data.filter((_, i) => i % 4 === 3)]);}})})};
  const context = {clearRect() {}, save() {}, restore() {},
    clip: shape => calls.push(["clip", shape.path]), drawImage: (_image, ...rect) => calls.push(["draw", ...rect])};
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    const {store} = await vite.ssrLoadModule("/src/store/index.ts");
    const image = await vite.ssrLoadModule("/src/store/imageSlice.ts");
    const {NotchLiveView} = await vite.ssrLoadModule("/src/components/NotchLiveView.tsx");
    const show = key => store.dispatch(image.resetMillingFrame({key, resolution: 2,
      bounds: {x_start: 1, x_end: 2, y_start: 1, y_end: 2}}));
    show("other:1");
    store.dispatch(image.appendMillingSamples({key: "other:1", samples: [0, 100, 1, 200, 2, 300, 3, 400]}));
    await act(async () => {renderer = create(React.createElement(Provider, {store}, React.createElement(NotchLiveView,
      {patternKey: "profile", path: "M 0 0 Z", width: 100, height: 100, bounds: {x_start: 0, x_end: 4, y_start: 0, y_end: 2}})),
      {createNodeMock: () => ({getContext: () => context})});});
    assert.deepEqual(calls, [], "another pattern's frame is not shown");
    await act(async () => {
      show("profile:1");
      store.dispatch(image.appendMillingSamples({key: "profile:1", samples: [0, 100, 1, 200, 2, 300, 3, 400]}));
    });
    assert.deepEqual(calls.slice(-2), [["clip", "M 0 0 Z"], ["draw", 25, 50, 25, 50]]);
    await act(async () => renderer.unmount());
    const {NotchLiveInset} = await vite.ssrLoadModule("/src/components/NotchLiveView.tsx");
    calls.length = 0;
    const inset = {...context, beginPath() {}, moveTo() {}, lineTo() {}, closePath() {}, stroke() {}, clip: () => calls.push(["clip"])};
    await act(async () => {renderer = create(React.createElement(Provider, {store}, React.createElement(NotchLiveInset,
      {patternKey: "profile", points: [[25, 50], [50, 50], [50, 100]], width: 100, height: 100,
        bounds: {x_start: 0, x_end: 4, y_start: 0, y_end: 2}})), {createNodeMock: () => ({getContext: () => inset})});});
    assert.deepEqual(calls, [["clip"], ["draw", 0, 0, 160, 320]], "the semicircle's bounding box fills the inset");
    await act(async () => renderer.unmount());
    const props = {patternKey: "profile", width: 100, height: 100, bounds: null};
    await act(async () => {
      renderer = create(React.createElement(Provider, {store},
        React.createElement(NotchLiveView, {...props, path: "M 0 0 Z"}),
        React.createElement(NotchLiveInset, {...props, points: [[25, 50], [50, 50], [50, 100]]})),
        {createNodeMock: node => ({getContext: () => node.props.className === "layer-control__live" ? context : inset})});
    });
    const key = "profile:1";
    for (let pass = 1; pass <= 3; pass++) {
      await act(async () => {store.dispatch(image.beginMillingPass(key));});
      assert.deepEqual(masks.at(-1), [255, 255, 255, 255], "hold the last image before samples arrive");
      calls.length = 0;
      await act(async () => {store.dispatch(image.appendMillingSamples({key, samples: [0, 100, 1, 200]}));});
      assert.deepEqual(masks.at(-1), [255, 255, 0, 0], "a new sweep is visible even with identical values");
      assert.deepEqual(calls.filter(([op]) => op === "draw"), [["draw", 0, 0, 100, 100], ["draw", -160, -320, 640, 640]]);
      await act(async () => {store.dispatch(image.appendMillingSamples({key, samples: [2, 300, 3, 400]}));});
      assert.deepEqual(masks.at(-1), [255, 255, 255, 255]);
      await act(async () => {store.dispatch(image.completeMillingPass(key));});
    }
  } finally {
    await act(async () => renderer?.unmount()); await vite.close(); Object.assign(globalThis, previous);
  }
});
