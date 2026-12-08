import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { ConfigError } from "../src/configManager";
import { parseProcessingPatterns, readProcessingPatterns } from "../src/processingPatternsConfig";

const shipped = path.resolve(__dirname, "..", "..", "..", "GlasgowDataIO", "Json", "processingPatterns.json");

test("shipped file: eight active patterns in order, skipped ones dropped, no errors", () => {
  const cfg = readProcessingPatterns(shipped);
  assert.deepEqual(cfg.patterns.map((p) => p.key), ["solidBox", "openBox", "line", "stairCut", "cleaningLine", "circle", "ring", "freeHand"]);
  assert.deepEqual(cfg.errors, []);
  assert.equal(cfg.patterns.find(p => p.key === "line")?.model, "LineModel");
  assert.equal(cfg.patterns.find(p => p.key === "line")?.parameters.find(p => p.name === "lineWidth")?.default, 0.5);
  assert.equal(cfg.patterns.some(p => p.key === "polygon"), false);
  assert.equal(cfg.patterns.find((p) => p.key === "circle")?.roi, "circle");
  assert.equal(cfg.patterns.find((p) => p.key === "circle")?.model, "CircleModel");
  assert.equal(cfg.patterns.find((p) => p.key === "ring")?.roi, "ring");
  assert.equal(cfg.patterns.find((p) => p.key === "stairCut")?.parameters.find((q) => q.name === "steps")?.default, 5);
});

test("a malformed entry is reported and does not hide the others", () => {
  const cfg = parseProcessingPatterns({
    Patterns: [
      { a: { model: "SolidBoxModel", roi: "blob" } },
      { b: { model: "SolidBoxModel", parameters: { p: { type: "choice" } } } },
      { c: { model: "SolidBoxModel", parameters: { n: { type: "int", default: 7.4, min: 1, max: 5 } } } },
      { x: {}, y: {} },
      { c: { model: "SolidBoxModel" } },
    ],
  });
  assert.deepEqual(cfg.patterns.map((p) => p.key), ["c"]);
  assert.equal(cfg.patterns[0].parameters[0].default, 5);          // clamped, rounded
  assert.equal(cfg.errors.length, 4);
});

test("skip=true entries are not sent", () => {
  const cfg = parseProcessingPatterns({ Patterns: [{ a: { skip: true, model: "NopeModel" } }, { b: { model: "SolidBoxModel" } }] });
  assert.deepEqual(cfg.patterns.map((p) => p.key), ["b"]);
});

test("unusable files raise ConfigError", () => {
  assert.throws(() => parseProcessingPatterns({ nope: 1 }), ConfigError);
  assert.throws(() => readProcessingPatterns("/nonexistent/processingPatterns.json"), ConfigError);
});


test("workflow parser validates materials and preserves configured Spot steps", () => {
  const cfg = parseProcessingPatterns({
    Patterns: [],
    Materials: [{ name: "SiO2", brightness: 1 }],
    Workflows: [{ name: "Spot workflow", steps: [
      { actions: [{ mode: "scan" }] },
      { actions: [{ mode: "spot", selection: "dark", thresholdSource: "fullScaleAverage" }] },
      { actions: [{ mode: "spot", selection: "bright", thresholdSource: "selectedMaterial" }] },
      { actions: [{ mode: "spot", selection: "dark", thresholdSource: "roiAverage" }] },
    ] }],
  });
  assert.equal(cfg.materials[0].brightness, 1);
  assert.deepEqual(cfg.workflows[0].steps.map(s => s.actions[0]), [
    { caption: "Scan", mode: "scan" },
    { caption: "Spot", mode: "spot", selection: "dark", thresholdSource: "fullScaleAverage" },
    { caption: "Spot", mode: "spot", selection: "bright", thresholdSource: "selectedMaterial" },
    { caption: "Spot", mode: "spot", selection: "dark", thresholdSource: "roiAverage" },
  ]);
  assert.throws(() => parseProcessingPatterns({ Patterns: [], Materials: [{ name: "SiO2", brightness: -1 }] }), ConfigError);
  assert.throws(() => parseProcessingPatterns({ Patterns: [], Workflows: [{ name: "bad", steps: [{name: "step", actions: [{name: "spot", mode: "spot", selection: "dark", thresholdMaterial: "missing"}]}] }] }), ConfigError);
});


test("all active patterns expose bounded recipe inputs and runtime readouts", () => {
  const cfg = readProcessingPatterns(shipped);
  for (const pattern of cfg.patterns) {
    for (const name of ["beamCurrent", "depth", "dwell", "overlap"]) assert.ok(pattern.parameters.some(p => p.name === name));
    assert.equal(pattern.parameters.find(p => p.name === "beamCurrent")?.default, pattern.key === "solidBox" ? 1000 : 150);
    assert.equal(pattern.parameters.find(p => p.name === "depth")?.label, "Depth");
    assert.deepEqual(pattern.readouts?.map(p => p.source), ["elapsed", "spotCount", "centerX", "centerY"]);
  }
  const ring = cfg.patterns.find(p => p.key === "ring")!;
  assert.ok(ring.parameters.some(p => p.name === "rInner"));
  assert.ok(ring.parameters.some(p => p.name === "rOuter"));
  const invalid = parseProcessingPatterns({Patterns:[{bad:{model:"SolidBoxModel",readouts:{time:{source:"arbitrary"}}}}]});
  assert.equal(invalid.patterns.length, 0);
  assert.equal(invalid.errors.length, 1);
});


test("lens reference is exposed with source bounds and original SLF notes",()=>{
  const lookup=readProcessingPatterns(shipped).lensLookup!;
  const rows=lookup.rows as Record<string,unknown>[];
  assert.equal(rows.length,10);
  assert.equal(rows[0].beamCurrentPA,"<1");
  assert.equal(rows[7].lens1KV,"5.82*");
  assert.ok(rows.every(row => row.beamVoltageKV === 30));
  assert.equal(rows.at(-1)?.stepsBetweenApertures,3000);
  assert.throws(()=>parseProcessingPatterns({Patterns:[],LensLookup:{schemaVersion:2,rows:[]}}),ConfigError);
});
