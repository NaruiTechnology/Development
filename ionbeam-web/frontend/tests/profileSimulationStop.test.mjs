import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import React from "react";
import {Provider} from "react-redux";
import {act, create} from "react-test-renderer";
import {createServer} from "vite";

test("simulated Profile finishes at the selected pass limit across repeated exposures", async () => {
  const previous = {window: globalThis.window, fetch: globalThis.fetch, WebSocket: globalThis.WebSocket};
  const storage = new Map([["ionbeam:selectedEquipmentId", "7"],
    ["ionbeam:selectedEquipmentRegion", JSON.stringify({id: 7, region: "Test region"})]]);
  globalThis.window = {location: {hostname: "example.test", protocol: "http:", host: "example.test"},
    localStorage: {getItem: key => storage.get(key) ?? null, setItem() {}}, addEventListener() {}, removeEventListener() {},
    setTimeout, clearTimeout, setInterval, clearInterval};
  const levels = [100, 100, 100, 100, 75, 75, 49, 49, 63, 63, 63];
  const samples = levels.map((gray, replayIndex) => ({image: `${replayIndex + 1}.png`, replayIndex,
    recordedDepthNM: null, grayLevel: gray, referenceRelativeGray: gray,
    contrastJump: replayIndex ? gray - levels[replayIndex - 1] : null, referenceThreshold: 1, regions: []}));
  let liveDefaults = {is_production:false,simulation_only_guard:true};
  globalThis.fetch = async url => String(url).endsWith("/api/defaults") ? Response.json(liveDefaults) : String(url).includes("/profile-history?")
    ? Response.json({document: {samples, replayDepth: {first: "1.5", step: "16.9"}}})
    : Response.json({ok: true, registered: true, user: {is_active: true, role: 5}});
  const vite = await createServer({configFile: false, server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom", plugins: [{
      name: "mock-simulation-bitmap",
      transform(code, id) {
        if (id.endsWith("/bitmapVector.ts")) return code.replace("if (!simulated) return req;", "return req;");
      },
    }]});
  let renderer;
  try {
    const {getWorkspaceStore} = await vite.ssrLoadModule("/src/store/index.ts");
    const store = getWorkspaceStore("processing");
    const {useExposureRun} = await vite.ssrLoadModule("/src/hooks/useExposureRun.ts");
    const processing = await vite.ssrLoadModule("/src/store/processingSlice.ts");
    const exposure = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    const {updateROI} = await vite.ssrLoadModule("/src/store/scanSlice.ts");
    const {profileSeriesKey, simulationProfileStopPass} = await vite.ssrLoadModule("/src/lib/profileScope.ts");
    const {millingSpotPositions} = await vite.ssrLoadModule("/src/lib/millingLiveView.ts");
    let vectors = 0;
    const guarded = [];
    const dwells = [];
    globalThis.WebSocket = class {
      static OPEN = 1;
      readyState = 0;
      constructor() {queueMicrotask(() => {this.readyState = 1; this.onopen?.();});}
      send(raw) {
        const {kind, request} = JSON.parse(raw);
        assert.equal(kind, "vector");
        vectors++;
        guarded.push(request.simulation_only);
        dwells.push(request.lattice.dwell);
        const count = [...millingSpotPositions(request.lattice)].length;
        queueMicrotask(() => {
          this.onmessage({data: new ArrayBuffer(count * 2)});
          this.onmessage({data: JSON.stringify({event: "done"})});
        });
      }
      close() {this.readyState = 3;}
    };
    const {LensLookup: lensLookup} = JSON.parse(readFileSync(new URL("../../../GlasgowDataIO/Json/processingPatterns.json", import.meta.url)));
    store.dispatch({type: "status/defaults/fulfilled", payload: {is_production: false, exposure_cell_ranges: false,
      exposure_session_stream: true, raster: {}, vector: {}}});
    const parameters = Object.entries({beamCurrent: 150, dwell: 1, overlap: 50, axis: "x", depth: 1, dose: 0.01})
      .map(([name, value]) => ({name, label: name, type: typeof value === "string" ? "choice" : "float",
        default: value, choices: typeof value === "string" ? [value] : []}));
    store.dispatch(processing.fetchProcessingPatterns.fulfilled({patterns: [{key: "solidBox", caption: "Box",
      model: "SolidBoxModel", roi: "rect", parameters}], lensLookup,
      materials: [{name: "Si", brightness: 1, removalRateUM3PerNC: 0.27}]}, "test"));
    store.dispatch(updateROI({x_origin: 0, x_end: 1, y_origin: 0, y_end: 2}));
    store.dispatch(processing.createPatternRoi({key: "profile", roi: {x_start: .1, x_end: .3, y_start: .1, y_end: .3}}));
    store.dispatch(processing.setPatternTechnicalNode({key: "profile", nodeName: "7nm"}));
    store.dispatch(exposure.setExposureRepeat(10));
    const key = profileSeriesKey("profile", "7nm");
    store.dispatch(exposure.profileGatePublished({key, gate: {status: "available", transitions: [], stopPass: 8}}));
    const state = store.getState();
    const {prepareExposureSequence} = await vite.ssrLoadModule("/src/lib/exposureSequence.ts");
    assert.equal(prepareExposureSequence(state.processing, state.scan.roi, true)[0].node.exposure.plan.passes, 1);
    assert.equal(simulationProfileStopPass(state, "profile"), 8);
    assert.equal(simulationProfileStopPass(state, "solidBox"), undefined);
    assert.equal(simulationProfileStopPass({...state, exposure: {...state.exposure, profileCreation: true}}, "profile"), undefined);
    assert.equal(simulationProfileStopPass({...state, status: {...state.status, sessionSimulation: {enabled: false}}}, "profile"), undefined);
    assert.equal(simulationProfileStopPass({...state, status: {defaults: {is_production: true}}}, "profile"), undefined);
    let run;
    function Harness() {run = useExposureRun(); return null;}
    const film = {scrollLeft: 0, addEventListener() {}, removeEventListener() {}};
    await act(async () => {
      renderer = create(React.createElement(Provider, {store}, React.createElement(Harness)), {
        createNodeMock: node => node.props.className === "frame-strip" ? film : null,
      });
    });
    await act(async () => run.start());
    assert.match(store.getState().exposure.error, /cannot confirm profile gray filtering/);
    assert.equal(vectors, 0, "a bound node requires mask support by default");
    // This vector-only simulator can still run the selected target with filtering switched off.
    store.dispatch(exposure.setProfileGrayFilter(false));
    await act(async () => run.start());
    const result = store.getState().exposure;
    assert.equal(result.phase, "completed", result.error);
    assert.equal(vectors, 8);
    assert.equal(result.progress[0].exposure.completedPasses, 8);
    assert.equal(result.progress[0].exposure.plan.passes, 8);
    assert.equal(result.repeat, 10);

    vectors = 0;
    store.dispatch(exposure.setExposureRepeat(3));
    await act(async () => run.start());
    assert.equal(vectors, 3, "the target cannot extend a shorter plan");

    vectors = 0;
    store.dispatch(exposure.setExposureRepeat(10));
    store.dispatch(exposure.profileGatePublished({key, gate: {status: "available", transitions: []}}));
    await act(async () => run.start());
    assert.equal(vectors, 10, "clearing the target restores the complete plan");
    vectors = 0;
    store.dispatch(exposure.setExposureRepeat(1));
    store.dispatch(processing.setPatternParameter({key: "profile", name: "dose", value: 1}));
    store.dispatch(exposure.profileGatePublished({key, gate: {status: "available", transitions: [], stopPass: 8}}));
    await act(async () => run.start());
    assert.equal(vectors, 8, "stop within a multi-pass exposure");

    // Load the actual selector and start from its displayed pass, without injecting a stop limit.
    store.dispatch(exposure.profileGatePublished({key, gate: null}));
    const {ProfileComparisonChart} = await vite.ssrLoadModule("/src/components/ProfileComparisonChart.tsx");
    await act(async () => renderer.update(React.createElement(Provider, {store},
      React.createElement(Harness), React.createElement(ProfileComparisonChart, {patternKey: "profile"}))));
    await act(async () => {await new Promise(resolve => setTimeout(resolve, 80));});
    const target = renderer.root.findByProps({"aria-label": "Target gray boundary"});
    const option = target.findAllByType("option").find(node => node.children.join("").includes("Frame 5"));
    assert.ok(option);
    await act(async () => target.props.onChange({target: {value: String(option.props.value)}}));
    assert.equal(renderer.root.findByProps({"aria-label": "Frame"}).props.value, "5");
    const stopLabel = () => renderer.root.findByProps({className: "profile-gray__stop"}).children.join("");
    assert.equal(stopLabel(), "Stop after pass 4 (4 + 0)");
    const {LayerControl} = await vite.ssrLoadModule("/src/components/LayerControl.tsx");
    const controls = () => renderer.root.findByType(LayerControl).props;
    await act(async () => controls().onEnabledChange(true));
    assert.ok(controls().dose > 0);
    assert.ok(Math.abs(controls().effective - 35) <= 5);
    assert.equal(renderer.root.findByProps({"aria-label": "Recess milling help"}).props["aria-haspopup"], "dialog");
    assert.equal(stopLabel(), "Stop after pass 5 (4 + 1)");
    vectors = 0;
    await act(async () => run.start());
    assert.equal(store.getState().exposure.phase, "completed", store.getState().exposure.error);
    assert.equal(vectors, 5, "no sixth request");
    assert.deepEqual(guarded.slice(-5),[true,true,true,true,true]);
    assert.ok(dwells.at(-1) < dwells.at(-2));
    const fullDose = store.getState().exposure.progress[0].exposure.plan.dosePerPass;
    assert.ok(Math.abs(controls().dose - fullDose * (dwells.at(-1) + 1) / (dwells.at(-2) + 1)) < 1e-12);
    assert.equal(store.getState().exposure.progress[0].exposure.completedPasses, 5);
    assert.equal(stopLabel(), "Stopped after pass 5 (4 + 1)");
    await act(async () => {await new Promise(resolve => setTimeout(resolve, 20));});
    const cursor = renderer.root.findByProps({className: "profile-gray__cursor"});
    assert.equal(cursor.props["data-pass"], 5, "the plot cursor follows the completed pass");
    assert.equal(cursor.props["data-frame"], 6, "replay pass zero is frame one");
    assert.equal(cursor.findByType("text").children.join(""), "6");
    assert.equal(renderer.root.findByProps({"aria-label": "Frame"}).props.value, "6");
    const strip = renderer.root.findByProps({className: "frame-strip"});
    assert.equal(strip.findByProps({"aria-pressed": true}).children.at(-1), "Frame 6");
    assert.equal(strip.findByProps({"aria-pressed": true}).props.style.left,
      `calc(50% + ${film.scrollLeft}px)`, "the selected tile is centered");
    const currentRow = renderer.root.findByProps({"aria-current": "step"});
    assert.match(currentRow.props.className, /profile-gray__row--highlight/);

    store.dispatch(processing.createPatternRoi({key: "solidBox", roi: {x_start: .1, x_end: .3, y_start: .1, y_end: .3}}));
    store.dispatch(processing.setPatternTechnicalNode({key: "solidBox", nodeName: "7nm"}));
    store.dispatch(processing.selectPattern("solidBox"));
    store.dispatch(exposure.setExposureRepeat(10));
    const boxKey = profileSeriesKey("solidBox", "7nm");
    store.dispatch(exposure.profileGatePublished({key: boxKey, gate: {status: "available", transitions: [], stopPass: 3, boundaryPass: 2}}));
    assert.equal(simulationProfileStopPass(store.getState(), "solidBox"), 3);
    vectors = 0;
    await act(async () => run.start());
    assert.equal(store.getState().exposure.phase, "completed", store.getState().exposure.error);
    assert.equal(vectors, 3, "ordinary patterns stop at the selected profile pass");
    assert.equal(store.getState().exposure.profileProgress?.pass, 3);
    for (const stale of [{is_production:true,simulation_only_guard:true},{is_production:false},{is_production:false,simulation_only_guard:true,defaults_source:"local-config"},{}]) {
      liveDefaults = stale;
      await act(async () => run.start());
      assert.equal(store.getState().exposure.phase,"error");
      assert.equal(vectors,3,"stale simulation state cannot submit a hardware request");
    }
    store.dispatch({type: "status/defaults/fulfilled", payload: {is_production: true, raster: {}, vector: {}}});
    store.dispatch(exposure.profileGatePublished({key: boxKey, gate: {status: "available", transitions: [], recessEnabled: true}}));
    await act(async () => run.start());
    assert.match(store.getState().exposure.error, /Hardware recess is unavailable/);
    assert.equal(vectors, 3, "a locked production request cannot fall through to ordinary milling");
    store.dispatch(exposure.profileGatePublished({key: boxKey, gate: null}));
    await act(async () => run.start());
    assert.match(store.getState().exposure.error, /Hardware recess is unavailable/);
    assert.equal(vectors, 3, "collapsing the card cannot bypass the lock");
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
});
