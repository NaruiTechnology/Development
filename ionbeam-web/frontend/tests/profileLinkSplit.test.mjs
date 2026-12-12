import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import {Provider} from "react-redux";
import {act, create} from "react-test-renderer";
import {createServer} from "vite";

test("Link opens the profile in a dialog without changing the parent canvas, and closes on node change", async () => {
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
  const sample = {pass: 2, estimatedDepthNM: 1, grayLevel: 80, referenceRelativeGray: 0,
    contrastJump: null, referenceThreshold: null, regions: [],
    snapshot: {image: png, source: "liveview", width: 1, height: 1, bounds}};
  globalThis.fetch = async input => {
    const url = new URL(String(input), "http://example.test");
    const empty = url.searchParams.get("technologyNode") === "5nm";
    return url.pathname.endsWith("/snapshots")
      ? Response.json({snapshots: empty ? [] : [{id: "run-1", pattern_key: "solidBox", pass: 7,
        snapshot: {...sample.snapshot, image: runtimePng, bounds: oversized}}]})
      : Response.json({document: empty ? null : {patternKey: "solidBox", samples: [sample]}});
  };
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    const {store} = await vite.ssrLoadModule("/src/store/index.ts");
    const {fetchProcessingPatterns, setPatternTechnicalNode} = await vite.ssrLoadModule("/src/store/processingSlice.ts");
    const {updateROI} = await vite.ssrLoadModule("/src/store/scanSlice.ts");
    const {ProfileComparisonChart} = await vite.ssrLoadModule("/src/components/ProfileComparisonChart.tsx");
    const {ProfileLinkDialog} = await vite.ssrLoadModule("/src/components/ProfileLinkDialog.tsx");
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
    const radio = renderer.root.findAllByType("input").find(input => input.props.type === "radio" && input.props.value === "link");
    assert.ok(radio, "Link is available even when the profile has no gray controller boundary");
    const canvas = renderer.root.findByType(ROIEditor);
    const grid = () => renderer.root.find(node => node.type === "div" && node.props.id === "processing-image-panel-grid");
    await act(async () => {store.dispatch(showProfileImageReview({owner: "previous", capture: {image: png, bounds}}));});
    assert.match(grid().props.className, /image-panel-grid--2/, "a previous review can be open");
    await act(async () => { radio.props.onChange(); await new Promise(resolve => setTimeout(resolve, 20)); });
    assert.match(grid().props.className, /image-panel-grid--1/);
    assert.equal(renderer.root.findByType(ProfileLinkDialog).props.image, png);
    assert.equal(renderer.root.findByType(ROIEditor), canvas, "the original editor stays in place");
    const capture = renderer.root.findByProps({"aria-label": "Metal capture"});
    await act(async () => { capture.props.onChange({target: {value: "runtime:run-1"}}); });
    assert.equal(renderer.root.findByType(ProfileLinkDialog).props.image, runtimePng, "runtime capture can be selected explicitly");
    await act(async () => {
      store.dispatch(setPatternTechnicalNode({key: "solidBox", nodeName: "5nm"}));
      await new Promise(resolve => setTimeout(resolve, 20));
    });
    const action = value => renderer.root.findAllByType("input").find(input => input.props.type === "radio" && input.props.value === value);
    assert.equal(action("cut").props.checked, true, "the new profile initializes with its default action");
    assert.match(grid().props.className, /image-panel-grid--1/);
    assert.equal(renderer.root.findAllByType("img").length, 0, "the old capture is removed");
    assert.equal(renderer.root.findByType(ROIEditor), canvas, "the original editor is restored");
    assert.equal(store.getState().scan.roi.imageDataUrl, png, "the original image is preserved");
    await act(async () => action("link").props.onChange());
    assert.match(grid().props.className, /image-panel-grid--1/);
    assert.ok(renderer.root.findByType(ProfileLinkDialog));
    await act(async () => action("cut").props.onChange());
    assert.match(grid().props.className, /image-panel-grid--1/);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
  }
});
