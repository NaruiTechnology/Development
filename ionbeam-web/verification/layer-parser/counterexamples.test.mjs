// The cases of Counterexamples.lean, replayed through the real TypeScript with concrete measurements.
import test from "node:test";
import assert from "node:assert/strict";
import {loadParser} from "./loadParser.mjs";

const CASES = [
  ["F1", "D B Sx D D", "OMMMO"],
  ["F2", "D G Sx Bx B B", "OOMMMM"],
  ["F3", "B B D", "DDO"],
  ["F4", "B B B D B D B B B", "MMMVDVMMM"],
  ["leading gap", "G B G B", "ODDD"],
  ["confirmation across missing measurement", "G B G B B", "OMMMM"],
  ["gap after provisional signal", "B B B D B G D B B B", "MMMVDVVMMM"],
  ["stripe-only onset", "B B B D Sx D", "MMMOMM"],
  ["before confirmation", "B B B D B B", "MMMODD"],
  ["after confirmation", "B B B D B B B", "MMMVMMM"],
];

test("regression cases pass on the TypeScript parser", async () => {
  const {vite, profile, layer} = await loadParser();
  try {
    for (const [name, spec, expected] of CASES) {
      const tokens = spec.split(" ");
      const samples = tokens.map((token, pass) => {
        const base = {pass, estimatedDepthNM: null, grayLevel: 80, contrastJump: null,
          referenceRelativeGray: null, referenceThreshold: null, regions: []};
        if (token === "G") return base;
        const bright = token.startsWith("B");
        // A stripe frame and its partner both carry the shared stripes.
        const stripes = token.endsWith("x") || (tokens[pass - 1]?.endsWith("x") ?? false);
        const [floor, peak] = bright ? [40, 90] : stripes ? [73, 81] : [50, 55];
        return {...base, structure: {floor, peak, brightFraction: 0.5, stripeX: stripes ? 6 : 0, stripeY: 0}};
      });
      const labels = layer.profileLayerTypes(profile.profileMetalEvidenceSeries(samples));
      assert.equal(labels.map(label => label[0]).join(""), expected, name);
    }
  } finally {
    await vite.close();
  }
});
