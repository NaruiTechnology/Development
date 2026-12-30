// Runs the real layer parser over exported profiles and explains each result.
// Usage (from ionbeam-web/frontend):
//   node ../verification/layer-parser/check-profiles.mjs profiles.json [--ratio 1.47]
// --ratio: weakest metal brightness in your Materials table (the app uses it; default 1.47).
import {readFileSync} from "node:fs";
import {loadParser} from "./loadParser.mjs";

const args = process.argv.slice(2);
const at = args.indexOf("--ratio");
const ratio = at < 0 ? undefined : Number(args.splice(at, 2)[1]);
const layerAt = args.indexOf("--start-layer");
const startLayer = layerAt < 0 ? "Auto" : args.splice(layerAt, 2)[1];
if (!args[0] || (at >= 0 && !(ratio > 0)) || !["Auto", "Metal", "Oxide"].includes(startLayer)) {
  console.error("usage: check-profiles.mjs profiles.json [--ratio N] [--start-layer Auto|Metal|Oxide]");
  process.exit(2);
}
const input = JSON.parse(readFileSync(args[0], "utf8"));
const rows = Array.isArray(input) ? input : [{equipment_id: "local file", document: input}];
const {vite, profile, layer} = await loadParser();
const span = (first, last) => first === last ? `${first + 1}` : `${first + 1}-${last + 1}`;
try {
  console.log(`${rows.length} saved profile(s)`);
  for (const row of rows) {
    const samples = row.document?.samples ?? [];
    const evidence = profile.profileMetalEvidenceSeries(samples, ratio);
    const layers = layer.profileLayerTypes(evidence, startLayer, samples);
    const runs = layer.layerRuns(layers);
    const scope = [row.equipment_id, row.region, row.technology_node].filter(Boolean).join(" / ") || "profile";
    console.log(`\n== ${scope}: ${samples.length} frames`);
    console.log("  parsed: " + runs.map(r => `${r.layer} ${span(r.first, r.last)}`).join(", "));
    const bare = samples.filter(s => !s.structure).length;
    const noStripes = samples.filter(s => s.structure && s.structure.stripeX == null).length;
    if (bare) console.log(`  note: ${bare} frame(s) have no structure data and cannot be classified`);
    if (noStripes) console.log(`  note: ${noStripes} frame(s) have no stripe data; the app may rebuild it from images, this check cannot`);
    const provisional = evidence.flatMap((e, i) =>
      e?.metalLike && (e.onset || e.previousMeasuredIndex === null) && !e.confirmed ? [i + 1] : []);
    console.log("  provisional starts: " + (provisional.join(", ") || "none"));
    const stripes = evidence.flatMap((e, i) =>
      e?.onset && e.confirmed && e.stripeAxis && !e.contrastConfirmed ? [i + 1] : []);
    if (stripes.length) console.log("  stripe onsets without confirmed brightness (no Via): " + stripes.join(", "));
    const manual = samples.flatMap((s, i) => s.materialMatches?.[0] ? [`${i + 1}=${s.materialMatches[0]}`] : []);
    if (manual.length) console.log(`  saved labels that override the parser in the UI: ${manual.join(" ")}`);
  }
} finally {
  await vite.close();
}
