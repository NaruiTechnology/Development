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
  assert.equal(early.action.mode, "open", "no mask is applied before a layer boundary");
  assert.equal(early.preview.previewOnly, true);
  const first = capture(2);
  assert.equal(first.action.threshold, 110);
  assert.deepEqual(first.request.gray_level_range, [110, 255]);
  assert.equal(capture(3).action.mode, "skip");
  const grown = capture(4);
  assert.deepEqual(grown.action, {mode: "skip", threshold: 110}, "growing metal stays protected");
  assert.equal(grown.request.gray_level_skipped, true);
  assert.equal(profileBlankLookup(grown.request)(20), true, "metal is blanked");
  assert.equal(profileBlankLookup(grown.request)(100), false, "the oxide around it is milled");
  const metal = capture(1);
  assert.deepEqual(metal.action, {mode: "sputt", threshold: 110}, "receding metal is sputtered at the held split");
  assert.equal(metal.request.gray_level_skipped, false);
  assert.equal(profileBlankLookup(metal.request)(20), false);
  assert.equal(profileBlankLookup(metal.request)(100), true);
  assert.deepEqual(capture(1).action, metal.action, "an unchanged area keeps the last direction");
  assert.equal(capture(0).action.mode, "open");
  assert.equal(capture(1).action.mode, "skip");
  assert.equal(filter({alignmentUnavailable: true}, new Uint16Array(), 16, roi, strip), null);
  const stripes = createProfileGrayFilter(1.47);
  const evidence = {floor: 20, peak: 28, brightFraction: 0.25, stripeX: 6, stripeY: 0};
  const flat = {floor: 20, peak: 22, brightFraction: 0.25, stripeX: 0, stripeY: 0};
  for (const structure of [flat, flat, evidence])
    assert.equal(capture(3, 28, stripes, null, structure).action.mode, "open");
  assert.equal(capture(3, 28, stripes, null, evidence).action.mode, "skip");
  // Metal entry, a gray drop out of metal, then the next metal. Masks follow the parsing rules:
  // the drop is confirmed one capture later, which returns the run to the full pattern.
  const layered = createProfileGrayFilter(1.47);
  const metalFrame = {floor: 20, peak: 200, brightFraction: 0.25};
  const darkFrame = {floor: 20, peak: 24, brightFraction: 0.25};
  const step = (gray, jump, structure) => {
    const pixels = new Uint16Array(256).fill(raw(20));
    for (let i = 0; i < 256; i += 4) pixels[i] = raw(200);
    const sample = {pass: pass++, estimatedDepthNM: null, grayLevel: gray, referenceRelativeGray: gray,
      contrastJump: jump, referenceThreshold: 3, regions: [], structure};
    return layered(sample, pixels, 16, roi, strip).action.mode;
  };
  assert.deepEqual([
    step(80, 0, darkFrame), step(80, 0, darkFrame), step(70, 0, metalFrame), step(70, 0, metalFrame),
    step(45, -25, darkFrame), step(45, 0, darkFrame), step(45, 0, darkFrame),
    step(70, 25, metalFrame),
  ], ["open", "open", "skip", "skip", "skip", "open", "open", "skip"]);
  const live = {passComplete: true, counts: new Uint32Array(32).fill(1),
    completedMeans: Float64Array.from({length: 32}, (_, i) => raw(i % 2 ? 30 : 10))};
  assert.equal(capture(1, 42, createProfileGrayFilter(1.47), live).action.mode, "open",
    "a bright candidate inside the measured background noise is not selected");
  const noisy = capture(1, 200, createProfileGrayFilter(1.47), live);
  assert.ok(Math.abs(noisy.preview.action.threshold - 50) <= 1, "the noise floor raises the candidate split");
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
  const state = {processing:{activeKey:"profile~2",instances:{"profile~2":{typeKey:"profile",roi:{x_start:0,x_end:1,y_start:0,y_end:1}}}},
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
    else {
      send(a.rateProfilePass({pass,score:pass===1?0:5}));
      assert.equal(state.exposure.reviewPass,pass);
      send(a.continueProfileReview());
    }
    assert.equal(state.exposure.reviewPass,undefined);
    send(a.exposureResumed());
  }
  assert.deepEqual(state.exposure.ratings.map(x=>x.score),[0,5]);
  assert.equal(profileSimulation(state),true);
});
