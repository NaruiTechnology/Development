import assert from "node:assert/strict";
import test from "node:test";
import { parseProfileDocument } from "../src/profileHistoryRoutes";

const contrast = { referenceRelativeGray: -3, contrastJump: 1.5, referenceThreshold: 4 };
const sample = (replayIndex: number, extra: Record<string, unknown> = {}) => ({
  image: `${replayIndex + 1}.png`, replayIndex, recordedDepthNM: null, grayLevel: 63, ...contrast, regions: [], ...extra,
});

test("saved plots keep the signal-window structure used for metal-like contrast", () => {
  const structure = { floor: 49, peak: 88, brightFraction: 0.39 };
  const {samples} = parseProfileDocument({samples: [sample(0), sample(1, { structure, ignored: true })]});
  assert.equal("structure" in samples[0], false, "plots saved earlier stay valid without structure");
  assert.deepEqual((samples[1] as {structure: unknown}).structure, structure);
  assert.equal("ignored" in samples[1], false);
});

test("saved plots reject malformed structure", () => {
  for (const structure of [{ floor: 49, peak: 300, brightFraction: 0.4 }, { floor: -1, peak: 88, brightFraction: 0.4 },
    { floor: 49, peak: 88, brightFraction: 1.2 }, { floor: 49, peak: 88 }, { floor: "49", peak: 88, brightFraction: 0.4 },
    { floor: 88, peak: 49, brightFraction: 0.4 }, [], 7]) {
    assert.throws(() => parseProfileDocument({samples: [sample(0, { structure })]}), /Invalid pattern grayscale profile data/);
  }
});
