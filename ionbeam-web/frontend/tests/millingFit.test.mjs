import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import {Provider} from "react-redux";
import {act, create} from "react-test-renderer";
import {createServer} from "vite";
import {readFileSync} from "node:fs";

test("Milling proposes a centered fit and changes only the ROI on confirmation", async () => {
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    const {fitMillingRoi, millingRegistrationBounds} = await vite.ssrLoadModule("/src/lib/millingRegistration.ts");
    const field = {x_origin: 0, x_end: 20, y_origin: 0, y_end: 20};
    const roi = {cx: 5, cy: 10, radius: 4};
    const fit = fitMillingRoi(roi, field, 2, "CircleModel");
    assert.ok(Math.abs(fit.radius - 3) < 1e-8);
    assert.equal(fitMillingRoi(fit, field, 2, "CircleModel"), null);
    assert.equal(fitMillingRoi({...roi, cx: 1}, field, 2, "CircleModel"), null);
    const calibrated = {...field, scanGeometry: {enabled: true, inverse: {a: [800,-400,0,800], b:[0,0]}}};
    const ring = fitMillingRoi({cx:11, cy:10, r_outer:4, r_inner:2}, calibrated, 2, "RingModel");
    assert.ok(millingRegistrationBounds(ring, calibrated, 2));
    assert.equal(ring.r_inner * 2, ring.r_outer);
    const {getWorkspaceStore} = await vite.ssrLoadModule("/src/store/index.ts");
    const {ExposureControls} = await vite.ssrLoadModule("/src/components/ExposureControls.tsx");
    const {fetchProcessingPatterns, setPatternRoi, undoPatternRoi} = await vite.ssrLoadModule("/src/store/processingSlice.ts");
    const {setExposureMode} = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    const {updateROI} = await vite.ssrLoadModule("/src/store/scanSlice.ts");
    const store = getWorkspaceStore("processing");
    const lensLookup = JSON.parse(readFileSync(new URL("../../../GlasgowDataIO/Json/processingPatterns.json",import.meta.url))).LensLookup;
    store.dispatch({type:"status/defaults/fulfilled",payload:{is_production:false}});
    store.dispatch(fetchProcessingPatterns.fulfilled({lensLookup, patterns: [
      {key:"circle", caption:"Circle", model:"CircleModel", roi:"circle", icon:"patternCircle", parameters:[]},
    ]}, "fit"));
    store.dispatch(updateROI(field));
    store.dispatch(setExposureMode("milling"));
    store.dispatch(setPatternRoi({key:"circle", roi}));
    await act(async () => {renderer = create(React.createElement(Provider, {store},
      React.createElement(ExposureControls, {advancedMilling:true, imageAvailable:true})));});
    const button = label => renderer.root.findAllByType("button").find(b => b.children.includes(label));
    const current = () => store.getState().processing.instances.circle.roi;
    assert.deepEqual(current(), roi);
    assert.equal(button("Start").props.disabled, true);
    const before = store.getState().exposure;
    const checkbox = () => renderer.root.findAllByProps({"aria-label":"Apply smaller ROI"})[0];
    const control = checkbox();
    assert.equal(control.props.type, "checkbox");
    assert.equal(control.props.checked, false);
    assert.match(control.props["data-tooltip"], /2 µm margin.*\n8 × 8 µm → 6 × 6 µm/);
    assert.equal(control.parent.children.at(-2), control);
    assert.equal(control.parent.children.at(-1), button("Start"));
    await act(async () => control.props.onChange({currentTarget:{checked:true, blur(){}}}));
    assert.deepEqual(current(), fit);
    assert.equal(checkbox(), undefined);
    assert.equal(button("Start").props.disabled, false);
    assert.equal(store.getState().exposure.phase, before.phase);
    await act(async () => {store.dispatch(undoPatternRoi());});
    assert.deepEqual(current(), roi);
    assert.equal(checkbox().props.checked, false);
  } finally {
    await act(async () => renderer?.unmount());
    await vite.close();
  }
});
