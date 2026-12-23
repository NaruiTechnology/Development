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
  const levels = [0, 0, 40, 40, 40, 80, 80, 80];
  const samples = levels.map((gray, pass) => ({...(replay
    ? {image: `${pass + 7}.png`, replayIndex: pass + 6, recordedDepthNM: null,
      imageData: pass === 2 ? atTransition : later}
    : {pass, cumulativeDose: pass, estimatedDepthNM: null,
      ...(pass === 2 ? {snapshot: capture(atTransition)} : pass === 3 ? {snapshot: capture(later)} : {})}),
    grayLevel: gray, referenceRelativeGray: gray, contrastJump: pass === 0 ? null : gray - levels[pass - 1],
    referenceThreshold: pass === 0 ? null : 1, regions: []}));
  let saved;
  globalThis.fetch = async (input, options) => {
    if (options?.method === "PUT") {
      saved = JSON.parse(options.body);
      return Response.json({ok: true});
    }
    return String(input).includes("/snapshots?") ? Response.json({snapshots: []})
      : Response.json({document: saved ?? {patternKey: "solidBox", samples,
        controller: {target: "pass:5", tolerance: 0.35, extraPasses: 0, doseGuard: null}}});
  };
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    const {store} = await vite.ssrLoadModule("/src/store/index.ts");
    const {fetchProcessingPatterns, setPatternTechnicalNode} = await vite.ssrLoadModule("/src/store/processingSlice.ts");
    const {setProfileCreation, setStartMetal} = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    const {ProfileComparisonChart} = await vite.ssrLoadModule("/src/components/ProfileComparisonChart.tsx");
    const {LayerControl} = await vite.ssrLoadModule("/src/components/LayerControl.tsx");
    store.dispatch(fetchProcessingPatterns.fulfilled({patterns: [{key: "solidBox", caption: "Solid box", model: "SolidBoxModel",
      roi: "rect", icon: "patternSolidBox", parameters: []}], materials: [], lensLookup: null}, "boundary"));
    const patternKey = replay ? "profile" : "solidBox";
    store.dispatch(setPatternTechnicalNode({key: patternKey, nodeName: "7nm"}));
    store.dispatch(setProfileCreation(true));
    store.dispatch(setStartMetal(4));
    await act(async () => { renderer = create(React.createElement(Provider, {store},
      React.createElement(ProfileComparisonChart, {patternKey}))); await new Promise(resolve => setTimeout(resolve, 50)); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
    assert.equal(renderer.root.findAllByProps({"aria-label": "Target gray boundary"}).length, 0);
    assert.equal(renderer.root.findAllByProps({className: "profile-gray__image-toggle"}).length, 0);
    assert.equal(renderer.root.findAllByType(LayerControl).length, 0);
    const creationSave = renderer.root.find(node => node.type === "button" && node.children.includes("Update"));
    assert.equal(creationSave.props.disabled, true, "saved data alone is not a new capture");
    await act(async () => {store.dispatch(setProfileCreation(false));});
    const depthHelp = renderer.root.findAllByProps({"aria-label": "How Change / frame affects exposure"});
    assert.equal(depthHelp.length, replay ? 1 : 0);
    if (replay) assert.equal(depthHelp[0].type, "button");
    const target = renderer.root.findByProps({"aria-label": "Target gray boundary"});
    assert.equal(target.findAllByType("option")[1].children[0], replay ? "M 4 · Frame 3" : "M 4 · Frame 2");
    assert.equal(target.findAllByType("option")[2].children[0], replay ? "M 3 · Frame 6" : "M 3 · Frame 5");
    assert.equal(target.findAllByType("option")[1].props.value, 0);
    assert.equal(target.props.value, 0, "saved second-boundary target does not override the first-item default");
    assert.equal(renderer.root.findAllByType(LayerControl).length, 1);
    const frame = () => renderer.root.findByProps({"aria-label": "Frame"});
    const preview = () => renderer.root.findByType(LayerControl).props;
    assert.equal(preview().imageExpanded, true, "saved image opens by default");
    await act(async () => preview().onToggleImage());
    assert.equal(preview().imageExpanded, false);
    assert.equal(frame().props.value, replay ? "3" : "2");
    const cursor = () => renderer.root.findByProps({className: "profile-gray__cursor"}).props;
    const drawPlot = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    await drawPlot();
    assert.equal(cursor()["data-frame"], Number(frame().props.value));
    const changeFrame = value => act(async () => frame().props.onChange({target: {value: String(value)}}));
    const transitionFrame = replay ? 3 : 2;
    const rows = target.findByType("optgroup").findAllByType("option");
    assert.equal(rows.length, renderer.root.findAllByProps({scope: "rowgroup"}).length * 3);
    const stop = () => Object.values(store.getState().exposure.profileGates)[0].stopPass;
    const originalStop = stop();
    for (const [index, name] of ["Before", "Raw (Source)", "After"].entries()) {
      const option = rows[index];
      assert.ok(option.children.join("").includes(name));
      await act(async () => target.props.onChange({target: {value: option.props.value}}));
      assert.equal(frame().props.value, String(transitionFrame - (index === 0 ? 1 : 0)));
      assert.equal(stop(), originalStop);
      const highlighted = renderer.root.findByProps({"aria-current": "step"});
      assert.equal(highlighted.findByProps({scope: "row"}).children[0], index === 1 ? "Source" : name);
    }
    await act(async () => target.props.onChange({target: {value: "0"}}));
    await changeFrame(1);
    await changeFrame(transitionFrame);
    assert.equal(preview().imageExpanded, true);
    assert.equal(preview().image, source === "legacy" ? null : atTransition);
    const strip = () => renderer.root.findByProps({className: "frame-strip"});
    const tile = index => strip().findAllByType("button")[index - 1];
    assert.equal(tile(transitionFrame).props["aria-pressed"], true);
    const zoom = () => renderer.root.findByProps({"aria-label": "Profile image zoom"});
    if (source !== "legacy") {
      assert.equal(renderer.root.findAllByType("canvas").length, 1);
      const canvas = () => tile(transitionFrame).findByType("canvas");
      const initial = canvas().props.style.width;
      await act(async () => zoom().props.onChange({target: {value: "2"}}));
      assert.equal(canvas().props.style.width, initial * 2);
      assert.equal(tile(transitionFrame + 1).findAllByType("canvas").length, 0);
    }
    await act(async () => tile(transitionFrame + 1).props.onClick());
    assert.equal(zoom().props.value, 1);
    await drawPlot();
    assert.equal(frame().props.value, String(transitionFrame + 1));
    assert.equal(cursor()["data-frame"], transitionFrame + 1);
    const chip = renderer.root.findByProps({className: "profile-gray__frame-chip"});
    assert.equal(chip.props.transform, "translate(0 112)");
    assert.equal(chip.findByType("rect").props.fill, "none");
    assert.equal(chip.findByType("rect").props.stroke, "lawngreen");
    assert.equal(chip.findByType("text").children.join(""), String(transitionFrame + 1));
    assert.equal(tile(transitionFrame + 1).props["aria-pressed"], true);
    // The mock Image stays pending. Unverified legacy images skip decoding.
    const zoomRow = renderer.root.findByProps({className: "layer-control__zoom"});
    assert.equal(zoomRow.findAllByProps({className: "loading-spinner__gif"}).length, 0);
    const frameLoading = renderer.root.findByProps({className: "profile-gray__frame-loading"});
    assert.equal(frameLoading.parent.children.at(-2), frameLoading);
    assert.equal(frameLoading.parent.children.at(-1).props.className, "profile-gray__preview-frame");
    const spinnerVisibility = () => frameLoading.props.style.visibility;
    const resting = source === "legacy" ? "hidden" : "visible";
    assert.equal(spinnerVisibility(), resting);
    assert.ok(frameLoading.findByProps({className: "loading-spinner__gif"}));
    await act(async () => strip().props.onWheelCapture({deltaX: 0, deltaY: 12}));
    assert.equal(spinnerVisibility(), "visible", "wheel input gives immediate feedback even at the end");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
    await act(async () => strip().props.onScrollCapture());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
    assert.equal(spinnerVisibility(), "visible", "scrolling extends the visible interval");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 320)); });
    assert.equal(spinnerVisibility(), resting, "scroll end preserves an ongoing frame load");
    assert.equal(strip().findAllByProps({"aria-label": "Loading frame"}).length, 0);
    assert.equal(target.props.value, 0);
    assert.equal(renderer.root.findAllByProps({"aria-current": "step"}).length, 1);
    await changeFrame(transitionFrame);
    if (source !== "legacy") {
      assert.equal(zoom().props.value, 2);
      await act(async () => zoom().props.onChange({target: {value: "1"}}));
    }
    const spinner = renderer.root.findByProps({className: "profile-gray__preview-frame"});
    const increase = () => act(async () => spinner.findByProps({"aria-label": "Increase value"}).props.onClick());
    await drawPlot();
    const previousPosition = cursor().style.transform;
    await increase();
    await drawPlot();
    assert.equal(cursor()["data-frame"], transitionFrame + 1);
    assert.notEqual(cursor().style.transform, previousPosition);
    assert.equal(preview().image, source === "legacy" ? null : later);
    assert.equal(target.props.value, 0);
    const last = replay ? samples.length : samples.length - 1;
    const pointer = {button: 0, pointerId: 12, stopPropagation() {}, preventDefault() {},
      currentTarget: {focus() {}, setPointerCapture() {}, ownerSVGElement: {getScreenCTM: () => ({a: 2, e: 100})}}};
    await act(async () => cursor().onPointerDown(pointer));
    await act(async () => cursor().onPointerMove({...pointer, clientX: 0}));
    assert.equal(frame().props.value, "1");
    await act(async () => cursor().onPointerMove({...pointer, clientX: 4000}));
    await act(async () => cursor().onLostPointerCapture());
    assert.equal(frame().props.value, String(last));
    await drawPlot();
    await act(async () => cursor().onKeyDown({...pointer, key: "ArrowLeft"}));
    assert.equal(frame().props.value, String(last - 1));
    assert.equal(target.props.value, 0);
    await changeFrame(last);
    await increase();
    await drawPlot();
    assert.equal(frame().props.value, String(last));
    assert.equal(cursor()["data-frame"], last);
    if (!replay) assert.equal(preview().image, null, "missing frame clears the previous image");
    const controls = renderer.root.findByProps({className: "profile-gray__controller-fields"});
    assert.equal(controls.findAll(node => node.props.className === "number-stepper profile-gray__controller-spinner").length, 1);
    assert.equal(controls.findAll(node => node.props.className === "btn profile-gray__controller-reset-btn").length, 1);
    assert.equal(controls.findAll(node => node.props.className?.includes("profile-gray__controller-save-btn")).length, 1);
    assert.equal(renderer.root.findAllByType("button").some(button => button.children.includes("Reload saved plot")), false);
    const frameAxis = renderer.root.findByProps({className: "profile-gray__ticks profile-gray__frame-ticks"});
    const labels = frameAxis.findAllByType("text");
    assert.equal(labels.length, samples.length);
    for (const {props} of labels) {
      assert.equal(props.transform, `rotate(-30 ${props.x} ${props.y})`);
      assert.equal(props.textAnchor, "middle");
    }
    const plotTicks = frameAxis
      .findAllByProps({className: "profile-gray__metal-sequence"}).map(tick => tick.props.children);
    assert.ok(plotTicks.some(tick => String(tick).includes("M 4")));
    assert.ok(plotTicks.some(tick => String(tick).includes("M 3")));
    const materialOptions = renderer.root.findAllByProps({className: "select profile-gray__material"})
      .flatMap(select => select.findAllByType("option"))
      .map(option => [option.props.children].flat().join(""));
    assert.ok(materialOptions.some(option => option.includes("(M 4)")));
    assert.ok(materialOptions.some(option => option.includes("(M 3)")));
    await act(async () => {target.props.onChange({target: {value: "0"}}); await new Promise(resolve => setTimeout(resolve, 20));});
    assert.equal(frame().props.value, String(transitionFrame));
    if (source === "legacy") {
      assert.equal(renderer.root.findByType(LayerControl).props.image, null, "legacy analysis rasters require explicit selection");
      assert.equal(renderer.root.findAllByProps({"aria-label": "Metal capture"}).length, 0);
    } else {
      assert.equal(renderer.root.findByType(LayerControl).props.image, atTransition);
    }
    if (source === "live") {
      const {profileRunStarted, profileSampleRecorded} = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
      const [key] = Object.keys(store.getState().exposure.profileGates);
      await act(async () => renderer.root.findByType(LayerControl).props.onEnabledChange(true));
      await act(async () => {
        store.dispatch(setProfileCreation(true));
        store.dispatch(profileRunStarted({key, patternKey}));
        store.dispatch(profileSampleRecorded({key, sample: {...samples[0], grayLevel: 91}}));
      });
      const save = renderer.root.find(node => node.type === "button" && node.children.includes("Update"));
      assert.equal(save.props.disabled, false);
      await act(async () => save.props.onClick());
      assert.deepEqual(saved.samples.map(sample => sample.grayLevel), [91]);
      assert.equal(store.getState().exposure.profileSaving, false);
      const fetchProfile = globalThis.fetch;
      let finish;
      globalThis.fetch = () => new Promise(resolve => { finish = resolve; });
      let request;
      await act(async () => { request = save.props.onClick(); });
      assert.equal(store.getState().exposure.profileSaving, true);
      assert.equal(save.props.disabled, true);
      await act(async () => {
        finish(Response.json({error: "Save failed"}, {status: 500}));
        await request;
      });
      globalThis.fetch = fetchProfile;
      assert.equal(store.getState().exposure.profileSaving, false);
      assert.equal(save.props.disabled, false);
      assert.equal(saved.recess, undefined);
    }
    if (replay) {
      const {profileTransitionSampleKey} = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
      const controls = () => renderer.root.findByType(LayerControl).props;
      const limit = () => Object.values(store.getState().exposure.profileGates)[0].stopPass;
      assert.equal(controls().enabled, false);
      assert.equal(limit(), 2);
      await act(async () => controls().onEnabledChange(true));
      assert.equal(controls().passes, null, "an unknown hardware mode cannot use PNG frame counts");
      assert.equal(controls().dose, null);
      await act(async () => store.dispatch({type: "status/defaults/fulfilled",
        payload: {is_production: false, raster: {}, vector: {}}}));
      assert.equal(controls().passes, 2);
      assert.equal(limit(), 4);
      await act(async () => controls().onPercentChange(25));
      assert.equal(limit(), 3);
      await act(async () => controls().onReset());
      assert.equal(limit(), 2);
      await act(async () => controls().onEnabledChange(true));
      await act(async () => controls().onPercentChange(45));
      const save = renderer.root.find(node => node.type === "button" && node.children.includes("Save"));
      assert.equal(save.props.disabled, false);
      await act(async () => save.props.onClick());
      assert.deepEqual(saved.recess, {target: profileTransitionSampleKey(samples[2]), percent: 45, passes: null, enabled: true});
      assert.equal(saved.controller.tolerance, 0.35, "legacy settings stay separate");
      assert.equal(controls().passes, 2);
      assert.equal(limit(), 4);
      await act(async () => target.props.onChange({target: {value: ""}}));
      assert.equal(limit(), undefined);
      await act(async () => target.props.onChange({target: {value: "0"}}));
      assert.equal(target.props.value, 0, "a saved recess restores the same boundary after saving");
    }
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
});
