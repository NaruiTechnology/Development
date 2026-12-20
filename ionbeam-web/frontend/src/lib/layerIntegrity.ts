import { LayerType, layerRuns } from "./layerType";

type Status = "PASS" | "FAIL" | "UNKNOWN";
type Fields = Record<string, unknown>;
const regions = ["analog", "rf", "inductor", "esd", "seal_ring"];
const fields = (v: unknown): Fields => v && typeof v === "object" && !Array.isArray(v) ? v as Fields : {};
const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
const plane = (v: unknown): v is number => positive(v) && Number.isSafeInteger(v);
const ratio = (v: unknown): v is number => typeof v === "number" && v >= 0 && v <= 1;
const result = (v: unknown): Status => v === true ? "PASS" : v === false ? "FAIL" : "UNKNOWN";
const combine = (values: Status[]): Status => values.includes("FAIL") ? "FAIL" :
  values.length && values.every(v => v === "PASS") ? "PASS" : "UNKNOWN";

// Keep measured connectivity independent of the sequential numbers inferred from images.
export function layerIntegrity(layers: LayerType[], numbers: (number | undefined)[], node: string | null,
  input: string) {
  const checks: Record<string, Status> = {};
  const runs = layerRuns(layers);
  const dummy: Fields = {}, vias: Fields = {};
  const parents: (number | undefined)[] = [];
  let upper: number | undefined;
  let seenMetal = false, viaCount = 0;
  const links: {key: string; upper?: number; lower?: number}[] = [];
  const fill: {key: string; parent?: number; stacked: boolean}[] = [];
  const lowerPlanes = new Map<number, number | undefined>();
  let next: number | undefined;
  for (let i = layers.length - 1; i >= 0; i--) {
    if (layers[i] === LayerType.Metal) next = numbers[i];
    if (layers[i] === LayerType.Via) {
      lowerPlanes.set(i, next);
      next = undefined;
    }
    if (layers[i] === LayerType.DummyM) parents[i] = next;
  }
  runs.forEach((run, r) => {
    const key = String(run.first + 1);
    if (run.layer === LayerType.DummyM) {
      // Dummy fill is co-planar with the metal it fills. Directly between two metal runs it reads as an
      // extra vertical layer, which a stack must not contain unless the fill is typed with its plane.
      const stacked = runs[r - 1]?.layer === LayerType.Metal && runs[r + 1]?.layer === LayerType.Metal;
      fill.push({key, parent: parents[run.first], stacked});
      dummy[key] = {derived: null, plane: null};
    }
    if (run.layer === LayerType.Via) {
      viaCount++;
      const lower = lowerPlanes.get(run.last);
      links.push({key, upper, lower});
      vias[key] = {upper: null, lower: null, connected: null};
    }
    if (run.layer !== LayerType.Metal) return;
    for (let i = run.first; i <= run.last; i++) {
      const n = numbers[i];
      if (i > run.first && n === numbers[i - 1]) continue;
      if (seenMetal && !viaCount) checks[`M${upper ?? "?"} → M${n ?? "?"} · Via`] = "UNKNOWN";
      if (!plane(n)) checks[`Metal #${i + 1}`] = "UNKNOWN";
      upper = n;
      seenMetal = true;
      viaCount = 0;
    }
  });
  if (!links.length) checks.Via = "UNKNOWN";
  const template = {node, corner: "", vias, dummy,
    keepout_overlap: Object.fromEntries(regions.map(k => [k, null])),
    pdk_bindings: {pitch_nm: null, min_width_nm: null, min_space_nm: null, mask_phases: 1,
      density_window_um: null, density_bounds: [null, null], max_coupling_cap_ratio: null},
    measured: {pitch_nm: null, min_width_nm: null, min_space_nm: null, mask_phases: null,
      mask_compatible: null, density_window_um: null, density_bounds: [null, null], max_coupling_cap_ratio: null}};
  // Illustrative values that show the expected shape and units. The corner says EXAMPLE so it cannot pass for evidence.
  const example = {...template, corner: "EXAMPLE-replace-every-value",
    vias: Object.fromEntries(links.map(({key, upper, lower}) => [key, {upper: upper ?? null, lower: lower ?? null, connected: true}])),
    dummy: Object.fromEntries(fill.map(({key, parent, stacked}) =>
      [key, stacked ? {derived: null, plane: parent ?? null} : {derived: true, plane: null}])),
    keepout_overlap: Object.fromEntries(regions.map(k => [k, false])),
    pdk_bindings: {pitch_nm: 80, min_width_nm: 40, min_space_nm: 40, mask_phases: 1,
      density_window_um: 50, density_bounds: [0.2, 0.8], max_coupling_cap_ratio: 0.3},
    measured: {pitch_nm: 80, min_width_nm: 42, min_space_nm: 41, mask_phases: 1, mask_compatible: true,
      density_window_um: 50, density_bounds: [0.3, 0.6], max_coupling_cap_ratio: 0.2}};
  let data: Fields = {};
  try { data = fields(JSON.parse(input || "{}")); } catch { checks.JSON = "FAIL"; }
  // Measurements can be edited before the process corner is known.
  const canConfirm = !!input.trim() && checks.JSON !== "FAIL" &&
    JSON.stringify(data) !== JSON.stringify(template) && JSON.stringify(data) !== JSON.stringify(example);
  const corner = typeof data.corner === "string" ? data.corner : "";
  const preview = /^EXAMPLE/i.test(corner.trim());
  const scopeIssue = !node || data.node !== node ? "techCal.nodeMismatch" as const
    : preview ? "techCal.preview" as const
    : !corner.trim() || corner !== corner.trim() || corner.length > 128 ? "techCal.invalid" as const
    : null;
  checks["node / corner"] = data.node && data.node !== node ? "FAIL" : scopeIssue ? "UNKNOWN" : "PASS";
  // Show individual checks for the example without certifying its placeholder corner.
  if (scopeIssue && scopeIssue !== "techCal.preview") data = {};
  for (const {key, upper, lower} of links) {
    const v = fields(fields(data.vias)[key]);
    const endpoints = plane(v.upper) && plane(v.lower);
    const mismatch = endpoints && (Number(v.upper) !== Number(v.lower) + 1 ||
      (plane(upper) && upper !== v.upper) || (plane(lower) && lower !== v.lower));
    checks[`Via #${key} · M${upper ?? "?"} → M${lower ?? "?"}`] =
      mismatch || v.connected === false ? "FAIL" : endpoints && plane(upper) && plane(lower) ? result(v.connected) : "UNKNOWN";
  }
  for (const {key, parent, stacked} of fill) {
    const d = fields(fields(data.dummy)[key]);
    // An untyped Metal → DummyM → Metal stack is rejected. Only a verified plane equal to the parent allows it.
    checks[`DummyM #${key} → M${parent ?? "?"}`] = stacked && !(plane(d.plane) && d.plane === parent) ? "FAIL" :
      !plane(parent) ? "UNKNOWN" :
      plane(d.plane) ? result(d.plane === parent) : d.plane == null && d.derived === true ? "PASS" : "UNKNOWN";
  }
  for (const region of regions) {
    const overlap = fields(data.keepout_overlap)[region];
    checks[region] = typeof overlap === "boolean" ? result(!overlap) : "UNKNOWN";
  }
  const p = fields(data.pdk_bindings), m = fields(data.measured);
  for (const key of ["pitch_nm", "min_width_nm", "min_space_nm"]) {
    const limit = p[key], measured = m[key];
    checks[key] = positive(limit) && positive(measured) ?
      result(key === "pitch_nm" ? measured === limit : measured >= limit) : "UNKNOWN";
  }
  checks.mask_phases = plane(p.mask_phases) && plane(m.mask_phases) ?
    result(p.mask_phases === m.mask_phases ? m.mask_compatible : false) : "UNKNOWN";
  const bounds = (v: unknown): v is [number, number] =>
    Array.isArray(v) && v.length === 2 && v.every(ratio) && v[0] <= v[1];
  checks.density_bounds = positive(p.density_window_um) && p.density_window_um === m.density_window_um &&
    bounds(p.density_bounds) && bounds(m.density_bounds) ?
    result(m.density_bounds[0] >= p.density_bounds[0] && m.density_bounds[1] <= p.density_bounds[1]) : "UNKNOWN";
  checks.max_coupling_cap_ratio = ratio(p.max_coupling_cap_ratio) && ratio(m.max_coupling_cap_ratio) ?
    result(m.max_coupling_cap_ratio <= p.max_coupling_cap_ratio) : "UNKNOWN";
  return {checks, status: combine(Object.values(checks)), template, example, parents, scopeIssue, corner, canConfirm};
}
