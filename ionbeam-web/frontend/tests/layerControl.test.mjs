import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import {Provider} from "react-redux";
import {act, create} from "react-test-renderer";
import {createServer} from "vite";

test("inline LayerControl keeps zoom and a passive calibrated scale bar", async () => {
  const previous = {document: globalThis.document, window: globalThis.window, Image: globalThis.Image};
  const events = new EventTarget();
  globalThis.window = {addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events)};
  globalThis.Image = class {naturalWidth = 32; naturalHeight = 32; set src(_value) {queueMicrotask(() => this.onload());}};
  const pixels = new Uint8ClampedArray(32 * 32 * 4);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    const i = (y * 32 + x) * 4;
    pixels[i] = pixels[i + 1] = pixels[i + 2] = x >= 16 ? 255 : 0;
    pixels[i + 3] = 255;
  }
  const canvas = {width: 0, height: 0, getContext: () => ({drawImage() {}, putImageData() {}, getImageData: () => ({data: pixels})})};
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    let savedZoom;
    const {store} = await vite.ssrLoadModule("/src/store/index.ts");
    const {LayerControl} = await vite.ssrLoadModule("/src/components/LayerControl.tsx");
    await act(async () => {renderer = create(React.createElement(Provider, {store}, React.createElement(LayerControl,
      {image: "data:image/png;base64,AQ==", captureStatus: "", captureKey: "test", scaleExtentUM: 10, zoom: 1, onZoomChange: value => {savedZoom = value;},
        enabled: false, percent: 35, passes: 2})),
      {createNodeMock: node => node.type === "canvas" ? canvas : null}); await Promise.resolve();});
    assert.equal(renderer.root.findAllByProps({role: "dialog"}).length, 0);
    assert.equal(renderer.root.findByProps({"aria-label": "Recess (%)"}).props.value, "35");
    assert.equal(renderer.root.findByProps({"aria-label": "#Ex_Passes"}).props["aria-disabled"], true);
    assert.equal(renderer.root.findByProps({className: "profile-gray__controller-fields"}).findAllByType("label").length, 4);
    globalThis.document = {body: {style: {}}, addEventListener() {}, removeEventListener() {}};
    Object.assign(globalThis.window, {setTimeout, clearTimeout});
    const help = renderer.root.findByProps({"aria-label": "Recess milling help"});
    await act(async () => help.props.onClick({stopPropagation() {}, preventDefault() {}}));
    const dialog = renderer.root.findByProps({role: "dialog"});
    assert.equal(dialog.findAllByType("h3").length, 8);
    assert.equal(dialog.findAllByType("li").length, 4);
    assert.equal(dialog.findAllByType("li")[0].findByType("strong").children[0], "Unknown");
    assert.ok(dialog.findAllByType("p").some(p => p.children.join("").includes("0.035 nC")));
    await act(async () => {
      store.dispatch({type:"status/defaults/fulfilled", payload:{raster:{},vector:{},
        blanking_config:{blank_when_released:true,stall_blank_ms:100},recess_feedback:{blank_readback:false}}});
      store.dispatch({type:"status/fetch/fulfilled",payload:{scan_selector:{event:"release_acknowledged"}}});
    });
    assert.equal(dialog.findAllByType("li")[0].findByType("strong").children[0], "Unavailable");
    assert.ok(dialog.findAllByType("div").some(n=>n.children.includes("100 ms")));
    assert.equal(dialog.findByType("code").children[0], "release_acknowledged");
    const zoom = renderer.root.findByProps({"aria-label": "Profile image zoom"});
    await act(async () => zoom.props.onChange({target: {value: "2"}}));
    assert.equal(renderer.root.findByProps({className: "layer-control__canvas-wrap"}).props.style.width, "64px");
    assert.equal(canvas.width, 32, "zoom changes the display without resampling detector pixels");
    assert.equal(savedZoom, 2);
    const panel = renderer.root.findByProps({className: "layer-control__image"});
    assert.equal(panel.findAllByType("button").length, 0);
    assert.equal(panel.findAllByType("canvas").length, 1);
    assert.equal(panel.findByType("svg").props.onPointerDown, undefined);
    assert.equal(panel.findByType("text").props.children, "2 µm");
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
});
