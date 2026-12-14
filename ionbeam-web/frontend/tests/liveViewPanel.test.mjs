import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import {Provider} from "react-redux";
import {act, create} from "react-test-renderer";
import {createServer} from "vite";

test("Live View keeps zoom visible and expands independently below Image recognition", async () => {
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  let renderer;
  try {
    const {store} = await vite.ssrLoadModule("/src/store/index.ts");
    const {PatternProfilePanel} = await vite.ssrLoadModule("/src/components/PatternProfilePanel.tsx");
    const {LiveViewPanel} = await vite.ssrLoadModule("/src/components/ExposureControls.tsx");
    await act(async () => {
      renderer = create(React.createElement(Provider, {store}, React.createElement(PatternProfilePanel, {
        imageRecognition: "Recognition settings", liveViewPanel: React.createElement(LiveViewPanel, {disabled: false}),
      })));
    });
    const [recognition, live] = renderer.root.findAllByType("section");
    const toggle = live.findByProps({className: "pattern-profile-panel__recognition-toggle"});
    const sliders = () => live.findAllByProps({type: "range"});
    assert.equal(toggle.props["aria-expanded"], false);
    assert.equal(sliders().length, 0);
    const zoom = store.getState().exposure.viewZoom;
    await act(async () => live.findByProps({"aria-label": "Increase value"}).props.onClick());
    assert.equal(store.getState().exposure.viewZoom, zoom + 1);
    assert.equal(toggle.props["aria-expanded"], false);
    await act(async () => toggle.props.onClick());
    assert.equal(recognition.findByProps({className: "pattern-profile-panel__recognition-toggle"}).props["aria-expanded"], false);
    assert.ok(live.findByProps({"aria-label": "Help for LiveView gray level change promote threshold"}));
    await act(async () => sliders()[0].props.onChange({target: {value: "66"}}));
    assert.equal(store.getState().exposure.millingChangeThresholdPercent, 66);
    await act(async () => toggle.props.onClick());
    assert.equal(sliders().length, 0);
    await act(async () => toggle.props.onClick());
    assert.equal(sliders()[0].props.value, 66);
  } finally {
    await act(async () => renderer?.unmount());
    await vite.close();
  }
});
