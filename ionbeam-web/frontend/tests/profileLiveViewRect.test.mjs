import test from "node:test";
import assert from "node:assert/strict";
import { profileLiveViewRect } from "../.test-dist/lib/roiGeometry.js";

const roi = { x_origin: 0, x_end: 100, y_origin: 0, y_end: 100, imageDataUrl: null, imageBounds: null,
  viewport_x_start: 0, viewport_x_end: 640, viewport_y_start: 0, viewport_y_end: 640,
  calibration_viewport_x_start: 0, calibration_viewport_x_end: 640, calibration_viewport_y_start: 0, calibration_viewport_y_end: 640 };
const bounds = (size, x = 20, y = 30) => ({ x_start: x, x_end: x + size, y_start: y, y_end: y + size });
const inside = rect => rect.left >= -1e-9 && rect.top >= -1e-9 && rect.left + rect.width <= 640 + 1e-9 && rect.top + rect.height <= 640 + 1e-9;

test("a saved LiveView capture follows the Patterns Zoom like the live window", () => {
  const one = profileLiveViewRect(roi, bounds(10), 1, false);
  const two = profileLiveViewRect(roi, bounds(10), 2, false);
  const three = profileLiveViewRect(roi, bounds(10), 3, false);
  assert.ok(Math.abs(one.width - 64) < 1e-9);
  assert.ok(Math.abs(two.width - 128) < 1e-9 && Math.abs(two.height - 128) < 1e-9);
  assert.ok(Math.abs(three.width - 192) < 1e-9);
  for (const rect of [one, two, three]) assert.ok(inside(rect));
});

test("simulation shrinks an oversized capture by 0.5x, 0.25x, ... until it fits; hardware clamps to the field", () => {
  const sim = profileLiveViewRect(roi, bounds(300, 0, 0), 2, true);
  assert.ok(Math.abs(sim.width - 75 * 6.4) < 1e-9, "600 -> 0.125x -> 75 um");
  assert.ok(inside(sim));
  const hardware = profileLiveViewRect(roi, bounds(300, 0, 0), 2, false);
  assert.ok(Math.abs(hardware.width - 640) < 1e-9);
  const far = profileLiveViewRect(roi, bounds(20, 500, -400), 2, true);
  assert.ok(inside(far));
});

test("captures without coordinates are shown only in simulation", () => {
  assert.equal(profileLiveViewRect(roi, null, 2, false), null);
  const rect = profileLiveViewRect(roi, null, 2, true);
  assert.ok(inside(rect) && rect.width > 0);
});
