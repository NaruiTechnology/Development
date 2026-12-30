// Runs random profiles through the real TypeScript parser and the Lean model.
// Usage (from ionbeam-web/frontend): node --test ../verification/layer-parser/conformance.test.mjs
// Needs `lean` on PATH, or set LEAN=/path/to/lean.
import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {loadParser} from "./loadParser.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));

test("Lean model matches the TypeScript layer parser", async () => {
  const {vite, profile, layer} = await loadParser();
  const out = mkdtempSync(join(tmpdir(), "layer-parser-"));
  try {
    let seed = 2026;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const pick = list => list[Math.floor(random() * list.length)];
    const frame = () => {
      const base = {grayLevel: 80, contrastJump: null, referenceRelativeGray: null, referenceThreshold: null, regions: []};
      if (random() < 0.12) return base; // unmeasured
      const [floor, peak] = pick([[40, 90], [73, 87], [50, 55], [73, 81]]);
      return {...base, structure: {floor, peak, brightFraction: pick([0.5, 0.5, 0.5, 0.05]),
        stripeX: pick([0, 0, 3, 5, 6]), stripeY: pick([0, 0, 3, 5, 6])}};
    };
    const cases = Array.from({length: 20000}, () =>
      Array.from({length: Math.floor(random() * 16)}, (_, pass) => ({pass, estimatedDepthNM: null, ...frame()})));
    const ratio = process.env.PROFILE_RATIO ? Number(process.env.PROFILE_RATIO) : profile.DEFAULT_METAL_RATIO;
    const startLayer = process.env.PROFILE_START_LAYER === "Oxide" ? "Oxide" : "Metal";
    assert.ok(Number.isFinite(ratio) && ratio > 0);
    if (process.env.PROFILE_JSON) {
      const rows = JSON.parse(readFileSync(process.env.PROFILE_JSON, "utf8"));
      for (const row of rows) cases.push(row.document.samples);
      console.log(`# included ${rows.length} saved profiles`);
    }
    // Abstract each frame with the parser's own functions.
    const encode = samples => `${startLayer === "Metal" ? "M" : "O"} ` + samples.map((sample, i) => {
      if (!profile.profileMetalContrast(sample, ratio)) return "-";
      const bright = profile.profileMetalContrast(sample, ratio).metalLike ? 1 : 0;
      // For a two-frame series, the first frame's stripeAxis is the shared pair.
      const pair = profile.profileMetalEvidenceSeries(samples.slice(i, i + 2))[0].stripeAxis;
      return bright + (pair ? pair.toLowerCase() : "n");
    }).join(" ");
    const actual = cases.map(samples => {
      const evidence = profile.profileMetalEvidenceSeries(samples, ratio);
      const layers = layer.profileLayerTypes(evidence, startLayer);
      const numbers = layer.profileMetalNumbers(layers, 8, evidence);
      return layers.map(l => l[0]).join("") + " " + Array.from(numbers, n => n ?? ".").join(",");
    });
    const env = {...process.env, LEAN_PATH: out};
    const lean = process.env.LEAN ?? "lean";
    execFileSync(lean, ["LayerParser.lean", "-o", join(out, "LayerParser.olean")], {cwd: here, env});
    const model = execFileSync(lean, ["--run", "Conformance.lean"], {cwd: here, env,
      input: cases.map(encode).join("\n") + "\n", maxBuffer: 1 << 26}).toString().split("\n").slice(0, cases.length);
    assert.equal(model.length, cases.length);
    actual.forEach((value, i) => assert.equal(model[i], value, `case ${i}: ${encode(cases[i])}`));
    const seen = actual.map(v => v.split(" ")[0]).join("");
    for (const label of "ODMV") assert.ok(seen.includes(label), `no ${label} exercised`);
    console.log(`# ${cases.length} profiles, ${seen.length} frames agree`);
  } finally {
    rmSync(out, {recursive: true, force: true});
    await vite.close();
  }
});
