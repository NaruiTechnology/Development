import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { Provider } from "react-redux";
import { act, create } from "react-test-renderer";
import { createServer } from "vite";

test("Advanced appends a separate Solid Box Profile with its own depth and controls", async () => {
  const previous = { window: globalThis.window, fetch: globalThis.fetch };
  const storage = new Map([
    ["ionbeam:selectedEquipmentId", "7"],
    ["ionbeam:selectedEquipmentRegion", JSON.stringify({ id: 7, region: "Test region" })],
  ]);
  const samples = [
    { pass: 0, grayLevel: 100, referenceRelativeGray: 0, contrastJump: null, peak: 55 },
    { pass: 1, grayLevel: 108, referenceRelativeGray: 8, contrastJump: 8, peak: 96 },
    { pass: 2, grayLevel: 108, referenceRelativeGray: 8, contrastJump: 0, peak: 99 },
  ].map(({peak, ...sample}) => ({
    ...sample, regions: [], referenceThreshold: 4, estimatedDepthNM: null,
    structure: {floor: 50, peak, brightFraction: 0.4},
  }));
  globalThis.window = {
    location: { hostname: "example.test", protocol: "http:", host: "example.test" },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem() {} },
    addEventListener() {}, removeEventListener() {},
  };
  globalThis.fetch = async input => String(input).includes("/api/processing/profile-history?")
    ? Response.json({ document: { samples } })
    : Response.json({ patterns: [] });
  const vite = await createServer({
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: "custom",
  });
  let renderer;
  try {
    const { store } = await vite.ssrLoadModule("/src/store/index.ts");
    const { fetchProcessingPatterns, createPatternRoi, selectPattern, setPatternMaterial } = await vite.ssrLoadModule("/src/store/processingSlice.ts");
    const { ProcessingPatternCards, ProcessingPatternsPanel } = await vite.ssrLoadModule("/src/components/ProcessingPatternsPanel.tsx");
    const { profileSeriesKey, profileTechnologyNode } = await vite.ssrLoadModule("/src/lib/profileScope.ts");
    const { profileRunStarted, profileSampleRecorded } = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    const { PatternOverlay } = await vite.ssrLoadModule("/src/components/PatternOverlay.tsx");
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
      { name: "Si", brightness: 1, removalRateUM3PerNC: 0.27 },
      { name: "Cu", caption: "Copper", brightness: 1.88, grayValueRange: [140, 180], removalRateUM3PerNC: 1 }];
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

    const api = {
      sampleGrayAtClient: () => null,
      pointFromClient: (x, y) => ({ x, y }),
      toWorld: point => point,
    };
    await act(async () => {
      renderer = create(React.createElement(Provider, { store },
        React.createElement(ProcessingPatternsPanel, { disabled: false, imageAvailable: true }),
        React.createElement(ProcessingPatternCards, { disabled: false }),
        React.createElement(PatternOverlay, { disabled: false, api })));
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
    const overlay = () => renderer.root.findByProps({ "data-testid": "pattern-overlay" });
    const pointer = (x, y) => ({
      clientX: x, clientY: y, button: 0, pointerId: 1,
      preventDefault() {}, stopPropagation() {},
      currentTarget: { setPointerCapture() {} },
      target: { closest: () => null },
    });
    await act(async () => overlay().props.onPointerDown(pointer(105, 105)));
    await act(async () => overlay().props.onPointerUp(pointer(90, 95)));
    assert.deepEqual(store.getState().processing.instances.profile.roi, roi,
      "the Profile rectangle uses the release point even without an intermediate pointermove");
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
    const chart = renderer.root.findByProps({ className: "profile-gray__plot" });
    assert.equal(renderer.root.findByProps({ className: "profile-gray" }).findByType("figcaption").props.hidden, true);
    assert.equal(chart.findAllByProps({ className: "profile-gray__marker profile-gray__saved-marker" }).length, 1,
      "drawing a Profile ROI renders transition markers from saved history");
    assert.equal(chart.findByProps({ className: "profile-gray__metal-label" }).children.join(""), "Pass 1");
    assert.equal(chart.findAllByProps({ className: "profile-gray__metal-span" }).length, 1,
      "the metal rail connects passes 1 and 2");
    const metalRow = renderer.root.findByProps({ className: "profile-gray__metal-transition" });
    assert.equal(renderer.root.findByProps({ className: "profile-gray__metal-link" }).props.href, `#${metalRow.props.id}`);
    assert.deepEqual(metalRow.findAllByType("small").map(note => note.children.join("")), [
      "Metal layer candidate", "1.1× bright to dark", "1.92× bright to dark", "Closest brightness match · Copper",
    ]);

    const key = profileSeriesKey("profile", profileTechnologyNode(processing.instances.profile));
    await act(async () => {
      store.dispatch(profileRunStarted({ key, patternKey: "profile" }));
      for (const sample of samples) store.dispatch(profileSampleRecorded({ key, sample }));
    });
    assert.equal(chart.findAllByProps({ className: "profile-gray__marker" }).length, 1,
      "live transition markers render alongside the saved markers");
    assert.equal(chart.findAllByProps({ className: "profile-gray__metal-diamond" }).length, 2,
      "live and saved metal onsets both render");
    assert.equal(chart.findAllByProps({ className: "profile-gray__metal-label" }).length, 1,
      "the caption identifies the saved series whose transition is listed");
    await act(async () => card("profile").findByProps({ className: "pattern-parameters-card__toggle" }).props.onClick());
    assert.equal(card("profile").findByProps({ id: "pattern-parameters-profile" }).props.hidden, false);
    assert.equal(depth("profile").props.value, "1.00");
    assert.ok(card("profile").findByProps({ className: "field profile-depth-field" }).findByType("input"));
    await act(async () => store.dispatch(setPatternMaterial({ key: "profile", material: "Au" })));
    await act(async () => store.dispatch(fetchProcessingPatterns.fulfilled(catalogue, "profile-card")));
    assert.equal(store.getState().processing.instances.profile.material, "Au");
    assert.equal(depth("circle").props.value, "1.00");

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
