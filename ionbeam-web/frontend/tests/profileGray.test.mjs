import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { Provider } from "react-redux";
import { act, create } from "react-test-renderer";
import { createServer } from "vite";

test("Advanced Milling marks contrast jumps and shows depth for completed live passes", async () => {
  const previous = Object.fromEntries(["window", "document", "fetch", "createImageBitmap", "WebSocket"]
    .map(key => [key, globalThis[key]]));
  const requests = [];
  const rawCaptureWindows = [];
  const materials = [
    {name: "Si", caption: "Silicon", brightness: 1, removalRateUM3PerNC: 0.27, grayValueRange: [70, 100]},
    {name: "Al", caption: "Aluminium", brightness: 1.47, removalRateUM3PerNC: 1, grayValueRange: [110, 140]},
    {name: "SiO2", caption: "Silicon dioxide", brightness: 1, grayValueRange: null},
  ];
  const parameters = {beamCurrent: 150, dwell: 1, overlap: 50, depth: 1e-8, loops: 2};
  const box = {key: "solidBox", caption: "Solid Box", model: "SolidBoxModel", roi: "rect", icon: "patternSolidBox",
    parameters: Object.entries(parameters).map(([name, value]) =>
      ({name, label: name, type: "float", default: value}))};
  let production = false;
  let store, spotPositions, renderer;
  globalThis.window = {
    location: {hostname: "example.test", protocol: "http:", host: "example.test"},
    localStorage: {getItem: () => null, setItem() {}},
    setInterval, clearInterval, setTimeout, clearTimeout,
    addEventListener() {}, removeEventListener() {},
  };
  const defaults = () => ({
    is_production: production, exposure_session_stream: true, exposure_cell_ranges: false,
    milling_drift_registration: true, milling_registration_resolutions: [16], raster: {}, vector: {},
  });
  globalThis.fetch = async (input, options) => {
    const {pathname} = new URL(String(input), "http://example.test");
    if (pathname.endsWith("/current-account"))
      return Response.json({ok: true, registered: true, user: {is_active: true, role: 5}});
    if (pathname === "/api/defaults") return Response.json(defaults());
    if (pathname.endsWith("/milling-registration")) {
      const {pass_index} = JSON.parse(options.body);
      return Response.json({offset: pass_index === 2 ? [120, -80] : [0, 0]});
    }
    if (pathname.endsWith("/profile-images")) return Response.json({
      images: ["2.png", "10.png", "11.png", "12.png"], depthsNM: {"10.png": 87.5}, technologyNodeNM: 48,
    });
    if (pathname.includes("/profile-images/")) {
      requests.push(decodeURIComponent(pathname.split("/").at(-1)));
      return new Response(new Uint8Array([1]), {headers: {"Content-Type": "image/png"}});
    }
    return Response.json({patterns: pathname === "/api/processing/patterns" ? [box] : [], materials});
  };
  const wave = index => 100 + 60 * Math.cos(2 * Math.PI * index / 8);
  globalThis.createImageBitmap = async () => ({width: 64, height: 32, close() {}});
  const imageDocument = {createElement: () => ({
    getContext: () => ({
      drawImage() {},
      getImageData: () => ({
        data: Uint8ClampedArray.from({length: 64 * 32 * 4}, (_, index) => {
          const column = Math.floor(index / 4) % 64;
          const interior = column >= 9 && column < 55;
          const gray = (interior ? 115 : wave(column)) + 5 * requests.length;
          return index % 4 === 3 ? 255 : gray - (requests.length > 2 && interior ? 30 : 0);
        }),
      }),
    }),
  })};
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 0;
    constructor() { queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
    close() { this.readyState = 2; }
    send(message) {
      const {kind, request} = JSON.parse(message);
      requests.push(kind === "vector" ? kind : `raster:${request.resolution}`);
      if (kind === "raster" && request.resolution === 64) rawCaptureWindows.push(request.roi);
      const count = kind === "vector" ? [...spotPositions(request.lattice)].length : request.resolution ** 2;
      queueMicrotask(() => {
        const data = new DataView(new ArrayBuffer(count * 2));
        for (let index = 0; index < count; index++)
          data.setUint16(index * 2, kind === "vector" ? 100 : Math.round(120 * 65532 / 255));
        this.onmessage?.({data: data.buffer});
        this.onmessage?.({data: JSON.stringify({event: "done"})});
      });
    }
  };
  const vite = await createServer({configFile: false, server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  try {
    ({store} = await vite.ssrLoadModule("/src/store/index.ts"));
    ({millingSpotPositions: spotPositions} = await vite.ssrLoadModule("/src/lib/millingLiveView.ts"));
    const {nearestGrayMaterials} = await vite.ssrLoadModule("/src/lib/materialGrayLookup.ts");
    const {ProfileComparison, profileRegionalTransition, profileTransitionEvidence} = await vite.ssrLoadModule("/src/lib/profileGray.ts");
    const profileTransition = (samples, index) => profileTransitionEvidence(samples, index)?.kind ?? null;
    assert.deepEqual(nearestGrayMaterials(105, materials).materials.map(material => material.name), ["Si", "Al"]);
    assert.equal(nearestGrayMaterials(90, [{name: "SiO2", grayValueRange: null}]), null);
    const trial = lastGray => {
      const comparison = new ProfileComparison();
      return [0, 2, 0, 2, 2, 2].map((noise, pass) => {
        const gray = pass < 4 ? 100 : pass === 4 ? 107 : lastGray;
        const pixels = Float64Array.from({length: 40 * 8}, (_, index) => {
          const x = index % 40;
          return x >= 10 && x < 30 ? gray : 100 + (x % 2 ? noise : -noise);
        });
        return {pass, ...comparison.measure(pixels, 40, 8, {left: 0.25, right: 0.75})};
      });
    };
    const sustained = trial(107);
    assert.equal(sustained[4].contrastJump, 7);
    assert.ok(sustained[4].referenceThreshold > 7, "a quiet pair keeps the recent noise floor");
    assert.equal(profileTransition(sustained.slice(0, 5), 4), null);
    assert.equal(profileTransition(sustained, 4), "persistent");
    assert.equal(profileTransition(trial(100), 4), null, "an isolated small spike does not get a marker");
    const regionalTrial = (persist, singleTile = false) => {
      const comparison = new ProfileComparison();
      return [0, 1, 2, 3].map(pass => {
        const pixels = Float64Array.from({length: 40 * 32}, (_, index) => {
          const x = index % 40;
          const changed = x >= 10 && x < 15 && (!singleTile || Math.floor(index / 40) < 16);
          return 100 + 3 * pass + (changed && (pass === 2 || (pass === 3 && persist)) ? 8 : 0);
        });
        return {pass, ...comparison.measure(pixels, 40, 32, {left: 0.25, right: 0.75})};
      });
    };
    const localized = regionalTrial(true);
    assert.equal(localized[2].contrastJump, 0, "the whole-area median misses the localized shift");
    assert.equal(profileTransition(localized.slice(0, 3), 2), null);
    assert.equal(profileTransition(localized, 2), "regional");
    assert.deepEqual(profileRegionalTransition(localized, 2), {tiles: 2, step: 8, score: 8});
    assert.equal(profileTransition(regionalTrial(false), 2), null);
    assert.equal(profileTransition(regionalTrial(true, true), 2), null);
    const {fetchProcessingPatterns, createPatternRoi} = await vite.ssrLoadModule("/src/store/processingSlice.ts");
    const {profileSampleRecorded, setMillingDriftLimitUm} = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    const {updateROI, updateRaster} = await vite.ssrLoadModule("/src/store/scanSlice.ts");
    const {ProcessingPatternsPanel, ProcessingPatternCards} = await vite.ssrLoadModule("/src/components/ProcessingPatternsPanel.tsx");
    globalThis.document = imageDocument;
    const samples = () => store.getState().exposure.profileSamples;
    const phase = () => store.getState().exposure.phase;
    const loadDefaults = () => store.dispatch({type: "status/defaults/fulfilled", payload: defaults()});
    const startButton = () => renderer.root.findAllByType("button")
      .find(button => Array.isArray(button.props.children) && button.props.children.includes("Start"));
    const grayscaleCard = () => renderer.root.findByProps({"data-pattern": "profile"});
    const grayscaleToggle = () => grayscaleCard().findByProps({className: "card__collapse-btn"});
    const grayscaleBody = () => grayscaleCard().findByProps({className: "pattern-card__body"});
    const run = async () => {
      assert.equal(startButton().props.disabled, false);
      act(() => startButton().props.onClick());
      assert.equal(grayscaleToggle().props["aria-expanded"], true);
      assert.equal(grayscaleBody().props.hidden, false);
      await act(async () => {
        for (let i = 0; i < 400 && ["preparing", "running"].includes(phase()); i++)
          await new Promise(resolve => setTimeout(resolve, 10));
      });
      assert.equal(phase(), "completed", store.getState().exposure.error);
    };

    const renderPanel = imageAvailable => React.createElement(Provider, {store},
      React.createElement(React.Fragment, null,
        React.createElement(ProcessingPatternsPanel, {disabled: false, imageAvailable}),
        React.createElement(ProcessingPatternCards, {disabled: false})));
    loadDefaults();
    await act(async () => {
      renderer = create(renderPanel(false));
    });
    await act(async () => renderer.root.findByProps({id: "pattern-table-tab-custom"}).props.onClick());
    assert.equal(grayscaleToggle().props["aria-expanded"], false);
    assert.equal(grayscaleBody().props.hidden, true);
    assert.ok(grayscaleBody().findByProps({className: "profile-analysis"}));
    await run();
    assert.deepEqual(requests, ["2.png", "10.png", "11.png", "12.png"]);
    assert.equal(samples()[0].contrastJump, null);
    assert.equal(Math.round(samples()[0].grayLevel), 120);
    assert.equal(samples()[2].image, "11.png");
    assert.ok(Math.abs(samples()[2].contrastJump + 30) < 1, "the reference cancels whole-frame brightness drift");
    assert.ok(Math.abs(samples()[3].contrastJump) < 1, "the fourth frame only changed common-mode brightness");
    const comparison = () => grayscaleBody().findByProps({className: "profile-gray"});
    const axisTicks = () => comparison().findByProps({className: "profile-gray__ticks profile-gray__frame-ticks"})
      .findAllByType("text").map(tick => tick.props.children);
    assert.deepEqual(axisTicks(), ["1", "2", "3", "4"]);
    assert.equal(comparison().findAllByProps({className: "profile-gray__limit"}).length, 2);
    assert.match(comparison().findByType("title").props.children, /11\.png · Layer boundary candidate · Confirmed/);
    assert.equal(comparison().findByProps({className: "profile-gray__help"}).findAllByType("li").length, 3);
    assert.ok(comparison().findAllByType("th").some(node => node.props.children === "Depth (nm)"));
    const tableRows = () => comparison().findByType("tbody").findAllByType("tr");
    const sampleRows = () => tableRows().filter(row => row.props.className !== "profile-gray__transition-row");
    const transitionRows = () => tableRows().filter(row => row.props.className === "profile-gray__transition-row");
    const depthCells = () => sampleRows().map(row => row.findAllByType("td").at(-1).props.children);
    assert.ok(comparison().findAllByType("th").some(node => node.props.children === "ID"));
    assert.deepEqual(comparison().findByProps({className: "profile-gray__marker-values"}).props.children,
      ["125", " → ", "100"]);
    assert.deepEqual(sampleRows().map(row => row.findByType("th").props.children), ["1", "2", "3", "4"]);
    assert.deepEqual(tableRows().slice(3, 5), transitionRows(), "both transition details follow their frame");
    assert.deepEqual(transitionRows().map(row => row.findByType("th").props.children), ["Before", "After"]);
    const transitionJumps = () => transitionRows().map(row => row.findAllByType("td")[1].props.children);
    assert.deepEqual(transitionJumps(), ["0", "-30"]);
    const depthInputs = () => comparison().findByProps({className: "profile-gray__replay-depth"}).findAllByType("input");
    assert.equal(depthInputs()[0].props.value, "3");
    assert.ok(depthInputs().every(input => input.props.className.includes("number-stepper__input")));
    assert.deepEqual(depthCells(), ["3", "87.5", "—", "—"]);
    assert.ok(comparison().findAllByType("span").some(span => span.props.children === "Four-frame step -30"));

    const {LensLookup: lensLookup} = JSON.parse(readFileSync(new URL(
      "../../../GlasgowDataIO/Json/processingPatterns.json", import.meta.url)));
    const recipeButtons = () => comparison().findAllByProps({className: "btn profile-gray__recipe-depth"});
    await act(async () => {
      store.dispatch(fetchProcessingPatterns.fulfilled({patterns: [box], materials, lensLookup},
        store.getState().processing.recipeRequestId ?? "replay-depth"));
    });
    assert.equal(recipeButtons().length, 0, "the starting depth enables the recipe estimate automatically");
    assert.deepEqual(depthInputs().map(input => input.props.value), ["3", "0.132"]);
    assert.deepEqual(depthCells().slice(0, 2), ["3", "87.5"], "recorded depth takes precedence over the recipe");
    assert.equal(depthCells()[2], "3.264");
    assert.deepEqual(transitionRows().map(row => row.findAllByType("td").at(-1).props.children), ["87.5", "3.264"]);
    assert.ok(Number(depthCells()[3]) > Number(depthCells()[2]));
    await act(async () => {
      const [first, step] = depthInputs();
      first.props.onChange({target: {value: "100"}});
      step.props.onChange({target: {value: "-10"}});
    });
    assert.deepEqual(depthCells(), ["100", "87.5", "80", "70"]);
    assert.ok(comparison().findAllByType("span").some(span => span.props.children === "Depth interval 80–87.5 nm"));
    await act(async () => {
      const previous = samples().at(-1);
      for (const [index, image] of ["13.png", "14.png", "15.png", "16.png", "17.png", "18.png", "19.png"].entries())
        store.dispatch(profileSampleRecorded({...previous, image, replayIndex: 4 + index, contrastJump: 0}));
    });
    const rows = sampleRows();
    assert.equal(rows.length, 11);
    assert.equal(rows[4].findByType("th").props.children, "5", "the fifth replay frame stays in the table");

    requests.length = 0;
    production = true;
    await act(async () => {
      loadDefaults();
      store.dispatch(fetchProcessingPatterns.fulfilled({
        patterns: [box, {...box, key: "box"}],
        materials, lensLookup,
      }, store.getState().processing.recipeRequestId ?? "spectrum-test"));
      store.dispatch(updateROI({x_origin: 0, x_end: 1, y_origin: 0, y_end: 1}));
      store.dispatch(updateRaster({resolution: 64}));
      store.dispatch(setMillingDriftLimitUm(0.02));
      store.dispatch(createPatternRoi({key: "box", roi: {x_start: 0.3, x_end: 0.6, y_start: 0.3, y_end: 0.6}}));
      renderer.update(renderPanel(true));
    });
    act(() => grayscaleToggle().props.onClick());
    assert.equal(grayscaleBody().props.hidden, true);
    await run();
    assert.equal(store.getState().processing.activeKey, "box", "opening Profile does not change the milling target");
    assert.deepEqual(requests, ["raster:16", "raster:64", "vector", "raster:64", "raster:16", "vector", "raster:64"]);
    assert.deepEqual(samples().map(sample => sample.pass), [0, 1, 2]);
    assert.deepEqual(axisTicks(), ["0", "1", "2"]);
    const [nominalRoi, firstPassRoi, secondPassRoi] = rawCaptureWindows;
    assert.deepEqual(firstPassRoi, nominalRoi);
    assert.deepEqual(secondPassRoi, {
      x_start: nominalRoi.x_start + 120, x_end: nominalRoi.x_end + 120,
      y_start: nominalRoi.y_start - 80, y_end: nominalRoi.y_end - 80,
    });
    assert.ok(rawCaptureWindows[0].x_start < 0.3 * 16383 && rawCaptureWindows[0].x_end > 0.6 * 16383);
    assert.equal(samples()[2].grayLevel, 120);
    assert.equal(samples()[2].contrastJump, 0);
    assert.equal(store.getState().processing.instances.box.material, "Si");
    const {plan} = store.getState().exposure.progress[0].exposure;
    const depthPerPassNM = plan.dosePerPass * 0.27 * 1000;
    assert.deepEqual(samples().map(sample => sample.estimatedDepthNM), [0, depthPerPassNM, 2 * depthPerPassNM]);
    assert.deepEqual(depthCells(), ["No layer boundary candidates yet."]);
    assert.equal(comparison().findAllByProps({className: "profile-gray__replay-depth"}).length, 0);

    const recordLivePass = (pass, contrastJump, referenceRelativeGray) => {
      store.dispatch(profileSampleRecorded({
        ...samples().at(-1), pass, estimatedDepthNM: pass * depthPerPassNM,
        grayLevel: 120 + referenceRelativeGray, contrastJump, referenceRelativeGray, referenceThreshold: 9,
      }));
    };
    const candidatePasses = () => sampleRows().flatMap(row => row.findAllByType("th").map(cell => cell.props.children));
    await act(async () => recordLivePass(3, 12, 12));
    assert.deepEqual(candidatePasses(), ["3"], "a strong jump appears immediately");
    assert.deepEqual(store.getState().exposure.profileCandidates[0].transition,
      {kind: "jump", score: 12 / 9, confirmed: false});
    await act(async () => {
      recordLivePass(4, 0, 12);
      recordLivePass(5, 7, 19);
    });
    assert.equal(store.getState().exposure.profileCandidates[0].transition.confirmed, true);
    assert.deepEqual(candidatePasses(), ["3"], "a smaller jump waits for confirmation");
    await act(async () => {
      recordLivePass(6, 0, 19);
      for (let pass = 7; pass <= 130; pass++) recordLivePass(pass, 0, 19);
    });
    assert.equal(samples().length, 120);
    assert.ok(samples()[0].pass > 5, "early passes have left the plot window");
    assert.deepEqual(candidatePasses(), ["3", "5"]);
    assert.ok(depthCells().every(value => value !== "—"));
    assert.deepEqual(transitionRows().map(row => row.findAllByType("td")[0].props.children),
      ["120", "132", "132", "139"]);
    assert.deepEqual(transitionJumps(), ["0", "12", "0", "7"]);
    const [firstCandidate] = store.getState().exposure.profileCandidates;
    assert.equal(firstCandidate.previousDepthNM, 2 * depthPerPassNM);

    const gapComparison = new ProfileComparison();
    gapComparison.measure(new Uint16Array(64 * 64).fill(100), 64, 64);
    assert.equal(gapComparison.alignmentGap().alignmentUnavailable, true);
    assert.equal(gapComparison.measure(new Uint16Array(64 * 64).fill(200), 64, 64).contrastJump, null);
    const thin = [0, 0, 12, 0, 0].map((gray, pass, sequence) => ({
      pass, regions: [], referenceRelativeGray: gray, referenceThreshold: 9,
      contrastJump: pass ? gray - sequence[pass - 1] : null,
    }));
    for (const index of [2, 3]) {
      assert.equal(profileTransitionEvidence(thin, index)?.kind, "jump");
      assert.equal(profileTransitionEvidence(thin, index)?.confirmed, false);
    }
  } finally {
    await act(async () => renderer?.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
});
