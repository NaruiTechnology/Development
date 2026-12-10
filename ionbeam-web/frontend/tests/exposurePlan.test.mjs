import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseLensLookup, lookupSpotSize } from "../.test-dist/lib/lensLookup.js";
import { defaultParameters, dwellMicroseconds, resolveCatalogue, US_PER_MS } from "../.test-dist/lib/processingPatterns.js";
import { pointSpacingUM, overlapPctFromSpacing, chargePerSpotNC, dosePerPass, passesForDose, doseFromDepth, depthFromDose,
  latticeSpec, latticeCells, countSpots, exposureSpots, planExposure, exposureVectorPoints } from "../.test-dist/lib/exposurePlan.js";

const lens = parseLensLookup(JSON.parse(readFileSync(new URL("../../../GlasgowDataIO/Json/processingPatterns.json", import.meta.url))).LensLookup);
const box = { model: "SolidBoxModel", caption: "Box" };
const circle = { model: "CircleModel", caption: "Circle" };
const near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) <= e, `${a} != ${b}`);

test("all pattern dwell specs align to 0.1 ms", () => {
  const catalogue = JSON.parse(readFileSync(new URL("../../../GlasgowDataIO/Json/processingPatterns.json", import.meta.url)));
  let checked = 0;
  for (const row of catalogue.Patterns) {
    for (const [key, pattern] of Object.entries(row)) {
      const dwell = pattern.parameters?.dwell;
      if (!dwell) continue;
      assert.equal(dwell.default, 100, `${key} dwell default`);
      assert.equal(dwell.min, 100, `${key} dwell minimum`);
      assert.equal(dwell.step, 100, `${key} dwell step`);
      assert.equal(dwell.default / US_PER_MS, 0.1, `${key} dwell in ms`);
      checked++;
    }
  }
  assert.equal(checked, 9, "all catalogued pattern dwell fields");
});

test("the Solid Box defaults plan exposure with 0.1 ms dwell", async () => {
  const {preparePatternExposure} = await import("../.test-dist/lib/patternExposure.js");
  const old = {key: "solidBox", caption: "Solid Box", model: "SolidBoxModel", roi: "rect",
    parameters: Object.entries({width: 1, height: 1, dwell: 1, dose: 1, beamCurrent: 150, overlap: 50, axis: "x"})
      .map(([name, value]) => ({name, default: value}))};
  const [spec] = resolveCatalogue([old]).specs;
  const parameters = defaultParameters(spec.parameters);
  assert.deepEqual(parameters, {width: 5.70, height: 4.66, dwell: 100, dose: 7, beamCurrent: 1000, overlap: 50, axis: "x"});
  assert.equal(parameters.dwell / US_PER_MS, 0.1);
  assert.equal(dwellMicroseconds(0.500125), 500.125);
  const roi = {x_start: 0, x_end: parameters.width, y_start: 0, y_end: parameters.height};
  const result = preparePatternExposure(spec, roi, parameters, lens, {x_origin: 0, x_end: 20, y_origin: 0, y_end: 20});
  assert.equal(result.lattice.dwell, 799);
  assert.equal(result.plan.passes, passesForDose(7, dosePerPass(1000, 100, result.plan.spacingUM)));
  const custom = {...old, parameters: old.parameters.map(parameter =>
    parameter.name === "dwell" ? {...parameter, default: 4} : parameter)};
  assert.deepEqual(resolveCatalogue([custom]).specs, [custom]);
});

test("overlap and spacing follow OL = (d - s) / d from the FEI beam-overlap slide", () => {
  near(pointSpacingUM(0.035, 50), 0.0175);
  near(pointSpacingUM(0.035, 0), 0.035);      // etching / depositing
  near(pointSpacingUM(0.035, -50), 0.0525);   // large gas patterns
  near(overlapPctFromSpacing(0.035, 0.0175), 50);
  assert.throws(() => pointSpacingUM(0.035, 100));
  assert.throws(() => pointSpacingUM(0, 50));
});

test("spot size comes from the lens table by beam current, not from image pixels", () => {
  const spot = lookupSpotSize(lens, 30, 150);
  near(spot.spotSizeUM, 0.035);
  near(pointSpacingUM(spot.spotSizeUM, 50), 0.0175);
});

test("dose arithmetic: pA*us -> nC, per-pass dose, passes, depth via removal rate", () => {
  near(chargePerSpotNC(150, 1), 1.5e-7, 1e-15);
  near(dosePerPass(150, 1, 0.0175), 1.5e-7 / (0.0175 ** 2), 1e-12);
  assert.equal(passesForDose(1, dosePerPass(150, 1, 0.0175)), 2042);
  assert.equal(passesForDose(0.1, 5), 1);
  near(doseFromDepth(1, 0.15), 1 / 0.15);
  near(depthFromDose(doseFromDepth(2, 0.3), 0.3), 2);
  assert.throws(() => doseFromDepth(1, 0));
});

test("rectangle lattice has an integral number of spots, centred in cells, serpentine order", () => {
  const roi = { x_start: 0, x_end: 1, y_start: 0, y_end: 0.5 };
  const l = latticeSpec(roi, 0.25);
  assert.deepEqual([l.nx, l.ny, l.axis], [4, 2, "x"]);
  const cells = [...latticeCells(l)];
  assert.deepEqual(cells.map(c => c.join(",")), ["0,0", "1,0", "2,0", "3,0", "3,1", "2,1", "1,1", "0,1"]);
  const spots = exposureSpots(box, roi, l);
  assert.deepEqual(spots[0], [0.125, 0.125]);
  assert.deepEqual(spots[4], [0.875, 0.375]);
  // a tall rectangle scans along y
  assert.equal(latticeSpec({ x_start: 0, x_end: 0.5, y_start: 0, y_end: 1 }, 0.25).axis, "y");
  assert.equal(latticeSpec(roi, 0.25, "y").axis, "y");
});

test("count follows the true shape and is independent of any image resolution", () => {
  const disk = { cx: 0, cy: 0, radius: 1 };
  const l = latticeSpec(disk, 0.05);
  const { count, exact } = countSpots(circle, disk, l);
  assert.equal(exact, true);
  assert.ok(Math.abs(count - Math.PI / 0.05 ** 2) / (Math.PI / 0.05 ** 2) < 0.01);
  assert.equal(exposureSpots(circle, disk, l).length, count);
  const huge = latticeSpec({ x_start: 0, x_end: 1e4, y_start: 0, y_end: 1e4 }, 1);
  assert.equal(countSpots(box, { x_start: 0, x_end: 1e4, y_start: 0, y_end: 1e4 }, huge).exact, false);
});

test("exposure bounds and degenerate patterns are rejected explicitly", () => {
  const roi = { x_start: 0, x_end: 100, y_start: 0, y_end: 100 };
  assert.throws(() => exposureSpots(box, roi, latticeSpec(roi, 0.1)), /exceeds/);
  const tiny = { cx: 0, cy: 0, radius: 0.001 };
  assert.throws(() => exposureSpots(circle, tiny, { nx: 1, ny: 1, pitchX: 1, pitchY: 1, x0: 5, y0: 5, axis: "x" }), /no beam spots/);
});

test("planExposure: spot size, spacing, count, passes and beam-on time for the screenshot pattern", () => {
  const roi = { x_start: 0, x_end: 42.85, y_start: 0, y_end: 48.03 };
  const plan = planExposure(box, roi, { beamCurrentPA: 150, spotDiameterUM: 0.035, overlapPct: 50, dwellUS: 1, dose: 1 });
  near(plan.spacingUM, 0.0175, 1e-4);
  assert.ok(Math.abs(plan.count - 42.85 * 48.03 / 0.0175 ** 2) / plan.count < 1e-3);
  assert.equal(plan.passes, 2041);  // lattice pitch is adjusted to fit a whole number of spots
  assert.ok(plan.deliveredDose >= 1 && plan.deliveredDose < 1.001);
  near(plan.beamOnS, plan.count * 1e-6 * plan.passes, 1e-9);
  // explicit passes override the dose-derived value
  assert.equal(planExposure(box, roi, { beamCurrentPA: 150, spotDiameterUM: 0.035, overlapPct: 50, dwellUS: 1, dose: 1, passes: 7 }).passes, 7);
});

test("doubling beam current halves beam-on time at fixed dose; unit scale is honoured", () => {
  const roi = { x_start: 0, x_end: 4, y_start: 0, y_end: 4 };
  const a = planExposure(box, roi, { beamCurrentPA: 100, spotDiameterUM: 0.1, overlapPct: 50, dwellUS: 1, dose: 100 });
  const b = planExposure(box, roi, { beamCurrentPA: 200, spotDiameterUM: 0.1, overlapPct: 50, dwellUS: 1, dose: 100 });
  assert.equal(a.passes, 2 * b.passes);
  // the same physical area expressed in nm world units gives the same count
  const nm = planExposure(box, { x_start: 0, x_end: 4000, y_start: 0, y_end: 4000 }, { beamCurrentPA: 100, spotDiameterUM: 0.1, overlapPct: 50, dwellUS: 1, dose: 100 }, { umPerWorld: 0.001 });
  assert.equal(nm.count, a.count);
  assert.throws(() => planExposure(box, roi, { beamCurrentPA: 0, spotDiameterUM: 0.1, overlapPct: 50, dwellUS: 1, dose: 1 }));
});

test("DAC-finer-than-LSB spacing warns and merged spots keep their dwell", () => {
  const roi = { x_start: 0, x_end: 1, y_start: 0, y_end: 1 };
  const plan = planExposure(box, roi, { beamCurrentPA: 150, spotDiameterUM: 0.001, overlapPct: 50, dwellUS: 1, dose: 1 }, { fieldWidthUM: 1000 });
  assert.ok(plan.warnings.some(w => /DAC step/.test(w)));
  const pts = exposureVectorPoints([[0, 0], [0.1, 0], [10, 0]], 7, (x, y) => ({ x: Math.round(x), y }));
  assert.deepEqual(pts, [[0, 0, 15, false, 1], [10, 0, 7, false, 1]]);
  const highDwell = exposureVectorPoints([[0, 0], [0.1, 0], [0.2, 0]], 65000,
    (x, y) => ({x: Math.round(x), y}));
  assert.equal(highDwell.reduce((sum, point) => sum + point[2] + 1, 0), 3 * 65001,
    "16-bit dwell limit must not silently reduce delivered charge");
  assert.ok(highDwell.every(point => point[2] <= 65535));
});

test("TypeScript lattice matches the shared golden fixture the Python service is also tested against", () => {
  const golden = JSON.parse(readFileSync(new URL("../../../glasgow_service/tests/fixtures/lattice_golden.json", import.meta.url)));
  for (const c of golden) {
    const spec = { model: c.model, caption: c.name };
    const l = latticeSpec(c.roi, c.pitch, c.axis), spots = exposureSpots(spec, c.roi, l), e = c.expected;
    assert.deepEqual([l.nx, l.ny, l.axis, spots.length, countSpots(spec, c.roi, l).count], [e.nx, e.ny, e.axis, e.spotCount, e.count], c.name);
    near(l.pitchX, e.pitchX); near(l.pitchY, e.pitchY);
    spots.slice(0, 6).forEach((p, i) => { near(p[0], e.head[i][0]); near(p[1], e.head[i][1]); });
    spots.slice(-6).forEach((p, i) => { near(p[0], e.tail[i][0]); near(p[1], e.tail[i][1]); });
  }
});

import { buildLatticeRequest, linearDacMap } from "../.test-dist/lib/latticeRequest.js";
import { MODEL_REGISTRY, polygonScanlineContains } from "../.test-dist/lib/processingPatterns.js";

test("Free hand scanline clipping preserves corners, horizontal edges and crossing outlines", () => {
  for (const points of [
    [[0,0],[8,0],[8,6],[4,3],[0,6]],
    [[0,0],[8,6],[0,6],[8,0]],
    [[0,0],[8,0],[8,6],[8,6],[0,6]],
  ]) {
    const roi = {points};
    for (let y=0;y<=6;y+=.25) {
      const contains=polygonScanlineContains(points,y);
      for(let x=0;x<=8;x+=.25)
        assert.equal(contains(x),MODEL_REGISTRY.FreeHandModel.contains(roi,x,y), `${x},${y}`);
    }
    const lattice=latticeSpec(roi,.25);
    assert.equal(countSpots({model:"FreeHandModel"},roi,lattice).count,
      exposureSpots({model:"FreeHandModel",caption:"Free hand"},roi,lattice).length);
  }
});

test("lattice request converts pitch per axis and keeps circles round in DAC coordinates", () => {
  const map = linearDacMap({ x_origin: 0, x_end: 1000, y_origin: 0, y_end: 500 });
  const plan = { spacingUM: 0.5, passes: 3 };
  const rect = buildLatticeRequest({ x_start: 100, x_end: 200, y_start: 50, y_end: 100 }, plan, 7, map, { widthUM: 1000, heightUM: 500 });
  assert.equal(rect.shape.kind, "rect");
  near(rect.shape.x0, 1638.3); near(rect.shape.x1, 3276.6); near(rect.shape.y0, 1638.3);
  near(rect.pitch_x, 0.5 / (1000 / 16383)); near(rect.pitch_y, 0.5 / (500 / 16383));
  assert.deepEqual([rect.dwell, rect.passes, rect.axis], [7, 3, "long"]);
  const disk = buildLatticeRequest({ cx: 500, cy: 250, radius: 100 }, plan, 7, map, { widthUM: 1000, heightUM: 500 });
  assert.equal(disk.shape.kind, "ellipse");
  near(disk.shape.rx, 1638.3); near(disk.shape.ry, 1638.3);
  const ring = buildLatticeRequest({ cx: 500, cy: 250, r_inner: 50, r_outer: 100 }, plan, 7, map, { widthUM: 1000, heightUM: 500 });
  near(ring.shape.inner_rx, 819.15);
  const rotated = { linear: false, toDac: (x, y) => ({ x: x + y, y: y }) };
  assert.equal(buildLatticeRequest({ cx: 5, cy: 5, radius: 2 }, plan, 7, rotated, { widthUM: 10, heightUM: 10 }).shape.kind, "polygon");
  assert.throws(() => buildLatticeRequest({ cx: 5, cy: 5, r_inner: 1, r_outer: 2 }, plan, 7, rotated, { widthUM: 10, heightUM: 10 }), /ring/);
  assert.throws(() => buildLatticeRequest({ x_start: 0, x_end: 1, y_start: 0, y_end: 1 }, plan, 7, map, { widthUM: 0, heightUM: 5 }));
});

test("1 um deep circle in Si (Sr 0.27 um^3/nC): passes and beam-on time follow V / (Sr * I)", () => {
  const circleRoi = { cx: 0, cy: 0, radius: 9.71 };
  const sr = 0.27, depth = 1;
  const plan = planExposure(circle, circleRoi, { beamCurrentPA: 150, spotDiameterUM: 0.035, overlapPct: 50, dwellUS: 1, dose: depth / sr });
  const areaUM2 = Math.PI * 9.71 ** 2;
  const ideal = areaUM2 * depth / sr / (150 * 1e-3);  // volume / Sr = nC; nC / (pA * 1e-3 nC/(pA*s)) = s
  assert.ok(Math.abs(plan.passes - 7566) <= 30, `passes ${plan.passes}`);
  assert.ok(Math.abs(plan.beamOnS - ideal) / ideal < 0.01, `beam-on ${plan.beamOnS} s vs ideal ${ideal} s`);
});

test("Circle dose corresponding to 1 um in Si determines passes and beam-on time", async () => {
  const { preparePatternExposure } = await import("../.test-dist/lib/patternExposure.js");
  const { readFileSync } = await import("node:fs");
  const { parseLensLookup } = await import("../.test-dist/lib/lensLookup.js");
  const lens = parseLensLookup(JSON.parse(readFileSync(new URL("../../../GlasgowDataIO/Json/processingPatterns.json", import.meta.url))).LensLookup);
  const spec = { key: "circle", caption: "Circle", model: "CircleModel", roi: "circle" };
  const fov = { x_origin: 0, x_end: 326.5, y_origin: 0, y_end: 327 };
  const parameters = { axis: "x", beamCurrent: 150, radius: 9.71, depth: 1, dwell: 1, overlap: 50, removalRate: 0.27, dose: 1 / 0.27, passes: 1 };
  const { plan } = preparePatternExposure(spec, { cx: 160, cy: 160, radius: 9.71 }, parameters, lens, fov);
  const ideal = Math.PI * 9.71 ** 2 * 1 / 0.27 / (150 * 1e-3);  // s
  assert.ok(Math.abs(plan.passes - 7566) <= 30, `passes ${plan.passes}`);
  assert.ok(Math.abs(plan.beamOnS - ideal) / ideal < 0.01);
  assert.ok(Math.abs(plan.deliveredDose * 0.27 - 1) < 0.001, "delivered depth ~ requested depth");
  assert.equal(preparePatternExposure(spec, { cx: 160, cy: 160, radius: 9.71 }, { ...parameters, depth: 9 }, lens, fov).plan.passes, plan.passes);
  // a typed pass count no longer overrides the dose derivation
  assert.equal(preparePatternExposure(spec, { cx: 160, cy: 160, radius: 9.71 }, { ...parameters, passes: 5 }, lens, fov).plan.passes, plan.passes);
  assert.equal(preparePatternExposure(spec, { cx: 160, cy: 160, radius: 9.71 }, { ...parameters, removalRate: 0 }, lens, fov).plan.passes, plan.passes);
});


test("dose controls passes by default, while Sr determines estimated depth and dwell is quantized", async () => {
  const { preparePatternExposure } = await import("../.test-dist/lib/patternExposure.js");
  const { readFileSync } = await import("node:fs");
  const { parseLensLookup } = await import("../.test-dist/lib/lensLookup.js");
  const lens = parseLensLookup(JSON.parse(readFileSync(new URL("../../../GlasgowDataIO/Json/processingPatterns.json", import.meta.url))).LensLookup);
  const spec = { key: "circle", caption: "Circle", model: "CircleModel", roi: "circle" };
  const fov = { x_origin: 0, x_end: 326.5, y_origin: 0, y_end: 327 };
  const roi = { cx: 160, cy: 160, radius: 9.71 };
  const params = { axis: "x", beamCurrent: 150, depth: 1, dwell: 1, overlap: 50, removalRate: 0.27, dose: 0.01 };
  const plan = preparePatternExposure(spec, roi, params, lens, fov).plan;
  const twice = preparePatternExposure(spec, roi, {...params, dose: 0.02}, lens, fov).plan;
  assert.ok(twice.passes > plan.passes && plan.deliveredDose >= params.dose);
  assert.equal(preparePatternExposure(spec, roi, {...params, removalRate: 0.54}, lens, fov).plan.passes, plan.passes);
  assert.ok(depthFromDose(plan.deliveredDose, 0.54) > depthFromDose(plan.deliveredDose, 0.27));
  assert.ok(preparePatternExposure(spec, roi, {...params, dwell: 2}, lens, fov).plan.passes < plan.passes);
  const quantized = preparePatternExposure(spec, roi, {...params, dwell: 1.01}, lens, fov);
  const exact = preparePatternExposure(spec, roi, {...params, dwell: 1.125}, lens, fov);
  assert.equal(quantized.lattice.dwell, exact.lattice.dwell);
  assert.equal(quantized.plan.dosePerPass, exact.plan.dosePerPass);
  for (const [halfPeriod, dwell, wireDwell, effectiveUS] of [
    [3, 1, 7, 1], [3, 500, 3999, 500], [6, 1, 3, 1], [6, 1.01, 4, 1.25],
  ]) {
    const result = preparePatternExposure(spec, roi, {...params, dwell}, lens, fov, halfPeriod);
    assert.equal(result.lattice.dwell, wireDwell);
    assert.equal(result.dwellUS, effectiveUS);
    assert.ok(Math.abs(result.plan.dosePerPass - plan.dosePerPass * effectiveUS) < 1e-12);
  }
  assert.throws(() => preparePatternExposure(spec, roi, {...params, dose: 0}, lens, fov), /Dose/);
});
