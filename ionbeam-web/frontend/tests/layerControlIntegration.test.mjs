import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import {Provider} from "react-redux";
import {act, create} from "react-test-renderer";
import {createServer} from "vite";

test("selecting a boundary mounts inline LayerControl and a node change restores the parent view", async () => {
  const events = new EventTarget();
  const storage = new Map([["ionbeam:selectedEquipmentId", "7"],
    ["ionbeam:selectedEquipmentRegion", JSON.stringify({id: 7, region: "Test region"})]]);
  globalThis.window = {
    location: {hostname: "example.test", protocol: "http:", host: "example.test"},
    localStorage: {getItem: key => storage.get(key) ?? null, setItem() {}},
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events), setTimeout, clearTimeout,
  };
  globalThis.Image = class {};
  const png = "data:image/png;base64,iVBORw0KGgo=";
  const runtimePng = "data:image/png;base64,AQIDBA==";
  const bounds = {x_start: 10, x_end: 30, y_start: 20, y_end: 60};
  const oversized = {x_start: -60, x_end: 260, y_start: 10, y_end: 210};
  const snapshot = {image: png, source: "liveview", width: 1, height: 1, bounds};
  const samples = [0, 0, 40, 40].map((gray, pass) => ({pass, cumulativeDose: pass, estimatedDepthNM: null,
    grayLevel: gray, referenceRelativeGray: gray, contrastJump: pass === 0 ? null : pass === 2 ? 40 : 0,
    referenceThreshold: pass === 0 ? null : 1, regions: [], ...(pass === 2 && {snapshot})}));
  globalThis.fetch = async input => {
    const url = new URL(String(input), "http://example.test");
    const empty = url.searchParams.get("technologyNode") === "5nm";
    return url.pathname.endsWith("/snapshots")
      ? Response.json({snapshots: empty ? [] : [{id: "run-1", pattern_key: "solidBox", pass: 7,
        snapshot: {...snapshot, image: runtimePng, bounds: oversized}}]})
      : Response.json({document: empty ? null : {patternKey: "solidBox", samples}});
  };
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    const {store} = await vite.ssrLoadModule("/src/store/index.ts");
    const {fetchProcessingPatterns, setPatternTechnicalNode} = await vite.ssrLoadModule("/src/store/processingSlice.ts");
    const {updateROI} = await vite.ssrLoadModule("/src/store/scanSlice.ts");
    const {ProfileComparisonChart} = await vite.ssrLoadModule("/src/components/ProfileComparisonChart.tsx");
    const {LayerControl} = await vite.ssrLoadModule("/src/components/LayerControl.tsx");
    const {ProcessingImagePanel} = await vite.ssrLoadModule("/src/components/ProcessingImagePanel.tsx");
    const {ROIEditor} = await vite.ssrLoadModule("/src/components/ROIEditor.tsx");
    const {fetchDefaults} = await vite.ssrLoadModule("/src/store/statusSlice.ts");
    const {showProfileImageReview} = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    store.dispatch(fetchProcessingPatterns.fulfilled({patterns: [{key: "solidBox", caption: "Solid box",
      model: "SolidBoxModel", roi: "rect", icon: "patternSolidBox", parameters: []}], materials: [], lensLookup: null}, "link"));
    store.dispatch(setPatternTechnicalNode({key: "solidBox", nodeName: "7nm"}));
    store.dispatch(fetchDefaults.fulfilled({is_production: false, simulation: {enabled: true}}, "link"));
    store.dispatch(updateROI({imageDataUrl: png, imageKind: "file",
      imageBounds: {x_start: 0, x_end: 100, y_start: 0, y_end: 100},
      viewport_x_start: 0, viewport_x_end: 640, viewport_y_start: 0, viewport_y_end: 640}));
    await act(async () => {
      renderer = create(React.createElement(Provider, {store},
        React.createElement(ProfileComparisonChart, {patternKey: "solidBox"}),
        React.createElement(ProcessingImagePanel, {headerHost: null},
          React.createElement(ROIEditor, {variant: "canvas", processingPreview: "raster", disabled: false}))));
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    const target = renderer.root.findByProps({"aria-label": "Target gray boundary"});
    assert.equal(target.props.value, 0, "a saved profile defaults to its first boundary");
    await act(async () => target.props.onChange({target: {value: ""}}));
    assert.equal(renderer.root.findAllByType(LayerControl).length, 0);
    assert.equal(renderer.root.findAllByProps({type: "radio"}).length, 0);
    const canvas = renderer.root.findByType(ROIEditor);
    const grid = () => renderer.root.find(node => node.type === "div" && node.props.id === "processing-image-panel-grid");
    await act(async () => {store.dispatch(showProfileImageReview({owner: "previous", capture: {image: png, bounds}}));});
    assert.match(grid().props.className, /image-panel-grid--2/, "a previous review can be open");
    await act(async () => { target.props.onChange({target: {value: "0"}}); await new Promise(resolve => setTimeout(resolve, 20)); });
    assert.match(grid().props.className, /image-panel-grid--1/);
    assert.equal(renderer.root.findByType(LayerControl).props.image, png);
    const showImage = renderer.root.findByProps({className: "layer-control__saved-title"});
    assert.equal(showImage.props["aria-expanded"], false);
    const imageBody = () => renderer.root.findByProps({id: showImage.props["aria-controls"]});
    assert.equal(imageBody().props.hidden, true);
    await act(async () => showImage.props.onClick());
    const hideImage = renderer.root.findByProps({className: "layer-control__saved-title"});
    assert.equal(hideImage.props["aria-expanded"], true);
    assert.equal(imageBody().props.hidden, false);
    const fields = imageBody().findByProps({className: "profile-gray__controller-fields"});
    const enable = fields.findByProps({role: "switch"});
    assert.equal(enable.props.checked, false);
    await act(async () => enable.props.onChange({target: {checked: true}}));
    assert.equal(enable.props.checked, true);
    assert.equal(fields.findByProps({"aria-label": "Recess (%)"}).props.disabled, false);
    await act(async () => fields.findByProps({className: "btn profile-gray__controller-reset-btn"}).props.onClick());
    assert.equal(enable.props.checked, false);
    assert.equal(fields.findByProps({"aria-label": "Recess (%)"}).props.disabled, true);
    await act(async () => hideImage.props.onClick());
    assert.equal(imageBody().props.hidden, true);
    assert.equal(renderer.root.findAllByProps({role: "dialog"}).length, 0);
    assert.equal(renderer.root.findByType(ROIEditor), canvas, "the original editor stays in place");
    assert.equal(renderer.root.findAllByProps({"aria-label": "Metal capture"}).length, 0);
    await act(async () => {
      store.dispatch(setPatternTechnicalNode({key: "solidBox", nodeName: "5nm"}));
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    assert.equal(renderer.root.findAllByType(LayerControl).length, 0, "a node without a profile has no layer controls");
    assert.match(grid().props.className, /image-panel-grid--1/);
    assert.equal(renderer.root.findAllByType("img").length, 0, "the old capture is removed");
    assert.equal(renderer.root.findByType(ROIEditor), canvas, "the original editor is restored");
    assert.equal(store.getState().scan.roi.imageDataUrl, png, "the original image is preserved");
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
  }
});
