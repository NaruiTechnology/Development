import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import {Provider} from "react-redux";
import {act, create} from "react-test-renderer";
import {createServer} from "vite";

test("Layer profile footer tracks empty, live-only and saved profiles", async () => {
  const previous = {window: globalThis.window, fetch: globalThis.fetch};
  const storage = new Map([["ionbeam:selectedEquipmentId", "7"],
    ["ionbeam:selectedEquipmentRegion", JSON.stringify({id: 7, region: "Test region"})]]);
  globalThis.window = Object.assign(new EventTarget(), {
    location: {hostname: "example.test", protocol: "http:", host: "example.test"},
    localStorage: {getItem: key => storage.get(key) ?? null, setItem() {}}, setTimeout, clearTimeout,
  });
  let saved = null;
  const reads = [];
  globalThis.fetch = async (input, options) => {
    const node = new URL(String(input), "http://example.test").searchParams.get("technologyNode");
    if (options?.method !== "PUT") reads.push(node);
    if (node === "5nm") return Response.json({document: null});
    if (options?.method === "PUT") saved = JSON.parse(options.body);
    return Response.json({document: saved});
  };
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    const {store} = await vite.ssrLoadModule("/src/store/index.ts");
    const {fetchProcessingPatterns, selectPattern, setPatternRoi} = await vite.ssrLoadModule("/src/store/processingSlice.ts");
    const {profileRunStarted, profileSampleRecorded} = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    const {profileSeriesKey} = await vite.ssrLoadModule("/src/lib/profileScope.ts");
    const {PatternProfilePanel} = await vite.ssrLoadModule("/src/components/PatternProfilePanel.tsx");
    const {ProcessingPatternCards} = await vite.ssrLoadModule("/src/components/ProcessingPatternsPanel.tsx");
    const patternKey = "solidBox";
    store.dispatch(fetchProcessingPatterns.fulfilled({patterns: [{key: patternKey, caption: "Solid box",
      model: "SolidBoxModel", roi: "rect", icon: "patternSolidBox", parameters: []}], materials: [], lensLookup: null}, "footer"));
    store.dispatch(selectPattern(patternKey));
    await act(async () => {
      renderer = create(React.createElement(Provider, {store},
        React.createElement(PatternProfilePanel, null),
        React.createElement(ProcessingPatternCards, {disabled: false})));
    });
    const choose = value => act(async () => {
      renderer.root.findByProps({className:"field pattern-technical-node"}).findByType("select").props.onChange({target:{value}});
    });
    await choose("7nm");
    assert.ok(reads.includes("7nm"), "selecting a node loads its profile before an ROI is drawn");
    const body = () => renderer.root.findByProps({className:"profile-gray__layer-profile-body"});
    const headerHelp = body().parent.findByType("legend").find(node =>
      node.type === "button" && node.props["aria-label"]?.includes("YAML"));
    assert.equal(headerHelp.props.disabled, false, "YAML is available before any boundaries exist");
    const button = text => body().findByType("footer").find(node => node.type === "button" && node.children.includes(text));
    assert.equal(body().findAllByType("button").some(node => node.children.includes("Reload saved plot")), false);
    assert.equal(body().props.hidden, true);
    assert.equal(renderer.root.findAll(node => node.children.includes("No Profile frames captured yet.")).length, 0);
    assert.equal(button("Save").props.disabled, true);
    const key = profileSeriesKey(patternKey, "7nm");
    await act(async () => {
      store.dispatch(profileRunStarted({key, patternKey}));
      store.dispatch(profileSampleRecorded({key, sample: {pass:0, cumulativeDose:0, estimatedDepthNM:null,
        grayLevel:10, referenceRelativeGray:0, contrastJump:null, referenceThreshold:null, regions:[]}}));
    });
    assert.equal(body().props.hidden, false);
    assert.equal(button("Save").props.disabled, false);
    await act(async () => button("Save").props.onClick());
    assert.equal(saved.samples.length, 1);
    assert.equal(body().children.at(-1).type, "footer");
    await act(async () => {store.dispatch(profileRunStarted({key, patternKey}));});
    assert.equal(body().props.hidden, false, "a saved profile remains visible without live samples");
    await act(async () => {
      store.dispatch(setPatternRoi({key: patternKey, roi: {x_start: 1, x_end: 3, y_start: 1, y_end: 3}}));
    });
    await choose("5nm");
    assert.equal(body().props.hidden, true);
    await choose("7nm");
    assert.deepEqual(reads.slice(-2), ["5nm", "7nm"]);
    assert.equal(body().props.hidden, false, "returning to a saved node opens the profile without Reload");
    assert.equal(body().findAllByType("button").some(node => node.children.includes("Reload saved plot")), false);
    await choose("5nm");
    saved.samples = [0, 0, 40, 40].map((gray, pass) => ({...saved.samples[0], pass,
      referenceRelativeGray: gray, contrastJump: pass === 2 ? 40 : 0, referenceThreshold: 5}));
    await choose("7nm");
    const row = body().findByProps({className: "profile-gray__boundary-controls"});
    assert.equal(row.children[0].props["aria-label"], "Target gray boundary");
    assert.equal(row.children[1].findByType("button").props["aria-label"], "Layer detection and validation rules");
    const reference = React.Children.toArray(row.children[1].props.children)
      .map(child => child.props.children).find(child => child?.type === "a");
    assert.equal(reference.props.href, "https://align-analoglayout.github.io/ALIGN-public/notes/adding_pdk.html");
    assert.match(reference.props.children, /ALIGN.*DRC/);
    const sharedReference = React.Children.toArray(row.children[1].props.children)
      .find(child => child.type === React.Fragment);
    const yaml = React.Children.toArray(sharedReference.props.children)
      .find(child => child.props.className === "profile-rules-yaml");
    assert.match(yaml.props.children, /^layer_rule:\n  id: interconnect_plane_integrity/);
    assert.ok(yaml.props.children.includes('applies_to: [M_i, V_i, "M_{i+1}"]'));
    assert.match(yaml.props.children, /max_coupling_cap_ratio: null/);
  } finally {
    await act(async () => renderer?.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
});
