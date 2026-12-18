import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { Provider } from "react-redux";
import { act, create } from "react-test-renderer";
import { createServer } from "vite";

async function harness({replay = false, hasTransition = true, profile = null} = {}) {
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
  if (profile) samples.splice(0, samples.length, ...profile.map(([grayLevel, floor, peak, stripeX], pass) => ({
    ...samples[Math.min(pass, 2)], grayLevel, pass, structure: {floor, peak, brightFraction: 0.5, stripeX, stripeY: 0}
  })));
  const calls = { profile: 0, replay: 0 };
  const plotContainer = {clientWidth: 640};
  let onPlotResize;
  globalThis.window = {
    location: { hostname: "example.test", protocol: "http:", host: "example.test" },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem() {} },
    addEventListener() {}, removeEventListener() {},
    ResizeObserver: class {
      constructor(callback) { this.callback = callback; }
      observe(node) { if (node === plotContainer) onPlotResize = this.callback; }
      disconnect() { if (onPlotResize === this.callback) onPlotResize = undefined; }
    },
    setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: id => clearTimeout(id),
  };
  globalThis.fetch = async input => {
    const url = String(input);
    if (url.includes("/api/processing/profile-history?")) {
      calls.profile++;
      return url.includes("available=1") ? Response.json({ available: true }) : Response.json({ document: { samples: hasTransition ? samples : samples.slice(0, 1) } });
    }
    if (url.includes("/api/processing/profile-images")) {
      calls.replay++;
      return Response.json({ images: [] });
    }
    if (url.includes("current-account")) return replay
      ? Response.json({ ok: true, registered: true, user: { is_active: true, role: 1 } })
      : Response.json({ ok: false, error: "stop after gate" });
    if (url.includes("/api/defaults")) return Response.json({ is_production: false });
    return Response.json({ patterns: [] });
  };
  const vite = await createServer({ server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] }, appType: "custom" });
  const { store } = await vite.ssrLoadModule("/src/store/index.ts");
  const { fetchProcessingPatterns, createPatternRoi, selectPattern, setPatternEnabled } = await vite.ssrLoadModule("/src/store/processingSlice.ts");
  const { previewConfigDefaults } = await vite.ssrLoadModule("/src/store/statusSlice.ts");
  const { setProfileCreation, setExposureMode, setAdvancedMillingContext, profileRunStarted, profileSampleRecorded } = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
  const { ProcessingPatternCards, ProcessingPatternsPanel } = await vite.ssrLoadModule("/src/components/ProcessingPatternsPanel.tsx");
  const { useExposureRun } = await vite.ssrLoadModule("/src/hooks/useExposureRun.ts");
  const { LensLookup: lensLookup } = JSON.parse(readFileSync(new URL("../../../GlasgowDataIO/Json/processingPatterns.json", import.meta.url)));
  const parameters = [
    { name: "depth", label: "Depth", default: 1, min: 0.001, max: 1000, step: 0.1, unit: "um" },
    { name: "beamCurrent", label: "Beam current", default: 150, min: 0, step: 1, unit: "pA" },
    { name: "dwell", label: "Dwell", default: 1, min: 0.125, step: 0.125, unit: "us" },
    { name: "overlap", label: "Overlap", default: 50, min: 0, max: 99.9, step: 1, unit: "%" },
    ...["width", "height"].map(name => ({ name, label: name, default: 1, min: 0.001, step: 0.1, unit: "world" })),
  ].map(parameter => ({ type: "float", ...parameter }));
  const solidBox = { key: "solidBox", caption: "Solid box", model: "SolidBoxModel", roi: "rect", icon: "patternSolidBox", parameters };
  const materials = [{ name: "Si", brightness: 1, removalRateUM3PerNC: 0.27 },
    { name: "Cu", caption: "Copper", brightness: 1.88, grayValueRange: [140, 180], removalRateUM3PerNC: 1 }];
  store.dispatch(fetchProcessingPatterns.fulfilled({ patterns: [solidBox], materials, lensLookup }, "gate"));
  store.dispatch(createPatternRoi({ key: "solidBox", roi: { x_start: 90, x_end: 105, y_start: 95, y_end: 105 } }));
  store.dispatch(setPatternEnabled({ key: "solidBox", enabled: true }));
  store.dispatch(selectPattern("solidBox"));
  store.dispatch(previewConfigDefaults({ is_production: false }));
  store.dispatch(setExposureMode("milling"));
  if (replay) {
    store.dispatch(setAdvancedMillingContext(true));
    store.dispatch(selectPattern("profile"));
  }
  let run;
  function Runner() { run = useExposureRun(); return null; }
  let renderer;
  await act(async () => {
    renderer = create(React.createElement(Provider, { store },
      React.createElement(ProcessingPatternsPanel, { disabled: false, imageAvailable: true }),
      React.createElement(ProcessingPatternCards, { disabled: false }), React.createElement(Runner)), {
      createNodeMock: element => element.props.className === "profile-gray__plot" ? plotContainer : null,
    });
  });
  if (replay) {
    await act(async () => renderer.root.findByProps({ id: "pattern-table-tab-custom" }).props.onClick());
    await act(async () => { store.dispatch(selectPattern("profile")); });
  }
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 200)); });
  const record = (key, sample) => act(async () => { store.dispatch(profileSampleRecorded({ key, sample })); });
  const runStarted = (key, patternKey) => act(async () => { store.dispatch(profileRunStarted({ key, patternKey })); });
  return { store, renderer, vite, calls, samples, record, runStarted, setProfileCreation, start: () => run.start({ registerMilling: replay }),
    resizePlot: async width => {
      await act(async () => { plotContainer.clientWidth = width; onPlotResize(); });
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    },
    rows: () => renderer.root.findAll(node => typeof node.type === "string" && node.type === "tr"
      && String(node.props.className ?? "").split(" ").includes("profile-gray__row--highlight"))
      .map(row => row.findByProps({ scope: "row" }).children.find(child => typeof child === "string")) };
}

test("Create profile ON: the raw data row lights when the exposure reaches its point", async () => {
  const h = await harness();
  try {
    await act(async () => { h.store.dispatch(h.setProfileCreation(true)); });
    await act(async () => { await h.start(); });
    const { exposure } = h.store.getState();
    console.log("gates", JSON.stringify(exposure.profileGates), "highlight", JSON.stringify(exposure.profileHighlight), "error", exposure.error);
    assert.deepEqual(exposure.profileHighlight?.transitions, ["pass:1"], "Start tracks the detected transition");
    const transitionTable = h.renderer.root.findByProps({className: "profile-gray__table"});
    assert.deepEqual(transitionTable.findByType("thead").findAllByType("th").map(th => th.props.title),
      ["ID", "Measurement", "Material", "Gray level", "Gray jump", "Depth (nm)"]);
    assert.equal(transitionTable.findAllByType("input").length, 0);
    const plotWidth = () => Number(h.renderer.root.findByProps({className: "profile-gray__plot"})
      .findByType("svg").props.viewBox.split(" ")[2]);
    await h.resizePlot(640);
    assert.equal(plotWidth(), 640);
    await h.resizePlot(240);
    assert.equal(plotWidth(), 240);
    await h.resizePlot(840);
    assert.equal(plotWidth(), 840);
    assert.deepEqual(h.rows(), [], "nothing is lit before the exposure reaches a point");
    // The pass 1 transition: its raw data (Source) row lights when the run reaches pass 1.
    const key = exposure.profileHighlight.key;
    await h.record(key, h.samples[0]);
    assert.deepEqual(h.rows(), [], "samples from an earlier run (before this run starts) never count");
    await h.runStarted(key, "solidBox");
    assert.deepEqual(h.rows(), []);
    await h.record(key, h.samples[0]);
    assert.deepEqual(h.rows(), [], "pass 0 is before the transition point");
    await h.record(key, h.samples[1]);
    assert.deepEqual(h.rows(), ["Source"], "crossing pass 1 lights the raw data row");
    await h.record(key, h.samples[2]);
    assert.deepEqual(h.rows(), ["Source"], "it stays lit for the rest of the run");
  } finally {
    await act(async () => h.renderer.unmount());
    await h.vite.close();
  }
});

test("Create profile OFF: Start does not reload or redraw the Profile plot", async () => {
  const h = await harness();
  try {
    const before = h.calls.profile;
    const plot = () => h.renderer.root.findByProps({ className: "profile-gray__plot" });
    const svgBefore = plot().findByType("svg");
    await act(async () => { await h.start(); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
    console.log("profile fetches", before, "->", h.calls.profile, "error", h.store.getState().exposure.error);
    assert.equal(h.calls.profile, before, "no saved-profile reload");
    assert.equal(plot().findByType("svg"), svgBefore, "plot element not rebuilt");
    assert.equal(h.store.getState().exposure.profileHighlight, null);
  } finally {
    await act(async () => h.renderer.unmount());
    await h.vite.close();
  }
});

test("Profile PNG replay: Create profile OFF does not replay or redraw the plot", async () => {
  const h = await harness({ replay: true });
  try {
    const before = h.calls.profile;
    await act(async () => { await h.start(); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 300)); });
    console.log("replay OFF: replay requests", h.calls.replay, "profile fetches", before, "->", h.calls.profile,
      "error", h.store.getState().exposure.error);
    assert.equal(h.calls.replay, 0, "no PNG replay with the switch off");
    assert.equal(h.store.getState().exposure.profileHighlight, null);
  } finally {
    await act(async () => h.renderer.unmount());
    await h.vite.close();
  }
});

test("Profile PNG replay: Create profile ON lights the raw data row when the replay reaches it", async () => {
  const h = await harness({ replay: true });
  try {
    await act(async () => { h.store.dispatch(h.setProfileCreation(true)); });
    await act(async () => { await h.start(); });
    const { exposure } = h.store.getState();
    console.log("replay ON: replay requests", h.calls.replay, "highlight", JSON.stringify(exposure.profileHighlight), "error", exposure.error);
    assert.ok(h.calls.replay > 0, "replay runs with the switch on");
    assert.deepEqual(exposure.profileHighlight?.transitions, ["pass:1"], "Start tracks the detected transition");
    assert.equal(exposure.profileHighlight.tracking, true, "the replay run started recording");
    assert.deepEqual(h.rows(), [], "nothing is lit before the replay reaches a point");
    // Replay frames against a pass-based saved plot are matched by plot order.
    const key = exposure.profileHighlight.key;
    const frame = index => ({ ...h.samples[index], image: `${index + 1}.png`, replayIndex: index, recordedDepthNM: null });
    await h.record(key, frame(0));
    assert.deepEqual(h.rows(), []);
    await h.record(key, frame(1));
    assert.deepEqual(h.rows(), ["Source"], "frame 2 reaches the transition point and lights the raw data row");
  } finally {
    await act(async () => h.renderer.unmount());
    await h.vite.close();
  }
});

test("Create profile ON without detected transitions: Start continues without highlighting", async () => {
  const h = await harness({hasTransition: false});
  try {
    await act(async () => { h.store.dispatch(h.setProfileCreation(true)); });
    await act(async () => { await h.start(); });
    const { exposure } = h.store.getState();
    assert.equal(exposure.phase, "error");
    assert.match(exposure.error, /stop after gate/);
    assert.equal(exposure.profileHighlight, null);
    assert.equal(h.rows().length, 0);
  } finally {
    await act(async () => h.renderer.unmount());
    await h.vite.close();
  }
});

test("Layer Profile marks the stripe pair and keeps the fine Z-score trace aligned", async () => {
  const h = await harness({profile: [
    [114, 106, 123, 0], [84, 80, 90, 0], [80, 77, 85, 0], [80, 76, 83, 0],
    [75, 70, 78, 3], [71, 60, 78, 7], [49, 47, 59, 0], [49, 47, 56, 0],
    [63, 49, 88, 13], [72, 48, 93, 11], [80, 50, 100, 3],
  ]});
  try {
    await h.resizePlot(460);
    const chart = () => h.renderer.root.findByProps({className: "profile-gray"});
    const plot = () => chart().findByProps({className: "profile-gray__plot"});
    const bars = () => plot().findByProps({className: "profile-gray__change"}).findAllByType("rect");
    const controls = () => chart().findByProps({className: "profile-gray__plot-controls"});
    assert.ok(plot().findAllByType("title").some(n => n.children.join("").includes("Repeated stripes along X")));
    assert.ok(controls().findAllByType("select").some(select => select.props.value === "auto"), "Auto scale is the default");
    const rawMode = controls().findAllByType("select").find(select => select.props.value === "raw");
    assert.ok(rawMode, "Raw ΔGray is the default");
    await act(async () => rawMode.props.onChange({target: {value: "z"}}));
    await h.resizePlot(460);
    assert.equal(bars().length, 7);
    assert.ok(bars()[0].props.height > 7 && bars()[1].props.height > 6);
    function checkProfile() {
      const path = plot().findByProps({className: "profile-gray__z-profile"});
      assert.equal(path.props.strokeDasharray, "6 3 0.5 3");
      const points = path.props.d.trim().split(/[ML]/).slice(1);
      assert.equal(points.length, bars().length);
      points.forEach((point, i) => {
        const [cx, cy] = point.trim().split(" ").map(Number);
        const {x, y, width, height} = bars()[i].props;
        assert.ok(Math.abs(cx - (x + width / 2)) < 1e-6);
        assert.ok(Math.abs(cy - (y < 166 ? y : y + height)) <= 1);
      });
    }
    checkProfile();
    const fine = chart().findAllByType("input").find(node => node.parent.children.includes("Expand ±0.5σ (8×)"));
    await act(async () => fine.props.onChange({target: {checked: false}}));
    await h.resizePlot(476);
    checkProfile();
    const zMode = controls().findAllByType("select").find(node => node.props.value === "z");
    await act(async () => zMode.props.onChange({target: {value: "raw"}}));
    await h.resizePlot(420);
    assert.equal(bars().length, 10);
    assert.equal(plot().findAllByProps({className: "profile-gray__z-profile"}).length, 0);
  } finally {
    await act(async () => h.renderer.unmount());
    await h.vite.close();
  }
});
