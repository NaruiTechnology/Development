import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import {Provider} from "react-redux";
import {act, create} from "react-test-renderer";
import {createServer} from "vite";

for (const source of ["live", "fixture", "legacy"]) test(`LayerControl opens the selected ${source} transition`, async () => {
  const replay = source === "fixture";
  const events = new EventTarget();
  const storage = new Map([["ionbeam:selectedEquipmentId", "7"],
    ["ionbeam:selectedEquipmentRegion", JSON.stringify({id: 7, region: "Test region"})]]);
  const previous = {window: globalThis.window, fetch: globalThis.fetch, Image: globalThis.Image};
  globalThis.Image = class {};
  globalThis.window = {location: {hostname: "example.test", protocol: "http:", host: "example.test"},
    localStorage: {getItem: key => storage.get(key) ?? null, setItem() {}},
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events), setTimeout, clearTimeout};
  const capture = image => ({image, ...(source === "legacy" ? {} : {source: "liveview"}), width: 1, height: 1, bounds: {x_start: 0, x_end: 1, y_start: 0, y_end: 1}});
  const atTransition = "data:image/png;base64,VFJBTlNJVElPTg==", later = "data:image/png;base64,TEFURVI=";
  const samples = [0, 0, 40, 40].map((gray, pass) => ({...(replay
    ? {image: `${pass + 7}.png`, replayIndex: pass + 6, recordedDepthNM: null,
      imageData: pass === 2 ? atTransition : later}
    : {pass, cumulativeDose: pass, estimatedDepthNM: null,
      ...(pass === 2 ? {snapshot: capture(atTransition)} : pass === 3 ? {snapshot: capture(later)} : {})}),
    grayLevel: gray, referenceRelativeGray: gray, contrastJump: pass === 0 ? null : pass === 2 ? 40 : 0,
    referenceThreshold: pass === 0 ? null : 1, regions: []}));
  let saved;
  globalThis.fetch = async (input, options) => {
    if (options?.method === "PUT") {
      saved = JSON.parse(options.body);
      return Response.json({ok: true});
    }
    return String(input).includes("/snapshots?") ? Response.json({snapshots: []})
      : Response.json({document: {patternKey: "solidBox", samples}});
  };
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    const {store} = await vite.ssrLoadModule("/src/store/index.ts");
    const {fetchProcessingPatterns, setPatternTechnicalNode} = await vite.ssrLoadModule("/src/store/processingSlice.ts");
    const {ProfileComparisonChart} = await vite.ssrLoadModule("/src/components/ProfileComparisonChart.tsx");
    const {LayerControl} = await vite.ssrLoadModule("/src/components/LayerControl.tsx");
    store.dispatch(fetchProcessingPatterns.fulfilled({patterns: [{key: "solidBox", caption: "Solid box", model: "SolidBoxModel",
      roi: "rect", icon: "patternSolidBox", parameters: []}], materials: [], lensLookup: null}, "boundary"));
    store.dispatch(setPatternTechnicalNode({key: "solidBox", nodeName: "7nm"}));
    await act(async () => { renderer = create(React.createElement(Provider, {store},
      React.createElement(ProfileComparisonChart, {patternKey: "solidBox"}))); await new Promise(resolve => setTimeout(resolve, 50)); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    const target = renderer.root.findByProps({"aria-label": "Target gray boundary"});
    assert.equal(target.props.value, "");
    assert.equal(renderer.root.findAllByType(LayerControl).length, 0);
    await act(async () => {target.props.onChange({target: {value: "0"}}); await new Promise(resolve => setTimeout(resolve, 20));});
    if (source === "legacy") {
      assert.equal(renderer.root.findByType(LayerControl).props.image, null, "legacy analysis rasters require explicit selection");
      await act(async () => {renderer.root.findByProps({"aria-label": "Metal capture"}).props.onChange({target: {value: "Saved profile:pass:2"}});});
    }
    assert.equal(renderer.root.findByType(LayerControl).props.image, atTransition);
    if (replay) {
      const {profileTransitionSampleKey} = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
      await act(async () => renderer.root.findByType(LayerControl).props.onToleranceChange(45));
      const save = renderer.root.find(node => node.type === "button" && node.children.includes("Save"));
      assert.equal(save.props.disabled, false);
      await act(async () => save.props.onClick());
      assert.equal(saved.controller.target, profileTransitionSampleKey(samples[2]));
      assert.equal(saved.controller.tolerance, 0.45);
      assert.equal(target.props.value, 0, "a saved controller restores the same boundary after saving");
    }
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
});
