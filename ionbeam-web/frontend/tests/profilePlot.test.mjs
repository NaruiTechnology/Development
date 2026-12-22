import test from "node:test";
import assert from "node:assert/strict";
import { configureStore } from "@reduxjs/toolkit";
import React from "react";
import { Provider } from "react-redux";
import { act, create } from "react-test-renderer";
import { createServer } from "vite";

test("Plot drag browses history, and deletion preserves live data", async () => {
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
  const events = new EventTarget();
  globalThis.window = {
    location: { hostname: "example.test", protocol: "http:", host: "example.test" },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem() {} },
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events),
    dispatchEvent: events.dispatchEvent.bind(events),
  };
  const history = Array.from({length: 300}, (_, pass) => ({...samples[Math.max(0, pass - 297)], pass, cumulativeDose: pass, contrastJump: pass === 298 ? 40 : 0, referenceRelativeGray: pass >= 298 ? 40 : 0}));
  globalThis.fetch = async input => String(input).includes("/api/processing/profile-history?")
    ? Response.json({ document: { samples: history } })
    : Response.json({ patterns: [] });
  const vite = await createServer({
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: "custom",
  });
  let renderer;
  try {
    const { store: original } = await vite.ssrLoadModule("/src/store/index.ts");
    const { ProfileComparisonChart } = await vite.ssrLoadModule("/src/components/ProfileComparisonChart.tsx");
    const { profileSeriesKey } = await vite.ssrLoadModule("/src/lib/profileScope.ts");
    const { profileRunStarted, profileSampleRecorded, default: exposure } = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    const state = original.getState();
    const processing = {...state.processing, instances: {profile: {typeKey: "profile", technicalNode: "48nm"}}};
    const store = configureStore({middleware: getDefault => getDefault({serializableCheck: false}), reducer: (prev = {...state, processing}, action) =>
      ({...prev, exposure: exposure(prev.exposure, action)})});
    await act(async () => {
      renderer = create(React.createElement(Provider, {store}, React.createElement(ProfileComparisonChart, {patternKey: "profile"})));
    });
    const flushPlot = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    await flushPlot();
    const chart = renderer.root.findByProps({className: "profile-gray__plot"});
    const svg = () => renderer.root.find(node => node.type === "svg" && !!node.props.onLostPointerCapture);
    const drag = {pointerType: "mouse", button: 0, buttons: 1, pointerId: 3, clientX: 100,
      currentTarget: {getScreenCTM: () => ({a: 1}), setPointerCapture() {}}, preventDefault() {}};
    const lastPass = () => renderer.root.findByProps({className: "profile-gray__last-sample"}).children.join("");
    const latest = lastPass();
    assert.ok(latest.includes("299"));
    assert.ok(!renderer.root.findAllByType("button").some(button =>
      ["Earlier frames", "Later frames"].includes(button.children.join(""))));
    await act(async () => svg().props.onPointerDown(drag));
    await act(async () => svg().props.onPointerMove({...drag, clientX: 300}));
    assert.notEqual(lastPass(), latest);
    await act(async () => svg().props.onPointerMove(drag));
    assert.equal(lastPass(), latest);
    await act(async () => svg().props.onLostPointerCapture());
    await flushPlot();
    const cursor = () => renderer.root.findByProps({className: "profile-gray__cursor"}).props;
    const pointer = {...drag, clientX: 276, stopPropagation() {}, currentTarget: {...drag.currentTarget, focus() {},
      ownerSVGElement: {getScreenCTM: () => ({a: 1, e: 0})}}};
    await act(async () => cursor().onPointerDown(pointer));
    await act(async () => cursor().onPointerMove({...pointer, clientX: 236}));
    assert.notEqual(lastPass(), latest, "dragging inside the plot reveals earlier history");
    await act(async () => cursor().onPointerMove({...pointer, clientX: 260}));
    await flushPlot();
    const inside = cursor()["data-frame"];
    await act(async () => cursor().onPointerMove({...pointer, clientX: 268}));
    await flushPlot();
    assert.ok(cursor()["data-frame"] - inside > 4, "plot follows rightward movement before the edge");
    const hold = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 130)); });
    await act(async () => cursor().onPointerMove({...pointer, clientX: 0}));
    await flushPlot();
    const edgeFrame = cursor()["data-frame"];
    await hold();
    await flushPlot();
    assert.notEqual(lastPass(), latest);
    assert.ok(cursor()["data-frame"] < edgeFrame, "holding at the left edge continues scrolling");
    await act(async () => cursor().onPointerUp(pointer));
    await act(async () => cursor().onPointerDown({...pointer, clientX: 42}));
    await act(async () => cursor().onPointerMove({...pointer, clientX: 279}));
    await flushPlot();
    const rightFrame = cursor()["data-frame"];
    await hold();
    await flushPlot();
    assert.ok(cursor()["data-frame"] > rightFrame);
    await act(async () => cursor().onPointerUp(pointer));
    await flushPlot();
    const released = cursor()["data-frame"];
    await hold();
    assert.equal(cursor()["data-frame"], released);
    await act(async () => svg().props.onPointerDown(drag));
    await act(async () => svg().props.onPointerMove({...drag, clientX: -1000}));
    await act(async () => svg().props.onLostPointerCapture());
    assert.equal(lastPass(), latest);
    await flushPlot();
    const key = profileSeriesKey("profile", "48nm");
    await act(async () => {
      store.dispatch(profileRunStarted({ key, patternKey: "profile" }));
      for (const sample of samples) store.dispatch(profileSampleRecorded({ key, sample }));
    });
    const { profileAdminApi } = await vite.ssrLoadModule("/src/lib/profileAdminApi.ts");
    const target = {region: "Test region", equipmentId: 7, technologyNode: "48nm", revision: "1"};
    const savedMarkers = () => chart.findAllByProps({className: "profile-gray__marker profile-gray__saved-marker"}).length;
    await act(async () => profileAdminApi.remove({...target, equipmentId: 8}));
    await flushPlot();
    assert.equal(savedMarkers(), 1);
    await act(async () => profileAdminApi.remove(target));
    await flushPlot();
    assert.equal(savedMarkers(), 0);
    assert.equal(chart.findAllByProps({className: "profile-gray__marker"}).length, 1, "live samples survive deletion");
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
});
