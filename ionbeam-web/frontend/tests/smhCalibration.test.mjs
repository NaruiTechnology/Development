import test from "node:test";
import assert from "node:assert/strict";
import { smhIssue } from "../.test-dist/lib/smhCalibration.js";

test("SMH requires equipment, complete DAC pairs and safe plate voltages", () => {
  const s = {
    mixCoefficient: 0.5,
    generatorDacRanges: { x: [0, 16383], y: [20, 100] },
    voltageEnvelope: {
      generatorVoltsAtDacLimits: { x: [10, -10], y: [-10, 10] },
      offsetLimitsVolts: { vox: 0, voy: 0, va: 1, vb: 2 },
      masterPlateLimitVolts: 17, slavePlateLimitVolts: 34, slaveScale: -2
    }
  };
  assert.equal(smhIssue(s), "equipment");
  s.equipment_id = 1;
  assert.equal(smhIssue(s), null);
  s.voltageEnvelope.slavePlateLimitVolts = 33;
  assert.equal(smhIssue(s), "voltage");
  s.generatorDacRanges.x = [1, 1];
  assert.equal(smhIssue(s), "range");
  s.generatorDacRanges.x = [1];
  assert.equal(smhIssue(s), "incomplete");
});
