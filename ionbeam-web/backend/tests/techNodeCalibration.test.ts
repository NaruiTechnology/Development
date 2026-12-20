import test from "node:test";
import assert from "node:assert/strict";
import { parseTechNodeCalibration } from "../src/techNodeCalibration";
import { layerIntegrity } from "../../frontend/src/lib/layerIntegrity";

test("calibration accepts the actual review template with an entered corner", () => {
  const {template, example} = layerIntegrity([], [], "45nm", "");
  const doc = {...template, corner: "TT", vias: {"7": {upper: 8, lower: 7, connected: true}}};
  assert.deepEqual(parseTechNodeCalibration(doc), doc);
  assert.throws(() => parseTechNodeCalibration(template), /corner/);
  assert.throws(() => parseTechNodeCalibration(example), /corner/);
  assert.throws(() => parseTechNodeCalibration({...doc, vias: {"7": {upper: "8", lower: 7, connected: true}}}), /upper/);
  assert.throws(() => parseTechNodeCalibration({...doc, measured: {...doc.measured, density_bounds: [0, 2]}}), /density_bounds/);
});
