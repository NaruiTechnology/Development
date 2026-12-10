import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { Provider } from "react-redux";
import { act, create } from "react-test-renderer";
import { createServer } from "vite";

test("Profile replays in simulation while other patterns expose and analyze LiveView", async () => {
  const previous = Object.fromEntries(["window", "document", "fetch", "Image", "createImageBitmap", "WebSocket"]
    .map(key => [key, globalThis[key]]));
  const requests = [];
  const rawCaptureWindows = [];
  const replayRequests = [];
  const database = new Map();
  let deferDrawing = false;
  let nextDrawing = 0;
  const drawings = new Map();
  const draw = id => {
    const callback = drawings.get(id);
    drawings.delete(id);
    callback?.();
  };
  let failNextProfileRead = false;
  let nextProfileRead;
  const holdProfileRead = () => {
    let release;
    nextProfileRead = new Promise(resolve => { release = resolve; });
    return release;
  };
  const materials = [
    {name: "Si", caption: "Silicon", brightness: 1, removalRateUM3PerNC: 0.27, grayValueRange: [70, 100]},
    {name: "Al", caption: "Aluminium", brightness: 1.47, removalRateUM3PerNC: 1, grayValueRange: [110, 140]},
    {name: "SiO2", caption: "Silicon dioxide", brightness: 1, grayValueRange: null},
  ];
  const parameters = {beamCurrent: 150, dwell: 1, overlap: 50, depth: 1e-8, dose: 1e-8, loops: 2};
  const box = {key: "solidBox", caption: "Solid Box", model: "SolidBoxModel", roi: "rect", icon: "patternSolidBox",
    parameters: Object.entries(parameters).map(([name, value]) =>
      ({name, label: name, type: "float", default: value, ...(name === "dwell" ? {unit: "us", min: 0.125, max: 8192, step: 0.125} : {})}))};
  let production = false;
  let store, spotPositions, renderer;
  const browserEvents = new EventTarget();
  const storage = new Map([
    ["ionbeam:selectedEquipmentId", "7"],
    ["ionbeam:selectedEquipmentRegion", JSON.stringify({id: 7, region: "Beijing(北京)"})],
  ]);
  globalThis.window = {
    location: {hostname: "example.test", protocol: "http:", host: "example.test"},
    localStorage: {getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value)},
    setInterval, clearInterval, setTimeout, clearTimeout,
    requestIdleCallback(callback) {
      const id = ++nextDrawing;
      drawings.set(id, callback);
      if (!deferDrawing) queueMicrotask(() => draw(id));
      return id;
    },
    cancelIdleCallback: id => drawings.delete(id),
    addEventListener: browserEvents.addEventListener.bind(browserEvents),
    removeEventListener: browserEvents.removeEventListener.bind(browserEvents),
    dispatchEvent: browserEvents.dispatchEvent.bind(browserEvents),
  };
  const defaults = () => ({
    is_production: production, exposure_session_stream: true, exposure_cell_ranges: false,
    milling_drift_registration: true, milling_registration_resolutions: [16], raster: {}, vector: {},
  });
  globalThis.fetch = async (input, options) => {
    const {pathname, search, searchParams} = new URL(String(input), "http://example.test");
    if (pathname === "/api/processing/profile-history") {
      if (searchParams.get("available") === "1") {
        searchParams.delete("available");
        return Response.json({available: (database.get(`?${searchParams}`)?.samples.length ?? 0) > 0});
      }
      if (options.method === "PUT") {
        database.set(search, JSON.parse(options.body));
        return new Response(null, {status: 204});
      }
      const read = nextProfileRead;
      nextProfileRead = undefined;
      if (read) await read;
      if (failNextProfileRead) {
        failNextProfileRead = false;
        return Response.json({error: "Database temporarily unavailable"}, {status: 503});
      }
      return Response.json({document: database.get(search) ?? null});
    }
    if (pathname.endsWith("/current-account"))
      return Response.json({ok: true, registered: true, user: {is_active: true, role: 5}});
    if (pathname === "/api/defaults") return Response.json(defaults());
    if (pathname.endsWith("/milling-registration")) {
      const {pass_index} = JSON.parse(options.body);
      return Response.json({offset: pass_index === 2 ? [120, -80] : [0, 0]});
    }
    if (pathname === "/api/processing/profile-images") {
      replayRequests.push(pathname);
      return Response.json({images: ["1.png", "2.png"], depthsNM: {"2.png": 4}});
    }
    if (pathname.startsWith("/api/processing/profile-images/")) {
      replayRequests.push(pathname);
      return new Response(new Uint8Array([pathname.endsWith("/2.png") ? 2 : 1]), {headers: {"Content-Type": "image/png"}});
    }
    if (pathname === "/api/scan/assets/prepare") {
      return Response.json({asset_id: JSON.parse(options.body).asset_id, cached: true});
    }
    return Response.json({patterns: pathname === "/api/processing/patterns" ? [box] : [], materials});
  };
  globalThis.Image = class {
    naturalWidth = 64;
    naturalHeight = 64;
    set src(value) { queueMicrotask(() => this.onload()); }
  };
  globalThis.createImageBitmap = async blob => ({
    width: 64, height: 64, replayFrame: new Uint8Array(await blob.arrayBuffer())[0], close() {},
  });
  const imageDocument = {createElement: () => ({
    getContext: () => {
      let replayFrame;
      return {
        drawImage(image) { replayFrame = image.replayFrame; },
        getImageData(_x, _y, width, height) {
          const data = new Uint8ClampedArray(width * height * 4).fill(190);
          if (replayFrame) {
            for (let pixel = 0; pixel < width * height; pixel++) {
              const column = pixel % width;
              const gray = replayFrame === 2 && column >= 9 && column < 55 ? 150 : 100;
              data.set([gray, gray, gray, 255], pixel * 4);
            }
          }
          return {data};
        },
      };
    },
  })};
  globalThis.WebSocket = class {
    static OPEN = 1;
    readyState = 0;
    constructor() { queueMicrotask(() => { this.readyState = 1; this.onopen?.(); }); }
    close() { this.readyState = 2; }
    send(message) {
      const {kind, request} = JSON.parse(message);
      requests.push(kind === "vector" ? kind : `raster:${request.resolution}`);
      const profileFrame = kind === "raster" && request.resolution === 64;
      if (profileFrame) {
        rawCaptureWindows.push(request.roi);
        assert.equal(request.output_mode, "SixteenBit");
        assert.equal(Boolean(request.simulation_bitmap_id), !production);
      }
      const changedFrame = profileFrame && !production && rawCaptureWindows.length === 3;
      const count = kind === "vector" ? [...spotPositions(request.lattice)].length : request.resolution ** 2;
      queueMicrotask(() => {
        const data = new DataView(new ArrayBuffer(count * 2));
        for (let index = 0; index < count; index++) {
          const column = index % 64;
          const gray = changedFrame && column >= 11 && column < 53 ? 90 : 120;
          data.setUint16(index * 2, kind === "vector" ? 100 : Math.round(gray * 65532 / 255));
        }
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
    const {closestProfileMaterial, ProfileComparison, profileRegionalTransition, profileTransitionEvidence} = await vite.ssrLoadModule("/src/lib/profileGray.ts");
    const profileTransition = (samples, index) => profileTransitionEvidence(samples, index)?.kind ?? null;
    assert.deepEqual(nearestGrayMaterials(105, materials).materials.map(material => material.name), ["Si", "Al"]);
    assert.equal(nearestGrayMaterials(90, [{name: "SiO2", grayValueRange: null}]), null);
    assert.equal(closestProfileMaterial({grayLevel: 80}, materials, 1.47), "Si");
    assert.equal(closestProfileMaterial({grayLevel: 80,
      structure: {floor: 80, peak: 120, brightFraction: 0.2}}, materials, 1.47), "Al");
    assert.equal(closestProfileMaterial({grayLevel: 80,
      structure: {floor: 80, peak: 120, brightFraction: 0.05}}, materials, 1.47), "Si");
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
    const {fetchProcessingPatterns, createPatternRoi, selectPattern, setPatternTechnicalNode, setStairRecipeNode} =
      await vite.ssrLoadModule("/src/store/processingSlice.ts");
    const {buildProfileSeries, profileRunStarted, profileSampleRecorded, setMillingDriftLimitUm, setProfileCreation, setProfileCaptureInterval} =
      await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    const {profileSeriesKey, profileTechnologyNode} = await vite.ssrLoadModule("/src/lib/profileScope.ts");
    const {setSelectedEquipmentId} = await vite.ssrLoadModule("/src/lib/adminActivity.ts");
    const {updateROI, updateRaster} = await vite.ssrLoadModule("/src/store/scanSlice.ts");
    const {ProcessingPatternsPanel, ProcessingPatternCards} = await vite.ssrLoadModule("/src/components/ProcessingPatternsPanel.tsx");
    globalThis.document = imageDocument;
    let patternKey = "profile";
    const node = () => profileTechnologyNode(store.getState().processing.instances[patternKey]);
    const key = () => profileSeriesKey(patternKey, node());
    const series = () => store.getState().exposure.profileSeries[key()];
    const samples = () => series().samples;
    const phase = () => store.getState().exposure.phase;
    const loadDefaults = () => store.dispatch({type: "status/defaults/fulfilled", payload: defaults()});
    const startButton = () => renderer.root.findAllByType("button")
      .find(button => Array.isArray(button.props.children) && button.props.children.includes("Start"));
    const grayscaleCard = () => renderer.root.findByProps({"data-pattern": patternKey});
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
    store.dispatch(setProfileCaptureInterval(1));
    await act(async () => {
      renderer = create(renderPanel(false));
    });
    await act(async () => renderer.root.findByProps({id: "pattern-table-tab-custom"}).props.onClick());
    assert.equal(grayscaleToggle().props["aria-expanded"], false);
    assert.equal(grayscaleBody().props.hidden, true);
    assert.equal(startButton().props.disabled, true, "Start requires a selected target");
    await act(async () => grayscaleToggle().props.onClick());
    assert.equal(store.getState().exposure.profileCreation, false);
    assert.doesNotMatch(startButton().props.title ?? "", /Replay Profile PNGs/, "no PNG replay (plot redraw) with Create profile off");
    await act(async () => store.dispatch(setProfileCreation(true)));
    assert.match(startButton().props.title, /Replay Profile PNGs/);
    await run();
    assert.deepEqual(requests, [], "Profile replay starts without raster or exposure requests");
    assert.deepEqual(replayRequests, [
      "/api/processing/profile-images", "/api/processing/profile-images/1.png", "/api/processing/profile-images/2.png",
    ]);
    assert.deepEqual(samples().map(sample => sample.image), ["1.png", "2.png"]);
    assert.equal(samples()[1].recordedDepthNM, 4);
    assert.deepEqual(grayscaleBody().findByProps({className: "profile-gray__marker-values"}).props.children,
      ["100", " → ", "150"]);
    const replayTable = grayscaleBody().findByProps({className: "profile-gray__table"});
    assert.equal(replayTable.findByType("caption").props.children, "Layer transition list");
    assert.equal(replayTable.findByProps({scope: "rowgroup"}).props.children, "2");
    assert.deepEqual(replayTable.findAllByProps({className: "select profile-gray__material"})
      .map(select => select.props.value), ["Si", "Al", "Al"]);
    assert.ok(grayscaleBody().findByProps({className: "profile-gray__replay-depth"}));
    const parametersCard = () => grayscaleBody().findByProps({className: "pattern-parameters-card"});
    const profileNode = () => renderer.root.findByProps({className: "field pattern-technical-node"}).findByType("select");
    assert.equal(parametersCard().findByProps({id: "pattern-parameters-profile"}).props.hidden, true);
    await act(async () => parametersCard().findByProps({className: "pattern-parameters-card__toggle"}).props.onClick());
    assert.equal(parametersCard().findByProps({id: "pattern-parameters-profile"}).props.hidden, false);
    const dwell = () => parametersCard().findByProps({"aria-label": "Dwell (ms)"});
    assert.equal(Number(dwell().props.value), 0.1);
    await act(async () => dwell().props.onChange({target: {value: "0.50"}}));
    assert.equal(store.getState().processing.instances.profile.parameters.dwell, 500);
    await act(async () => dwell().props.onChange({target: {value: "0.001"}}));
    assert.equal(store.getState().processing.instances.profile.parameters.dwell, 1);
    await act(async () => renderer.root.findByProps({role: "toolbar"})
      .findByProps({"aria-label": "Profile"}).props.onClick());
    assert.equal(profileNode().props.value, "45nm");
    assert.equal(profileNode().props.disabled, false, "replay can select a node before an ROI is drawn");
    assert.deepEqual(profileNode().findAllByType("option").map(option => option.props.value),
      ["45nm", "28nm", "14nm", "7nm", "5nm", "2nm", "1nm"]);
    await act(async () => profileNode().props.onChange({target: {value: "7nm"}}));
    await run();
    assert.equal(profileNode().props.value, "7nm");
    const replayDepthFields = grayscaleBody().findByProps({className: "profile-gray__depth-fields"});
    assert.equal(replayDepthFields.findAllByType("select").length, 0, "the replay panel only shows the mapped thickness");
    assert.equal(renderer.root.findAllByProps({className: "field pattern-technical-node"}).length, 1);
    const firstFrame = replayDepthFields.findByType("output");
    const {firstOxideLayerDefaultNM} = await vite.ssrLoadModule("/src/lib/technicalNodeDefaults.ts");
    assert.equal(firstFrame.props["aria-label"], "First replay frame (nm)");
    assert.equal(Number(firstFrame.props.children), firstOxideLayerDefaultNM("7nm"));
    assert.equal(replayDepthFields.findAllByType("input").length, 1, "only the per-frame depth step is editable");
    assert.equal(samples()[1].recordedDepthNM, 4, "the selected default leaves recorded depths intact");
    const replaySave = grayscaleBody().findAllByType("button")
      .find(button => [button.props.children].flat().includes("Save"));
    await act(async () => replaySave.props.onClick());
    const replayQuery = `?${new URLSearchParams({equipmentId: "7", region: "Beijing(北京)", technologyNode: "7nm"})}`;
    assert.equal(Number(database.get(replayQuery).replayDepth.first), firstOxideLayerDefaultNM("7nm"));
    assert.equal(database.get(replayQuery).samples[1].recordedDepthNM, 4);
    assert.equal(database.get(replayQuery).samples[1].materialMatches, undefined);
    database.delete(replayQuery);
    const {LensLookup: lensLookup, Patterns: configuredPatterns} = JSON.parse(readFileSync(new URL(
      "../../../GlasgowDataIO/Json/processingPatterns.json", import.meta.url)));
    const roi = {x_start: 0.3, x_end: 0.6, y_start: 0.3, y_end: 0.6};
    await act(async () => {
      store.dispatch(fetchProcessingPatterns.fulfilled({patterns: [box, {...box, key: "box"}], materials, lensLookup},
        store.getState().processing.recipeRequestId ?? "live-profile"));
      store.dispatch(updateROI({x_origin: 0, x_end: 1, y_origin: 0, y_end: 1, imageDataUrl: "data:image/png;base64,test"}));
      store.dispatch(updateRaster({resolution: 64}));
      store.dispatch(setMillingDriftLimitUm(0.02));
      store.dispatch(setProfileCreation(true));
      store.dispatch(createPatternRoi({key: "solidBox", roi}));
      renderer.update(renderPanel(true));
    });
    patternKey = "solidBox";
    await run();
    const expectedRequests = ["raster:16", "raster:64", "vector", "raster:64", "raster:16", "vector", "raster:64"];
    assert.deepEqual(requests, expectedRequests, "simulation runs the same exposure and capture sequence");
    assert.equal(replayRequests.length, 6, "other patterns use raw LiveView in simulation");
    assert.deepEqual(samples().map(sample => sample.pass), [0, 1, 2]);
    assert.deepEqual(samples().map(sample => sample.grayLevel), [120, 120, 90], "measurements come from the returned ADC samples");
    assert.equal(samples()[0].contrastJump, null);
    assert.equal(samples()[1].contrastJump, 0);
    assert.ok(samples()[2].contrastJump < -7000);
    const comparison = () => grayscaleBody().findByProps({className: "profile-gray"});
    const parameterBody = grayscaleBody().findByProps({className: "pattern-parameters-card__body"});
    assert.ok(parameterBody.findByProps({className: "pattern-card__readout"}));
    const axisTicks = () => comparison().findByProps({className: "profile-gray__ticks profile-gray__frame-ticks"})
      .findAllByType("text").map(tick => tick.props.children);
    assert.deepEqual(axisTicks(), ["0", "1", "2"]);
    assert.equal(comparison().findAllByType("canvas").length, 0,
      "Advanced Milling shows the transitions in the chart instead of a capture thumbnail");
    assert.equal(store.getState().image.exposureViewFrames.at(-1).pass, 2,
      "Advanced Milling still publishes frames for the main View canvas");
    assert.equal(comparison().findAllByProps({className: "profile-gray__limit"}).length, 2);
    assert.match(comparison().findByType("title").props.children, /Pass 2 · Layer boundary candidate/);
    assert.deepEqual(comparison().findByProps({className: "profile-gray__marker-values"}).props.children,
      ["120", " → ", "90"]);
    const list = comparison().findByType("table");
    assert.equal(list.findByType("caption").props.children, "Layer transition list");
    assert.ok(list.findAllByType("th").some(th => th.props.title === "Material"));
    assert.deepEqual(list.findByType("tbody").findAllByType("tr").map(row =>
      row.findAllByType("td").at(-4).findByType("select").props.value), ["Al", "Si", "Si"]);
    assert.equal(list.parent.parent.type, "figure", "the table is visible in the figure without opening a disclosure");
    const grayLevels = table => table.findByType("tbody").findAllByType("tr")
      .map(row => row.findAllByType("td").at(-3).props.children);
    assert.deepEqual(grayLevels(list),
      ["120", "90", "90"]);
    const rowLabels = list.findByType("tbody").findAllByProps({scope: "row"}).map(({props: {children}}) =>
      Array.isArray(children) ? children[0] : children);
    assert.deepEqual(rowLabels, ["Before", "Source", "After"]);
    const source = list.findByProps({className: "profile-gray__source-row"});
    const sourceActions = source.findAllByType("input");
    assert.equal(sourceActions.length, 2);
    assert.ok(sourceActions.every(input => input.props.type === "radio" && input.props.disabled));
    assert.equal(source.findByProps({scope: "row"}).props.title, "Pass 2");
    const editableInputs = parent => parent.findAllByType("tr")
      .filter(row => row.props.className !== "profile-gray__source-row")
      .flatMap(row => row.findAllByType("input"));
    const button = label => grayscaleBody().findAllByType("button").find(({props}) =>
      [props.children].flat().includes(label));
    const click = label => act(async () => button(label).props.onClick());
    assert.equal(button("Load saved plot").props.disabled, true);
    await click("Save");
    assert.equal(database.size, 1);
    const [savedQuery] = database.keys();
    assert.equal(new URLSearchParams(savedQuery).get("equipmentId"), "7");
    assert.equal(new URLSearchParams(savedQuery).get("region"), "Beijing(北京)");
    assert.equal(new URLSearchParams(savedQuery).get("technologyNode"), "45nm");
    assert.equal(new URLSearchParams(savedQuery).has("patternKey"), false);
    assert.deepEqual(database.get(savedQuery), {samples: samples()});
    assert.equal(button("Load saved plot").props.disabled, false, "saved data enables the load toggle");
    await act(async () => store.dispatch(setPatternTechnicalNode({key: patternKey, nodeName: "7nm"})));
    assert.equal(button("Save").props.disabled, true, "switching the node cannot relabel a captured run");
    assert.equal(button("Load saved plot").props.disabled, true, "another node does not reload the 45nm plot");
    assert.equal(series(), undefined);
    await act(async () => store.dispatch(setPatternTechnicalNode({key: patternKey, nodeName: "45nm"})));
    assert.deepEqual(samples().map(sample => sample.pass), [0, 1, 2]);
    assert.equal(button("Unload saved plot").props["aria-pressed"], true);
    patternKey = "box";
    await act(async () => grayscaleToggle().props.onClick());
    assert.equal(button("Unload saved plot").props["aria-pressed"], true, "another pattern can load the shared 45nm plot");
    assert.ok(comparison().findByProps({className: "profile-gray__saved-line"}));
    const savedInputs = () => editableInputs(comparison().findByType("table"));
    const savedRadios = value => savedInputs().filter(input => input.props.value === value);
    const savedCheckboxes = () => savedInputs().filter(input => input.props.type === "checkbox");
    assert.equal(button("Save").props.disabled, true, "an unchanged saved plot needs no save");
    const savedMaterialSelects = () => comparison().findByType("table").findAllByProps({className: "select profile-gray__material"});
    await act(async () => savedMaterialSelects()[2].props.onChange({currentTarget: {value: "Al"}}));
    assert.deepEqual(savedMaterialSelects().map(select => select.props.value), ["Al", "Al", "Al"]);
    assert.equal(button("Save").props.disabled, false);
    await click("Save");
    assert.deepEqual(database.get(savedQuery).samples[2].materialMatches, ["Al"]);
    assert.equal(savedMaterialSelects()[2].findByProps({value: ""}).props.children, "Closest match");
    await act(async () => savedMaterialSelects()[2].props.onChange({currentTarget: {value: ""}}));
    assert.deepEqual(savedMaterialSelects().map(select => select.props.value), ["Al", "Si", "Si"]);
    await click("Save");
    assert.equal(database.get(savedQuery).samples[2].materialMatches, undefined);
    await act(async () => savedRadios("link")[1].props.onChange());
    assert.equal(button("Save").props.disabled, false, "an Action edit enables Save without a live run");
    assert.deepEqual(savedRadios("link").map(input => input.props.checked), [false, true]);
    await act(async () => savedRadios("cut")[1].props.onChange());
    assert.equal(button("Save").props.disabled, true, "restoring the original action clears the edit");
    await act(async () => savedCheckboxes()[0].props.onChange({currentTarget: {checked: false}}));
    assert.equal(button("Save").props.disabled, false, "a Select edit enables Save without a live run");
    assert.deepEqual(savedCheckboxes().map(input => input.props.checked), [false, true]);
    await click("Save");
    assert.equal(button("Save").props.disabled, true, "the saved edit is no longer pending");
    assert.deepEqual(database.get(savedQuery).transitionSettings, {"pass:2:before": {selected: false, action: "cut"}});
    await act(async () => savedCheckboxes()[0].props.onChange({currentTarget: {checked: true}}));
    await click("Save");
    assert.deepEqual(database.get(savedQuery).transitionSettings, {});
    await act(async () => grayscaleToggle().props.onClick());
    patternKey = "solidBox";
    const emptyQuery = new URLSearchParams(savedQuery);
    emptyQuery.set("equipmentId", "8");
    emptyQuery.set("region", "Shanghai(上海)");
    database.set(`?${emptyQuery}`, {samples: []});
    await act(async () => setSelectedEquipmentId(8, "Shanghai(上海)"));
    assert.equal(button("Load saved plot").props.disabled, true, "an empty saved record cannot be loaded");
    assert.equal(grayscaleBody().findAllByProps({className: "profile-gray"}).length, 0,
      "another SCAN region does not display or reload this run");
    const loadingPlot = () => grayscaleBody().findByProps({"aria-label": "Loading saved plot"});
    const releaseInitialRead = holdProfileRead();
    failNextProfileRead = true;
    await act(async () => setSelectedEquipmentId(7, "Beijing(北京)"));
    assert.equal(loadingPlot().findByType("img").props.width, 20);
    await act(async () => releaseInitialRead());
    assert.match(grayscaleBody().findByProps({role: "alert"}).props.children, /Database temporarily unavailable/);
    assert.equal(button("Load saved plot").props.disabled, false, "a failed first load leaves retry available");
    deferDrawing = true;
    await click("Load saved plot");
    assert.ok(comparison().findByType("table"));
    assert.equal(comparison().findAllByProps({className: "profile-gray__saved-line"}).length, 0,
      "the table renders before the deferred saved plot replaces the live plot");
    deferDrawing = false;
    await act(async () => { for (const id of drawings.keys()) draw(id); });
    assert.equal(grayscaleBody().findAllByProps({role: "alert"}).length, 0);
    assert.equal(button("Unload saved plot").props["aria-pressed"], true,
      "retrying loads the saved document from the database");
    assert.ok(comparison().findByProps({className: "profile-gray__saved-line"}));
    await act(async () => {
      store.dispatch(profileSampleRecorded({key: key(), sample: {...samples().at(-1), pass: 3, contrastJump: 0}}));
    });
    assert.equal(samples().length, 4);
    await click("Unload saved plot");
    assert.equal(button("Load saved plot").props["aria-pressed"], false);
    assert.equal(comparison().findAllByProps({className: "profile-gray__saved-line"}).length, 0,
      "the first toggle hides the database plot");
    const releaseManualRead = holdProfileRead();
    await click("Load saved plot");
    const plotActions = grayscaleBody().findByProps({className: "profile-gray__actions"});
    assert.equal(plotActions.children[0].type, "button");
    assert.equal(plotActions.children[1].findByType("img").props.width, 20);
    assert.equal(plotActions.children[2].type, "button");
    assert.equal(button("Unload saved plot").props.disabled, true);
    assert.ok(comparison().findByProps({className: "profile-gray__saved-line"}),
      "the last loaded plot is visible before the database refresh returns");
    await act(async () => releaseManualRead());
    assert.equal(grayscaleBody().findAllByProps({"aria-label": "Loading saved plot"}).length, 0);
    assert.equal(samples().length, 4, "loading a snapshot preserves the live plot in memory");
    assert.ok(comparison().findByProps({className: "profile-gray__saved-line"}), "saved contrast is overlaid in red");
    assert.ok(comparison().findByProps({className: "profile-gray__saved-level-line"}), "saved gray level is overlaid in red");
    assert.equal(button("Unload saved plot").props["aria-pressed"], true);
    assert.equal(comparison().findByProps({className: "profile-gray__saved-label"}).props.children, "Saved plot");
    assert.deepEqual(axisTicks(), ["0", "1", "2"], "the saved frame sequence drives the loaded plot");
    const savedList = comparison().findByType("table");
    assert.deepEqual(grayLevels(savedList), ["120", "90", "90"],
      "the transition list is regenerated from the saved frame samples");
    const cutRadios = savedRadios("cut");
    assert.equal(cutRadios.length, 2);
    assert.ok(cutRadios.every(input => input.props.checked), "Cut defaults on both Before and After");
    assert.notEqual(cutRadios[0].props.name, cutRadios[1].props.name, "both Cut radios can be checked in the browser");
    await act(async () => savedRadios("link")[1].props.onChange());
    await act(async () => savedCheckboxes()[0].props.onChange({currentTarget: {checked: false}}));
    await click("Save");
    const rowSettings = {
      "pass:2:before": {selected: false, action: "cut"},
      "pass:2:after": {selected: true, action: "link"},
    };
    assert.deepEqual(database.get(savedQuery).transitionSettings, rowSettings);
    assert.equal(database.get(savedQuery).samples.length, 3, "saving row edits keeps the displayed saved plot's samples");
    await click("Unload saved plot");
    assert.ok(savedInputs().filter(input => input.props.value === "cut").every(input => input.props.checked),
      "the live run keeps its own decisions");
    await click("Load saved plot");
    assert.deepEqual(savedRadios("link").map(input => input.props.checked), [false, true]);
    assert.deepEqual(savedInputs().filter(input => input.props.type === "checkbox")
      .map(input => input.props.checked), [false, true]);
    const legacyDecision = {selected: false, action: "link"};
    assert.deepEqual(buildProfileSeries({
      samples: database.get(savedQuery).samples,
      transitionSettings: {"pass:2": legacyDecision},
    }).transitionSettings, {"pass:2:before": legacyDecision, "pass:2:after": legacyDecision});
    await click("Unload saved plot");
    assert.equal(button("Load saved plot").props["aria-pressed"], false);
    assert.equal(comparison().findAllByProps({className: "profile-gray__saved-line"}).length, 0,
      "the toggle hides the saved series");
    assert.deepEqual(axisTicks(), ["0", "1", "2", "3"], "unloading restores the in-memory live plot and list");
    await click("Load saved plot");
    assert.equal(button("Save").props.disabled, false, "the live run can be saved while history is visible");
    await click("Save");
    assert.deepEqual(database.get(savedQuery), {samples: samples()}, "Save writes the live run, not the loaded snapshot");
    assert.deepEqual(axisTicks(), ["0", "1", "2", "3"], "the visible saved plot updates after Save");
    await click("Unload saved plot");
    database.delete(savedQuery);
    await act(async () => window.dispatchEvent(new Event("focus")));
    assert.equal(button("Load saved plot").props.disabled, true, "returning to the app rechecks saved data");

    requests.length = 0;
    rawCaptureWindows.length = 0;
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
    patternKey = "box";
    await run();
    assert.equal(store.getState().processing.activeKey, "box", "opening Profile does not change the milling target");
    assert.deepEqual(requests, expectedRequests);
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
    assert.deepEqual(samples().map(sample => sample.estimatedDepthNM), [0, null, null]);
    assert.deepEqual(samples().map(sample => sample.cumulativeDose), [0, plan.dosePerPass, 2 * plan.dosePerPass]);
    assert.equal(comparison().findAllByType("title").length, 0);
    assert.ok(comparison().findByType("table").findByProps({colSpan: 8}),
      "a plot with no detected transitions displays the empty table row");
    assert.equal(comparison().findAllByProps({className: "profile-gray__replay-depth"}).length, 0);

    const recordLivePass = (pass, contrastJump, referenceRelativeGray) => {
      store.dispatch(profileSampleRecorded({key: key(), sample: {
        ...samples().at(-1), pass, estimatedDepthNM: pass * depthPerPassNM,
        grayLevel: 120 + referenceRelativeGray, contrastJump, referenceRelativeGray, referenceThreshold: 9,
      }}));
    };
    const candidatePasses = () => series().candidates.map(candidate => candidate.pass);
    await act(async () => recordLivePass(3, 12, 12));
    assert.deepEqual(candidatePasses(), [3], "a strong jump appears immediately");
    assert.deepEqual(series().candidates[0].transition,
      {kind: "jump", score: 12 / 9, confirmed: false});
    await act(async () => {
      recordLivePass(4, 0, 12);
      recordLivePass(5, 7, 19);
    });
    assert.equal(series().candidates[0].transition.confirmed, true);
    assert.deepEqual(candidatePasses(), [3], "a smaller jump waits for confirmation");
    await act(async () => {
      recordLivePass(6, 0, 19);
      for (let pass = 7; pass <= 130; pass++) recordLivePass(pass, 0, 19);
    });
    assert.equal(samples().length, 131);
    assert.deepEqual(candidatePasses(), [3, 5]);
    const transitionBodies = comparison().findByType("table").findAllByType("tbody")
      .filter(body => body.findAllByType("tr").length === 3);
    assert.equal(transitionBodies.length, 2);
    const firstTransitionInputs = () => editableInputs(transitionBodies[0]);
    assert.equal(firstTransitionInputs().filter(input => input.props.type === "checkbox").length, 2,
      "Select appears on both Before and After rows");
    assert.equal(firstTransitionInputs().filter(input => input.props.type === "radio").length, 4,
      "Action appears on both Before and After rows");
    await act(async () => firstTransitionInputs()[0].props.onChange({currentTarget: {checked: false}}));
    assert.deepEqual(firstTransitionInputs().filter(input => input.props.type === "checkbox")
      .map(input => input.props.checked), [false, true], "After stays selected when Before is deselected");
    assert.deepEqual(firstTransitionInputs().filter(input => input.props.type === "radio")
      .map(input => input.props.disabled), [true, true, false, false], "only the deselected row disables its actions");
    await act(async () => firstTransitionInputs()[0].props.onChange({currentTarget: {checked: true}}));
    await act(async () => firstTransitionInputs().find(input => input.props.type === "radio" && input.props.value === "link")
      .props.onChange());
    assert.deepEqual(firstTransitionInputs().filter(input => input.props.value === "link")
      .map(input => input.props.checked), [true, false], "After stays on Cut when Before switches to Link");
    await act(async () => firstTransitionInputs()[0].props.onChange({currentTarget: {checked: false}}));
    await act(async () => firstTransitionInputs()[0].props.onChange({currentTarget: {checked: true}}));
    await act(async () => firstTransitionInputs().find(input => input.props.type === "radio" && input.props.value === "cut")
      .props.onChange());
    assert.equal(comparison().findAllByType("title").length, 0, "early passes have left the plot window");
    await click("Earlier frames");
    assert.equal(comparison().findAllByType("title").length, 2);
    const [firstCandidate] = series().candidates;
    assert.equal(firstCandidate.previousDepthNM, null);

    await act(async () => renderer.root.findByProps({id: "pattern-table-tab-default"}).props.onClick());
    for (const productionMode of [false, true]) {
      production = productionMode;
      requests.length = 0;
      rawCaptureWindows.length = 0;
      const pattern = {...box, key: production ? "defaultProduction" : "defaultSimulation"};
      patternKey = pattern.key;
      await act(async () => {
        loadDefaults();
        store.dispatch(fetchProcessingPatterns.fulfilled({patterns: [box, pattern], materials, lensLookup},
          store.getState().processing.recipeRequestId ?? "default-profile"));
        store.dispatch(createPatternRoi({key: patternKey, roi}));
        store.dispatch(selectPattern(patternKey));
      });
      await run();
      assert.deepEqual(requests, ["raster:64", "vector", "raster:64", "vector", "raster:64"],
        "Default Milling captures a baseline and each pass without drift registration");
      assert.deepEqual(samples().map(sample => sample.pass), [0, 1, 2]);
      assert.deepEqual(axisTicks(), ["0", "1", "2"]);
      assert.equal(store.getState().exposure.viewPhase, "idle", "Profile analysis leaves the milling canvas active");
      assert.deepEqual(store.getState().image.exposureViewFrames, []);
      assert.equal(comparison().findAllByType("canvas").length, 0);
      assert.ok(comparison().findByType("table"));
      await click("Save");
      assert.deepEqual(database.get(savedQuery)?.samples, samples(), "Save replaces the shared node's plot");
      if (button("Load saved plot")) await click("Load saved plot");
      assert.ok(comparison().findByProps({className: "profile-gray__saved-line"}));
      await click("Unload saved plot");
      assert.deepEqual(axisTicks(), ["0", "1", "2"]);
    }

    // Normal milling does not collect or reset a layer profile.
    requests.length = 0;
    const savedSamples = samples().slice();
    await act(async () => store.dispatch(setProfileCreation(false)));
    await run();
    assert.deepEqual(requests, ["vector", "vector"], "milling with profiling off has no profile raster");
    assert.deepEqual(samples(), savedSamples);

    // One baseline and the final frame when the interval spans both passes.
    requests.length = 0;
    await act(async () => {
      store.dispatch(setProfileCreation(true));
      store.dispatch(setProfileCaptureInterval(2));
    });
    await run();
    assert.deepEqual(requests, ["raster:64", "vector", "vector", "raster:64"]);
    assert.deepEqual(samples().map(sample => sample.pass), [0, 2]);
    assert.equal(samples()[1].estimatedDepthNM, null);
    await act(async () => store.dispatch(setProfileCaptureInterval(1)));

    const catalog = configuredPatterns.flatMap(entry =>
      Object.entries(entry).filter(([, spec]) => !spec.skip)
        .map(([key, {caption, model, icon, roi}]) => ({key, caption, model, icon, roi, parameters: box.parameters})));
    const shapes = {
      rect: roi,
      circle: {cx: 0.45, cy: 0.45, radius: 0.15},
      ring: {cx: 0.45, cy: 0.45, r_inner: 0.07, r_outer: 0.15},
      polygon: {points: [[0.3, 0.3], [0.6, 0.3], [0.6, 0.6], [0.3, 0.6]]},
    };
    const stepDefaults = {dwellUS: 1, overlapPercent: 50, passes: 1, after: "none"};
    const stairReceipes = {SMProcess: {caption: "Technology nodes", model: "StairRecipeDefaults", stepDefaults,
      nodes: ["45nm", "Custom node"].map(name => ({name, steps: [1, 2].map(depthUM => ({
        ...stepDefaults, depthUM, enabled: true, material: "Si", removalRateUM3PerNC: 0.27,
      }))}))}};
    for (const productionMode of [false, true]) {
      production = productionMode;
      await act(async () => {
        loadDefaults();
        store.dispatch(fetchProcessingPatterns.fulfilled({patterns: catalog, materials, lensLookup, stairReceipes},
          store.getState().processing.recipeRequestId ?? "profile-catalog"));
      });
      for (const spec of catalog.filter(spec => spec.model !== "StairCutModel")) {
        const label = `${production ? "production" : "simulation"} ${spec.key}`;
        await act(async () => {
          const instance = store.getState().processing.instances[spec.key];
          if (instance.roi) store.dispatch(selectPattern(spec.key));
          else store.dispatch(createPatternRoi({key: spec.key, roi: shapes[spec.roi]}));
          patternKey = store.getState().processing.activeKey;
          if (spec.key === "stairCut") store.dispatch(setStairRecipeNode({key: patternKey, nodeName: "Custom node"}));
          const scope = key();
          store.dispatch(profileRunStarted({key: scope, patternKey}));
          for (let pass = 0; pass < 3; pass++) {
            store.dispatch(profileSampleRecorded({key: scope, sample: {
              pass, estimatedDepthNM: null, grayLevel: 80 + pass, referenceRelativeGray: pass * 10,
              contrastJump: pass === 0 ? null : 10, referenceThreshold: 4, regions: [],
            }}));
          }
        });
        assert.deepEqual(axisTicks(), ["0", "1", "2"], label);
        await click("Save");
        if (button("Load saved plot")) await click("Load saved plot");
        assert.ok(comparison().findByProps({className: "profile-gray__saved-line"}), label);
        assert.ok(comparison().findByProps({className: "profile-gray__saved-level-line"}), label);
        const params = new URLSearchParams({equipmentId: "7", region: "Beijing(北京)", technologyNode: node()});
        assert.deepEqual(database.get(`?${params}`)?.samples, samples(), label);
        await click("Unload saved plot");
        assert.deepEqual(axisTicks(), ["0", "1", "2"], label);
      }
    }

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
