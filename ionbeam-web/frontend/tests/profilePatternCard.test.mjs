import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { Provider } from "react-redux";
import { act, create } from "react-test-renderer";
import { createServer } from "vite";

test("Advanced appends a separate Solid Box Profile with its own depth and controls", async () => {
  const previous = { window: globalThis.window, fetch: globalThis.fetch };
  globalThis.window = {
    location: { hostname: "example.test", protocol: "http:", host: "example.test" },
    localStorage: { getItem: () => null, setItem() {} },
    addEventListener() {}, removeEventListener() {},
  };
  globalThis.fetch = async () => Response.json({ patterns: [] });
  const vite = await createServer({
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: "custom",
  });
  let renderer;
  try {
    const { store } = await vite.ssrLoadModule("/src/store/index.ts");
    const { fetchProcessingPatterns, createPatternRoi, selectPattern } = await vite.ssrLoadModule("/src/store/processingSlice.ts");
    const { ProcessingPatternCards, ProcessingPatternsPanel } = await vite.ssrLoadModule("/src/components/ProcessingPatternsPanel.tsx");
    const { prepareExposureSequence } = await vite.ssrLoadModule("/src/lib/exposureSequence.ts");
    const { LensLookup: lensLookup } = JSON.parse(readFileSync(new URL("../../../GlasgowDataIO/Json/processingPatterns.json", import.meta.url)));
    const parameters = [
      { name: "depth", label: "Depth", default: 1, min: 0.001, max: 1000, step: 0.1, unit: "um" },
      { name: "beamCurrent", label: "Beam current", default: 150, min: 0, step: 1, unit: "pA" },
      { name: "dwell", label: "Dwell", default: 1, min: 0.125, step: 0.125, unit: "us" },
      { name: "overlap", label: "Overlap", default: 50, min: 0, max: 99.9, step: 1, unit: "%" },
    ].map(parameter => ({ type: "float", ...parameter }));
    const circle = { key: "circle", caption: "Circle", model: "CircleModel", roi: "circle", icon: "patternCircle", parameters };
    const solidBox = { key: "solidBox", caption: "Solid box", model: "SolidBoxModel", roi: "rect", icon: "patternSolidBox",
      parameters: [...parameters, ...["width", "height"].map(name => ({
        name, label: name, type: "float", default: 1, min: 0.001, step: 0.1, unit: "world",
      }))] };
    const materials = [{ name: "Au", brightness: 2.65, removalRateUM3PerNC: 1.5 },
      { name: "Si", brightness: 1, removalRateUM3PerNC: 0.27 }];
    const catalogue = { patterns: [solidBox, circle], materials, lensLookup };
    const legacyProfile = { ...circle, key: "profile", caption: "Profile" };
    store.dispatch(fetchProcessingPatterns.fulfilled({
      ...catalogue, patterns: [circle, legacyProfile],
    }, "legacy-profile"));
    store.dispatch(createPatternRoi({ key: "profile", roi: { cx: 100, cy: 100, radius: 7.5 } }));
    store.dispatch(fetchProcessingPatterns.fulfilled({
      ...catalogue, patterns: [...catalogue.patterns, legacyProfile],
    }, "mixed-catalogue"));
    assert.equal(store.getState().processing.specs.find(spec => spec.key === "profile").model, "SolidBoxModel");
    assert.equal(store.getState().processing.instances.profile.roi, null);
    store.dispatch(fetchProcessingPatterns.fulfilled(catalogue, "profile-card"));
    assert.equal(store.getState().processing.instances.profile.roi, null);
    assert.equal(store.getState().processing.instances.profile.enabled, false);
    store.dispatch(selectPattern(null));

    await act(async () => {
      renderer = create(React.createElement(Provider, { store },
        React.createElement(ProcessingPatternsPanel, { disabled: false, imageAvailable: true }),
        React.createElement(ProcessingPatternCards, { disabled: false })));
    });
    const tab = name => renderer.root.findByProps({ id: `pattern-table-tab-${name}` });
    const palette = () => renderer.root.findByProps({ role: "toolbar" }).findAllByType("button");
    const card = key => renderer.root.findByProps({ "data-pattern": key });
    const depth = key => card(key).findByProps({ "aria-label": "Depth (µm)" });
    assert.deepEqual(palette().map(button => button.props["aria-label"]), ["Solid box", "Circle"]);
    assert.equal(renderer.root.findAllByProps({ "data-pattern": "profile" }).length, 0);

    await act(async () => tab("custom").props.onClick());
    const buttons = palette();
    assert.deepEqual(buttons.map(button => button.props["aria-label"]), ["Solid box", "Circle", "Profile"]);
    assert.equal(buttons.at(-1).findByType("rect").props.width, "16");
    assert.equal(buttons.at(-1).findAllByType("circle").length, 0);
    assert.ok(buttons.at(-1).findByType("path"));
    assert.equal(buttons.at(-1).findByType("g").props.stroke, "lawngreen");
    await act(async () => buttons.at(-1).props.onClick());
    assert.equal(store.getState().processing.activeKey, "profile");

    const roi = { x_start: 90, x_end: 105, y_start: 95, y_end: 105 };
    await act(async () => store.dispatch(createPatternRoi({ key: "profile", roi })));
    const { processing, scan } = store.getState();
    assert.equal(processing.instances.profile.material, "Si");
    assert.equal(processing.instances.profile.parameters.width, 15);
    assert.equal(processing.instances.profile.parameters.height, 10);
    assert.equal(processing.instances.circle.material, "Au");
    const [profilePlan] = prepareExposureSequence(processing, scan.roi, false);
    assert.equal(profilePlan.node.exposure.model, "SolidBoxModel");
    assert.equal(profilePlan.request.lattice.shape.kind, "rect");
    assert.equal(profilePlan.node.exposure.material, "Si");
    assert.equal(profilePlan.node.exposure.removalRate, 0.27);
    await act(async () => card("profile").findByProps({ className: "pattern-parameters-card__toggle" }).props.onClick());
    assert.equal(card("profile").findByProps({ id: "pattern-parameters-profile" }).props.hidden, false);
    assert.equal(depth("profile").props.value, "1.00");
    assert.ok(card("profile").findByProps({ className: "field profile-depth-field" }).findByType("input"));
    const material = () => card("profile").findByProps({ "aria-label": "Profile: Material" });
    const removalRate = () => card("profile").findByProps({ "aria-label": "Profile: Sr" });
    assert.equal(material().props.value, "Si");
    assert.equal(removalRate().props.children, "0.27");
    await act(async () => material().props.onChange({ target: { value: "Au" } }));
    await act(async () => store.dispatch(fetchProcessingPatterns.fulfilled(catalogue, "profile-card")));
    assert.equal(material().props.value, "Au");
    assert.equal(removalRate().props.children, "1.5");
    assert.equal(depth("circle").props.value, "1.00");
    assert.equal(card("circle").findAllByProps({ "aria-label": "Circle: Material" }).length, 0);
    assert.equal(card("circle").findAllByProps({ "aria-label": "Circle: Sr" }).length, 0);
    assert.equal(card("solidBox").findAllByProps({ "aria-label": "Solid box: Material" }).length, 0);

    await act(async () => tab("default").props.onClick());
    assert.deepEqual(palette().map(button => button.props["aria-label"]), ["Solid box", "Circle"]);
    assert.equal(renderer.root.findAllByProps({ "data-pattern": "profile" }).length, 0);
    assert.deepEqual(store.getState().processing.instances.profile.roi, roi);
    assert.equal(store.getState().processing.instances.profile.enabled, false);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
});
