import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "vite";
import React from "react";
import {Provider} from "react-redux";
import {renderToStaticMarkup} from "react-dom/server";

test("profile gray filtering tracks bright islands through confirmation, removal and re-entry", async t => {
  const vite = await createServer({configFile: false, server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  t.after(() => vite.close());
  const {createProfileGrayFilter, liveBackground, profileBlankLookup} = await vite.ssrLoadModule("/src/lib/grayLevelFilter/index.ts");
  const {ProfileComparison} = await vite.ssrLoadModule("/src/lib/profileGray.ts");
  const {scaleScanSample} = await vite.ssrLoadModule("/src/lib/scanSamples.ts");
  const roi = {x_start: 0, x_end: 159, y_start: 0, y_end: 159};
  const strip = {left: 0.125, right: 0.875};
  const raw = level => Math.round(level * 65532 / 255);
  const compare = new ProfileComparison(scaleScanSample);
  const filter = createProfileGrayFilter(1.47);
  let pass = 0;
  const capture = (n, gray = 200, controller = filter, live = null, structure) => {
    const pixels = new Uint16Array(256).fill(raw(20));
    for (let i = 0; i < 256; i++) {
      if (i % 16 < 2 || i % 16 >= 14) pixels[i] = raw(255); // reference strip
      else if (i % 16 - 2 < n) pixels[i] = raw(gray);
    }
    const sample = {pass: pass++, estimatedDepthNM: null, ...compare.measure(pixels, 16, 16, strip)};
    if (structure) sample.structure = structure;
    return controller(sample, pixels, 16, roi, strip, live);
  };
  assert.equal(capture(0).action.mode, "open");
  const early = capture(1);
  assert.deepEqual(early.request.gray_level_range, [32, 255]);
  assert.equal(early.request.gray_level_skipped, true);
  assert.equal(early.preview.protectedFraction, 1 / 12);
  const blank = profileBlankLookup(early.request);
  assert.equal(blank(25 + 10 * 16384), true, "a tie goes to the earlier sample");
  assert.equal(blank(26 + 10 * 16384), false);
  assert.equal(capture(2).action.mode, "skip");
  assert.equal(capture(3).action.mode, "skip");
  const metal = capture(4);
  assert.deepEqual(metal.action, {mode: "sputt", threshold: 110});
  assert.equal(metal.request.gray_level_skipped, false);
  assert.equal(profileBlankLookup(metal.request)(20), false);
  assert.equal(profileBlankLookup(metal.request)(100), true);
  assert.deepEqual(capture(1).action, metal.action, "hold the split for the last isolated metal");
  assert.equal(capture(0).action.mode, "open");
  assert.equal(capture(1).action.mode, "skip");
  assert.equal(filter({alignmentUnavailable: true}, new Uint16Array(), 16, roi, strip), null);
  const stripes = createProfileGrayFilter(1.47);
  const evidence = {floor: 20, peak: 28, brightFraction: 0.25, stripeX: 6, stripeY: 0};
  assert.equal(capture(3, 28, stripes, null, evidence).action.mode, "open");
  assert.equal(capture(3, 28, stripes, null, evidence).action.mode, "sputt");
  const falling = createProfileGrayFilter(1.47);
  assert.equal(capture(12, 200, falling).action.mode, "open");
  const holes = capture(11, 200, falling);
  assert.equal(holes.action.mode, "sputt");
  assert.equal(holes.preview.protectedFraction, 1 / 12);
  assert.equal(capture(4, 200, falling).action.mode, "sputt");
  const live = {passComplete: true, counts: new Uint32Array(32).fill(1),
    completedMeans: Float64Array.from({length: 32}, (_, i) => raw(i % 2 ? 30 : 10))};
  assert.equal(capture(1, 42, createProfileGrayFilter(1.47), live).action.mode, "open",
    "a bright candidate inside the measured background noise is not selected");
  const noisy = capture(1, 200, createProfileGrayFilter(1.47), live);
  assert.ok(Math.abs(noisy.action.threshold - 50) <= 1);
  assert.equal(liveBackground({...live, passComplete: false}, 20, 32), null);
  assert.equal(liveBackground({...live, counts: new Uint32Array(32)}, 20, 32), null);
  const {ProfileGrayPreview} = await vite.ssrLoadModule("/src/components/ProfileGrayPreview.tsx");
  const {MillingSpotChanges} = await vite.ssrLoadModule("/src/lib/millingChange.ts");
  const changes = new MillingSpotChanges();
  changes.beginPass("box", 1);
  changes.skipCoordinate();
  changes.observeCoordinate(42, 100);
  changes.completePass("box", 1);
  changes.beginPass("box", 2);
  assert.equal(changes.observeCoordinate(11, 200), -1);
  assert.equal(changes.observeCoordinate(42, 150), 50);
  const {store} = await vite.ssrLoadModule("/src/store/index.ts");
  const markup = renderToStaticMarkup(React.createElement(Provider, {store},
    React.createElement(ProfileGrayPreview, {preview: {...noisy.preview, pass: 2}})));
  assert.match(markup, /LiveView · μ 20.0 · σ 10.0/);
  assert.match(markup, /Protect/);
  assert.match(markup, /<canvas/);
});

test("Profile simulation gates the marker independently of scoring and validates each pause", async t => {
  const vite = await createServer({configFile:false, server:{middlewareMode:true,watch:null,ws:false},
    optimizeDeps:{noDiscovery:true,include:[]},appType:"custom"});
  t.after(() => vite.close());
  const {profileSimulation} = await vite.ssrLoadModule("/src/lib/profileScope.ts");
  const a = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
  const state = {processing:{activeKey:"profile~2",instances:{"profile~2":{typeKey:"profile"}}},
    status:{defaults:{is_production:false}},exposure:a.default(undefined,a.setProfileCreation(true))};
  const send = action => state.exposure = a.default(state.exposure,action);
  assert.equal(profileSimulation(state),true);
  state.status.sessionSimulation = {enabled:false};
  assert.equal(profileSimulation(state),false);
  state.status.sessionSimulation = null;
  state.status.defaults.is_production = true;
  assert.equal(profileSimulation(state),false);
  state.status.defaults.is_production = false;
  state.processing.activeKey = "box";
  assert.equal(profileSimulation(state),false);
  state.processing.activeKey = "profile~2";
  send(a.setProfileGrayFilter(true));
  send(a.setProfileTraining(true));
  send(a.exposurePreparing());
  send(a.exposurePrepared([]));
  for (const pass of [1,2,3]) {
    send(a.profileFilterPreviewed({pass,action:{mode:pass===1?"skip":"sputt",threshold:80}}));
    send(a.reviewProfilePass(pass));
    for (const score of [null,NaN,-1,1.2,6]) send(a.rateProfilePass({pass,score}));
    send(a.rateProfilePass({pass:pass-1,score:3}));
    assert.equal(state.exposure.reviewPass,pass);
    if (pass===3) send(a.setProfileTraining(false));
    else send(a.rateProfilePass({pass,score:pass===1?0:5}));
    assert.equal(state.exposure.reviewPass,undefined);
    send(a.exposureResumed());
  }
  assert.deepEqual(state.exposure.ratings.map(x=>x.score),[0,5]);
  assert.equal(profileSimulation(state),true);
});
