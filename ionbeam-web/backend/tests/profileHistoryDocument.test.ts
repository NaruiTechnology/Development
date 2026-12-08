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

test("saved plots retain independent Before and After settings", () => {
  const transitionSettings = {
    "frame:1:before": {selected: false, action: "cut"},
    "frame:1:after": {selected: true, action: "link"},
  };
  const {transitionSettings: saved} = parseProfileDocument({
    samples: [sample(0), sample(1)], transitionSettings,
  });
  assert.deepEqual(saved, transitionSettings);
});

test("legacy shared settings initialize both rows, with explicit row settings taking precedence", () => {
  const shared = {selected: false, action: "link"};
  const before = {selected: true, action: "cut"};
  for (const transitionSettings of [{"frame:1": shared}, {"frame:1:before": before, "frame:1": shared}]) {
    const {transitionSettings: saved} = parseProfileDocument({samples: [sample(0), sample(1)], transitionSettings});
    assert.deepEqual(saved, {"frame:1:before": transitionSettings["frame:1:before"] ?? shared, "frame:1:after": shared});
  }
});

test("saved plots reject transition settings that do not reference samples or use supported values", () => {
  for (const transitionSettings of [
    {"frame:2:before": {selected: false, action: "link"}},
    {"frame:1:middle": {selected: true, action: "cut"}},
    {"frame:1:before": {selected: "no", action: "link"}},
    {"frame:1:after": {selected: true, action: "merge"}},
    {"frame:1": true},
    [],
  ]) {
    assert.throws(() => parseProfileDocument({
      samples: [sample(0), sample(1)], transitionSettings,
    }), /Invalid pattern grayscale profile data/);
  }
});


test("live profile records nominal dose without inventing a depth", () => {
  const live = {pass: 1, estimatedDepthNM: null, cumulativeDose: 0.025, grayLevel: 63, ...contrast, regions: []};
  const {samples} = parseProfileDocument({samples: [live]});
  assert.equal((samples[0] as {cumulativeDose: number}).cumulativeDose, 0.025);
  assert.equal((samples[0] as {estimatedDepthNM: number | null}).estimatedDepthNM, null);
  assert.throws(() => parseProfileDocument({samples: [{...live, cumulativeDose: -1}]}));
  assert.doesNotThrow(() => parseProfileDocument({samples: [{...live, cumulativeDose: undefined}]}));
});
