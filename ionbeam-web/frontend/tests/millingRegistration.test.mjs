import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { Provider } from "react-redux";
import { act, create } from "react-test-renderer";
import { createServer } from "vite";
import {
  millingOffset, millingRegistrationBounds, profileCaptureRoi, registrationMask, registrationPitch, registrationRadius,
  placeRegistrationSamples, registrationRaster,
} from "../.test-dist/lib/millingRegistration.js";
import { millingSpotPositions } from "../.test-dist/lib/millingLiveView.js";

test("registration uses the calibrated field, actual raster pitch and full physical padding", () => {
  const field = {x_origin: 0, x_end: 20, y_origin: 0, y_end: 20};
  const edge = {x_start: 1.9, x_end: 4, y_start: 8, y_end: 12};
  assert.equal(millingRegistrationBounds(edge, field), null);
  assert.ok(millingRegistrationBounds({...edge, x_start: 2}, field));
  assert.deepEqual(millingRegistrationBounds(edge, field, 1.5), edge);
  assert.equal(millingRegistrationBounds(edge, field, 3), null);
  assert.deepEqual(millingOffset([2000, 64], field, 3.5), [2000, 64]);
  assert.equal(millingOffset([2000, 64], field, 1.5), null);
  assert.equal(registrationMask({x_start: 2, x_end: 18, y_start: 2, y_end: 18}, field, 512), null);
  assert.equal(registrationPitch(512), 32);
  assert.equal(registrationPitch(1024), 16);
  assert.equal(registrationRadius({...field, x_end: 10}, 0, 512), 105, "cover 2 µm even in a narrow field");
  assert.equal(registrationRadius({...field, x_end: 10}, 0, 1024), 207);

  const scale = 1 / 819.2;
  const calibrated = {...field, scanGeometry: {enabled: true,
    forward: {a: [scale, 0.5 * scale, 0, scale], b: [0, 0]},
    inverse: {a: [1 / scale, -0.5 / scale, 0, 1 / scale], b: [0, 0]},
  }};
  const roi = {x_start: 13, x_end: 15, y_start: 10, y_end: 12};
  assert.deepEqual(millingRegistrationBounds(roi, calibrated), roi);
  const mask = registrationMask(roi, calibrated, 512).pixels;
  assert.equal(mask[256 * 512 + 256], 0, "physical point (15, 10) is excluded");
  assert.equal(mask[201 * 512 + 338], 1, "point inside the enclosing DAC box but outside physical padding is retained");
  const fineMask = registrationMask(roi, calibrated, 1024).pixels;
  assert.equal(fineMask[512 * 1024 + 512], 0);
  assert.equal(fineMask[402 * 1024 + 676], 1);
  assert.equal(millingOffset([1638.31, 0], field), null,
    "a measured shift beyond 2 µm cannot round back into range");

  const centerRoi = {x_start: 9, x_end: 11, y_start: 9, y_end: 11};
  const selected = registrationMask(centerRoi, field, 512, 1, {x: 0.2, y: 0.2, radius: 0.08}).pixels;
  assert.equal(selected[102 * 512 + 102], 1, "the selected feature is retained");
  assert.equal(selected[102 * 512 + 160], 0, "drift padding must not add pixels outside the selected circle");
  assert.equal(selected[0], 0, "a custom circle restricts the reference area");
  const crop = registrationRaster(512, selected, true);
  assert.ok(crop.size < 160);
  assert.equal(crop.roi.x_end - crop.roi.x_start + 1, crop.size * 32);
  assert.equal(crop.roi.y_end - crop.roi.y_start + 1, crop.size * 32);
  const placed = placeRegistrationSamples(new Uint16Array(crop.size ** 2).fill(1234), 512, crop);
  assert.ok(selected.every((masked, index) => !masked || placed[index] === 1234),
    "the cropped raster covers all reference pixels, including drift padding");
  assert.equal(placed[0], 0);
  assert.equal(registrationRaster(512, selected, false).size, 512);
});

test("Advanced Milling starts without a reference circle and registers outside the padded ROI", {timeout: 20_000}, async () => {
  const previous = {window: globalThis.window, fetch: globalThis.fetch, WebSocket: globalThis.WebSocket};
  const events = [];
  const lensLookup = JSON.parse(readFileSync(new URL("../../../GlasgowDataIO/Json/processingPatterns.json", import.meta.url))).LensLookup;
  globalThis.window = {
    location: {hostname: "example.test", protocol: "http:", host: "example.test"},
    localStorage: {getItem: () => null, setItem() {}},
    addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout, setInterval, clearInterval,
  };
  const success = payload => Response.json(payload);
  let capabilities = {is_production: true, exposure_cell_ranges: true, exposure_session_stream: true,
    milling_drift_registration: true, raster: {}, vector: {}};
  const matches = new Map([[0, [0, 0]], [2, [32, -64]], [3, [-96, 32]]]);
  let axisOnly = false;
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/api/defaults")) return success(capabilities);
    if (String(url).endsWith("/api/admin/iobeam/custom-patterns")) return success({patterns: []});
    if (!String(url).endsWith("/milling-registration"))
      return success({ok: true, registered: true, user: {is_active: true, role: 5}});
    const request = JSON.parse(options.body);
    events.push({kind: "match", request});
    const offset = matches.get(request.pass_index);
    return success(offset ? {offset, tracked_axes: axisOnly ? ["x"] : ["x", "y"], correlation: 0.91, threshold_percent: 91, retries: 7}
      : {offset: null, reason: "low_correlation"});
  };
  const profileResolution = 256;
  const isProfileCapture = ({kind, request}) => kind === "raster" && request.resolution === profileResolution;
  const registrationCaptures = () => events.filter(event => event.kind === "raster" && !isProfileCapture(event));
  const profileCaptures = () => events.filter(isProfileCapture);
  let captures = 0;
  class Socket {
    static OPEN = 1;
    static CLOSING = 2;
    readyState = 0;
    constructor() {
      queueMicrotask(() => {
        this.readyState = Socket.OPEN;
        this.onopen?.();
      });
    }
    send(data) {
      const event = JSON.parse(data);
      events.push(event);
      queueMicrotask(() => {
        const {kind, request} = event;
        let pixels;
        if (kind === "raster") {
          assert.ok(request.resolution <= 1024, "mock registration raster is bounded");
          pixels = new Uint16Array(request.resolution ** 2).fill(isProfileCapture(event) ? 120 * 257 : ++captures * 257);
        } else {
          let count = 0;
          for (const _ of millingSpotPositions(request.lattice)) {
            assert.ok(++count <= 512, "mock exposure feedback is bounded per segment");
          }
          pixels = new Uint16Array(count);
        }
        this.onmessage({data: pixels.buffer});
        this.onmessage({data: JSON.stringify({event: "done"})});
      });
    }
    close() { this.readyState = 3; }
  }
  globalThis.WebSocket = Socket;
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    const {getWorkspaceStore} = await vite.ssrLoadModule("/src/store/index.ts");
    const {ProcessingPatternsPanel} = await vite.ssrLoadModule("/src/components/ProcessingPatternsPanel.tsx");
    const {fetchProcessingPatterns, setPatternRoi} = await vite.ssrLoadModule("/src/store/processingSlice.ts");
    const {setExposureMode, setMillingReferenceSelection} = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    const {updateRaster, updateROI} = await vite.ssrLoadModule("/src/store/scanSlice.ts");
    const {fetchDefaultsMetadata} = await vite.ssrLoadModule("/src/store/statusSlice.ts");
    const store = getWorkspaceStore("processing");
    store.dispatch({type: "status/defaults/fulfilled", payload: capabilities});
    const values = {beamCurrent: 150, dwell: 8192, overlap: 50, axis: "x", depth: 0.001, removalRate: 1, loops: 4};
    const parameters = Object.entries(values).map(([name, value]) => ({
      name, label: name, type: typeof value === "string" ? "choice" : "float",
      default: value, min: null, max: null, step: 1, choices: typeof value === "string" ? [value] : [],
    }));
    store.dispatch(fetchProcessingPatterns.fulfilled({lensLookup, patterns: [
      {key: "box", caption: "Box", model: "SolidBoxModel", roi: "rect", icon: "patternSolidBox", parameters},
    ]}, "advanced-milling"));
    store.dispatch(updateROI({x_origin: 0, x_end: 20, y_origin: 0, y_end: 20,
      selection: {x_start: 1, x_end: 3, y_start: 1, y_end: 3}}));
    store.dispatch(updateRaster({resolution: 256, dwell: 8}));
    store.dispatch(setExposureMode("milling"));
    const initialScan = store.getState().scan;
    const panelElement = imageAvailable => React.createElement(Provider, {store}, React.createElement(
      ProcessingPatternsPanel, {disabled: false, imageAvailable}));

    await act(async () => {
      renderer = create(panelElement(false));
    });
    const advancedTab = renderer.root.findByProps({id: "pattern-table-tab-custom"});
    const registrationPanelClass = {className: "milling-registration-panel"};
    assert.equal(renderer.root.findAllByProps(registrationPanelClass).length, 0);
    const defaultTabPanel = renderer.root.findByProps({"aria-labelledby": "pattern-table-tab-default"});
    const defaultProfilePanel = defaultTabPanel.findByProps({className: "pattern-profile-panel"});
    assert.ok(defaultProfilePanel.children[0].findByProps({role: "toolbar"}));
    assert.equal(defaultProfilePanel.children[1].props.className, "pattern-profile-panel__controls");
    await act(async () => renderer.update(panelElement(true)));
    const defaultPattern = defaultProfilePanel.findByProps({role: "toolbar"}).findByType("button");
    await act(async () => defaultPattern.props.onClick());
    const defaultNode = defaultProfilePanel.findByType("select");
    assert.equal(defaultNode.props.disabled, false);
    await act(async () => defaultNode.props.onChange({target: {value: "28nm"}}));
    assert.equal(store.getState().processing.instances.box.technicalNode, "28nm");
    await act(async () => defaultPattern.props.onClick());
    await act(async () => renderer.update(panelElement(false)));
    const defaultCreateProfile = defaultProfilePanel.findByProps({role: "switch"});
    await act(async () => defaultCreateProfile.props.onChange({target: {checked: true}}));
    await act(async () => advancedTab.props.onClick());
    const customCard = renderer.root.findByProps({ className: "card custom-patterns-card" });
    const collapse = customCard.findByProps({ className: "card__collapse-btn" });
    const customBody = customCard.findByProps({ className: "card__body custom-patterns-card__body" });
    await act(async () => collapse.props.onClick());
    assert.equal(collapse.props["aria-expanded"], false);
    assert.equal(customBody.props.hidden, true);
    await act(async () => collapse.props.onClick());
    assert.equal(customBody.props.hidden, false);
    const panel = () => customBody.findByProps(registrationPanelClass);
    const referenceControl = () => panel().findByProps({className: "milling-registration-panel__row milling-reference-control"});
    const selectReference = referenceControl().findByType("button");
    assert.ok(selectReference.children.includes("Select"));
    assert.match(selectReference.findByType("svg").props.className, /\bicon--edit\b/);
    assert.ok(panel().findAllByType("button").at(-1) === selectReference, "reference selection is the final registration control");
    const savedPatterns = renderer.root.findByProps({className: "custom-pattern-tiles-section"});
    const profilePanel = customBody.findByProps({className: "pattern-profile-panel"});
    assert.ok(customBody.children[customBody.children.indexOf(profilePanel.parent) + 1] === savedPatterns);
    const profileControls = profilePanel.findByProps({className: "pattern-profile-panel__controls"});
    const toolbar = profilePanel.findByProps({role: "toolbar"});
    assert.ok(profilePanel.children[0].findByProps({role: "toolbar"}) === toolbar);
    assert.ok(profilePanel.children[1] === profileControls);
    const nodeSelector = profileControls.children[0].findByType("select");
    const createProfile = profileControls.children[1].findByProps({role: "switch"});
    assert.equal(createProfile.props.checked, true, "profile creation stays enabled across tabs");
    await act(async () => createProfile.props.onChange({target: {checked: false}}));
    assert.equal(nodeSelector.props.disabled, true, "Technology node needs a selected pattern");
    const settings = savedPatterns.findByProps({className: "custom-pattern-tiles-settings"});
    assert.ok(settings.findByProps(registrationPanelClass) === panel(), "registration controls are inside the saved-pattern settings");
    assert.ok(settings.findByProps({className: "custom-pattern-range-slider"}));
    assert.equal(settings.parent, savedPatterns);
    const selector = () => panel().findByType("select");
    assert.equal(selector().props.value, 512);
    assert.deepEqual(selector().findAllByType("option").map(option => option.props.value), [512]);
    const start = renderer.root.findAllByType("button").find(button => button.children.includes("Start"));
    assert.equal(selectReference.props.className, start.props.className);
    await act(async () => renderer.update(panelElement(true)));
    assert.equal(start.props.disabled, true, "a loaded image still needs a pattern ROI");
    await act(async () => renderer.update(panelElement(false)));
    await act(async () => store.dispatch(setPatternRoi({key: "box", roi: {x_start: 9, x_end: 11, y_start: 9, y_end: 11}})));
    assert.equal(start.props.disabled, true, "a pattern ROI still needs a loaded image");
    await act(async () => renderer.update(panelElement(true)));
    assert.equal(store.getState().exposure.millingReferenceSelection, null);
    assert.equal(start.props.disabled, false, "the image and ROI are sufficient without a circle");
    const savedPatternsToggle = savedPatterns.findByProps({className: "custom-pattern-tiles-toggle"});
    assert.equal(savedPatternsToggle.props["aria-expanded"], false, "drawing an ROI collapses saved pattern settings");
    assert.equal(nodeSelector.props.disabled, false);
    await act(async () => nodeSelector.props.onChange({target: {value: "7nm"}}));
    assert.equal(store.getState().processing.instances.box.technicalNode, "7nm");
    await act(async () => createProfile.props.onChange({target: {checked: true}}));
    const captureRow = profilePanel.findByProps({className: "pattern-profile-panel__interval"});
    const captureInterval = captureRow.findByType("input");
    assert.equal(captureInterval.props["aria-label"], "Capture every N passes");
    assert.equal(captureInterval.props.value, "1");
    assert.equal(captureRow.findByProps({className: "help-btn"}).props["aria-haspopup"], "dialog");
    await act(async () => captureRow.findByProps({"aria-label": "Increase value"}).props.onClick());
    assert.equal(store.getState().exposure.profileCaptureInterval, 2);
    await act(async () => captureInterval.props.onChange({target: {value: "0"}}));
    await act(async () => captureInterval.props.onBlur());
    assert.equal(captureInterval.props.value, "2");
    await act(async () => captureInterval.props.onChange({target: {value: "1"}}));
    await act(async () => savedPatternsToggle.props.onClick());
    const driftLimit = () => panel().findByProps({
      className: "milling-registration-panel__row milling-registration-panel__buffer",
    }).findByType("input");
    assert.equal(driftLimit().props.value, "2");
    await act(async () => driftLimit().props.onChange({target: {value: ""}}));
    assert.equal(start.props.disabled, true);
    await act(async () => driftLimit().props.onChange({target: {value: "2"}}));
    assert.equal(start.props.disabled, false);
    const run = async () => {
      let unsubscribe;
      const finished = new Promise(resolve => {
        unsubscribe = store.subscribe(() => {
          if (["completed", "error"].includes(store.getState().exposure.phase)) resolve();
        });
      });
      try {
        await act(async () => { start.props.onClick(); await finished; });
      } finally { unsubscribe(); }
    };
    await run();

    const raster = registrationCaptures();
    const registration = events.filter(event => event.kind === "match").map(event => event.request);
    assert.equal(raster.length, 4, store.getState().exposure.error);
    assert.equal(profileCaptures().length, 4, "captures a baseline and the three completed passes");
    assert.equal(raster[0].request.resolution, 512);
    assert.equal(raster[0].request.dwell, 3);
    assert.deepEqual(raster[0].request.roi, {x_start: 0, x_end: 16383, y_start: 0, y_end: 16383});
    assert.ok(raster.every(event => JSON.stringify(event.request) === JSON.stringify(raster[0].request)));
    assert.deepEqual(registration.map(request => request.pass_index), [0, 2, 3, 4]);
    const fullFieldMask = Buffer.from(registration[0].mask, "base64");
    const maskedAt = (x, y) => fullFieldMask[y * 512 + x];
    for (const edge of [180, 332]) {
      assert.equal(maskedAt(edge, 256), 0, "horizontal padding is excluded");
      assert.equal(maskedAt(256, edge), 0, "vertical padding is excluded");
    }
    for (const outside of [179, 333]) {
      assert.equal(maskedAt(outside, 256), 1, "background outside the horizontal padding is retained");
      assert.equal(maskedAt(256, outside), 1, "background outside the vertical padding is retained");
    }
    for (const [index, request] of registration.entries()) {
      assert.equal(request.reference, registration[0].reference);
      assert.equal(request.mask, registration[0].mask);
      assert.equal(request.resolution, 512);
      assert.equal(request.pitch_x, 32);
      assert.equal(request.pitch_y, 32);
      const pixels = Buffer.from(request.current, "base64");
      assert.equal(pixels.readUInt16LE(0), (index + 1) * 257);
      assert.equal(pixels.readUInt16LE(2 * (256 * 512 + 256)), 0);
    }
    assert.equal(registration[0].reference, registration[0].current);
    const passes = [];
    for (let index = 0; index < events.length; index++) {
      const {kind, request} = events[index];
      if (kind === "match") {
        assert.equal(events[index - 1].kind, "raster");
        passes.push([]);
      }
      if (kind === "vector") passes.at(-1).push(request.lattice);
    }
    assert.ok(passes[0].length > 1, "exercise multiple segments in each pass");
    const chunks = passes[0].map(({shape, cell_start, cell_end}) => ({shape, cell_start, cell_end}));
    for (const [index, offset] of [undefined, [32, -64], [-96, 32]].entries()) {
      assert.deepEqual(passes[index].map(({shape, cell_start, cell_end}) => ({shape, cell_start, cell_end})), chunks);
      assert.ok(passes[index].every(chunk => JSON.stringify(chunk.dac_offset) === JSON.stringify(offset)));
    }
    assert.deepEqual(passes[3], [], "failed match must stop before any segment of the next pass");
    assert.equal(store.getState().exposure.phase, "error");
    assert.equal(store.getState().scan, initialScan);

    events.length = 0;
    matches.set(4, [2000, 64]);
    capabilities = {...capabilities, milling_registration_resolutions: [512, 1024]};
    await act(async () => { await store.dispatch(fetchDefaultsMetadata()).unwrap(); });
    assert.deepEqual(selector().findAllByType("option").map(option => option.props.value), [512, 1024]);
    await act(async () => { selector().props.onChange({target: {value: "1024"}}); });
    await act(async () => driftLimit().props.onChange({target: {value: "3.5"}}));
    await run();
    assert.equal(store.getState().exposure.phase, "completed", store.getState().exposure.error);
    const [finishedStep] = store.getState().exposure.progress;
    assert.equal(finishedStep.exposure.completedPasses, 4);
    assert.ok(finishedStep.exposure.completedPassExposureMs > 0);
    assert.equal(finishedStep.exposure.currentPassExposureMs, 0);
    assert.equal(registrationCaptures().length, 4, "no drift registration after the last pass");
    assert.ok(registrationCaptures().every(event => event.request.resolution === 1024));
    assert.equal(profileCaptures().length, 5, "captures a baseline and all four completed passes");
    for (const {request} of events.filter(event => event.kind === "match")) {
      assert.equal(request.resolution, 1024);
      assert.deepEqual([request.pitch_x, request.pitch_y], [16, 16]);
      const mask = Buffer.from(request.mask, "base64");
      assert.equal(mask.length, 1024 ** 2);
      assert.equal(mask[512 * 1024 + 335], 0, "the 3.5 µm limit expands the reference mask");
      assert.equal(mask[512 * 1024 + 260], 1);
      assert.equal(request.radius_x, 182);
      assert.equal(request.radius_y, 182);
      assert.equal(Buffer.from(request.current, "base64").length, 2 * 1024 ** 2);
      assert.equal(Buffer.from(request.current, "base64").readUInt16LE(2 * (512 * 1024 + 512)), 0);
    }
    assert.notEqual(events.find(event => event.kind === "match").request.reference, registration[0].reference,
      "each run captures its own reference");
    const lastVector = events.findLast(event => event.kind === "vector");
    assert.deepEqual(lastVector.request.lattice.dac_offset, [2000, 64]);
    assert.ok(events.at(-1) === profileCaptures().at(-1), "the final raster records the completed exposure");

    events.length = 0;
    await act(async () => { selector().props.onChange({target: {value: "512"}}); });
    await act(async () => driftLimit().props.onChange({target: {value: "0.5"}}));
    await act(async () => store.dispatch(setMillingReferenceSelection({x: 0.2, y: 0.2, radius: 0.08})));
    assert.ok(referenceControl().findByType("button").children.includes("Clear"));
    // Keep the mocked corrections within the smaller buffer.
    matches.set(4, [32, 64]);
    await run();
    assert.equal(store.getState().exposure.phase, "completed", store.getState().exposure.error);
    const croppedRasters = registrationCaptures();
    assert.equal(croppedRasters.length, 4);
    assert.equal(profileCaptures().length, 5, "a cropped drift reference keeps the same Profile capture cadence");
    assert.ok(croppedRasters.every(({request}) => request.resolution < 128 && request.roi.x_start > 0));
    const timing = store.getState().exposure.millingProgress.timing;
    assert.ok(timing.cycleMs > timing.exposureMs && timing.captureMs > 0 && timing.matchMs > 0);

    events.length = 0;
    axisOnly = true;
    await run();
    assert.equal(store.getState().exposure.phase, "completed", store.getState().exposure.error);
    const axisMatches = events.filter(event => event.kind === "match");
    assert.deepEqual(axisMatches[0].request.allowed_axes, undefined, "reference qualification chooses the supported axes");
    assert.ok(axisMatches.slice(1).every(({request}) => JSON.stringify(request.allowed_axes) === '["x"]'));
    const axisCorrection = store.getState().exposure.millingProgress.match;
    assert.deepEqual(axisCorrection.trackedAxes, ["x"]);
    assert.equal(axisCorrection.correction.dac[1], 0, "an unvalidated Y offset is discarded");
    const axisVectors = events.filter(event => event.kind === "vector" && event.request.lattice.dac_offset);
    assert.ok(axisVectors.length > 0);
    assert.ok(axisVectors.every(event => event.request.lattice.dac_offset[1] === 0));

    events.length = 0;
    await act(async () => { selector().props.onChange({target: {value: "1024"}}); });
    capabilities = {...capabilities, milling_registration_resolutions: [512]};
    await run();
    assert.equal(store.getState().exposure.phase, "error");
    assert.deepEqual(events, [], "a changed service must reject the stale choice before any raster or exposure");
    await act(async () => { await store.dispatch(fetchDefaultsMetadata()).unwrap(); });
    assert.equal(selector().props.value, 512);
    assert.deepEqual(selector().findAllByType("option").map(option => option.props.value), [512]);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
});

test("profile capture reserves drift on both sides for all 38 samples", () => {
  const field = {x_origin: 0, x_end: 20, y_origin: 0, y_end: 20};
  const requested = {x_start: 0, x_end: 16383, y_start: 4915, y_end: 11468};
  const pattern = {...requested, x_start: 1638, x_end: 14745};
  const roi = profileCaptureRoi(requested, pattern, field, 2);
  assert.deepEqual(roi, pattern);
  assert.deepEqual(profileCaptureRoi(requested, pattern, field, 0), requested);
  assert.equal(profileCaptureRoi(requested, requested, field, 2), null);
  for (let pass = 0; pass < 38; pass++) {
    const dx = pass < 2 ? 0 : [1, -1, 1638, -1638][pass % 4];
    assert.deepEqual(millingOffset([dx, 0], field, 2), [dx, 0]);
    assert.ok(roi.x_start + dx >= 0 && roi.x_end + dx <= 16383);
  }
});

test("profile capture accounts for calibrated cross-axis drift", () => {
  const field = {scanGeometry: {enabled: true, inverse: {a: [800, -400, 0, 800], b: [0, 0]}}};
  const full = {x_start: 0, x_end: 16383, y_start: 0, y_end: 16383};
  const pattern = {x_start: 3000, x_end: 12000, y_start: 2000, y_end: 10000};
  assert.deepEqual(profileCaptureRoi(full, pattern, field, 2),
    {x_start: 2400, x_end: 13983, y_start: 1600, y_end: 14783});
  assert.deepEqual(profileCaptureRoi(pattern, pattern, field, 2), pattern);
});
