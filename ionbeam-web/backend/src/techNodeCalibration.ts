import type { Express, Request, Response } from "express";
import { ConfigError } from "./configManager";
import type { queryAdminStoredStrict } from "./adminDbRepository";

function check(ok: unknown, field: string): asserts ok {
  if (!ok) throw new ConfigError("Invalid calibration field: " + field, 400);
}

function object(value: unknown, path: string): asserts value is Record<string, unknown> {
  check(value && typeof value === "object" && !Array.isArray(value), path);
}

export function parseTechNodeCalibration(value: unknown) {
  object(value, "document");
  const {node, corner, vias, dummy} = value;
  check(typeof node === "string" && /^\d+(?:\.\d+)?nm$/.test(node), "node");
  check(typeof corner === "string" && corner.trim() && corner === corner.trim() &&
    corner.length <= 128 && !/^EXAMPLE/i.test(corner), "corner (replace example values)");
  const bool = (v: unknown) => typeof v === "boolean";
  const positive = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
  const plane = (v: unknown) => positive(v) && Number.isSafeInteger(v);
  const ratio = (v: unknown) => typeof v === "number" && v >= 0 && v <= 1;
  function fields(data: unknown, path: string, rules: Record<string, (v: unknown) => boolean>) {
    object(data, path);
    for (const [key, valid] of Object.entries(rules))
      check(data[key] === null || valid(data[key]), path + "." + key);
    check(Object.keys(data).every(k => Object.hasOwn(rules, k)), path);
  }
  object(vias, "vias");
  object(dummy, "dummy");
  for (const [key, entry] of Object.entries(vias)) {
    check(/^[1-9]\d*$/.test(key), "vias." + key);
    fields(entry, "vias." + key, {upper: plane, lower: plane, connected: bool});
  }
  for (const [key, entry] of Object.entries(dummy)) {
    check(/^[1-9]\d*$/.test(key), "dummy." + key);
    fields(entry, "dummy." + key, {plane, derived: bool});
  }
  fields(value.keepout_overlap, "keepout_overlap", {analog: bool, rf: bool, inductor: bool, esd: bool, seal_ring: bool});
  const limits = {pitch_nm: positive, min_width_nm: positive, min_space_nm: positive, mask_phases: plane,
    density_window_um: positive, max_coupling_cap_ratio: ratio,
    density_bounds: (v: unknown) => Array.isArray(v) && v.length === 2 && v.every(x => x === null || ratio(x))
      && (v[0] === null || v[1] === null || v[0] <= v[1])};
  fields(value.pdk_bindings, "pdk_bindings", limits);
  fields(value.measured, "measured", {...limits, mask_compatible: bool});
  check(Object.keys(value).length === 7, "document");
  return value;
}

const table = "ionbeam_asset.tech_node_calibration";
const match = "node = p->>'node' AND corner = p->>'corner' AND revision::text = p->>'revision'";
export const calibrationSql = {
  list: `SELECT coalesce(jsonb_agg(jsonb_build_object('document',document,'revision',revision,
    'updatedAt',updated_at) ORDER BY updated_at DESC), '[]'::jsonb) FROM ${table}`,
  create: `INSERT INTO ${table}(node,corner,document)
    SELECT p->>'node',p->>'corner',p FROM (SELECT $$payload$$ AS p) i ON CONFLICT DO NOTHING RETURNING revision`,
  update: `UPDATE ${table} SET document=p->'document', revision=gen_random_uuid(), updated_at=clock_timestamp()
    FROM (SELECT $$payload$$ AS p) i WHERE ${match} RETURNING revision`,
  remove: `DELETE FROM ${table} USING (SELECT $$payload$$ AS p) i WHERE ${match} RETURNING revision`,
};

export function registerCalibrations(app: Express, query: typeof queryAdminStoredStrict,
  route: (handler: (req: Request, res: Response) => Promise<void>) => (req: Request, res: Response) => Promise<void>) {
  const base = "/api/admin/iobeam/tech-node-calibrations";
  app.get(base, route(async (_, res) => { res.json(JSON.parse(await query(calibrationSql.list))); }));
  for (const method of ["post", "put", "delete"] as const) {
    app[method](base, route(async (req, res) => {
      const {node, corner, revision, document} = req.body ?? {};
      if (method !== "post") check(typeof revision === "string" && typeof node === "string" &&
        typeof corner === "string", "record version");
      if (method !== "delete") {
        const doc = parseTechNodeCalibration(document);
        if (method === "put") check(doc.node === node && doc.corner === corner, "node / corner cannot change");
      }
      const result = method === "post" ? await query(calibrationSql.create, document) :
        await query(method === "put" ? calibrationSql.update : calibrationSql.remove, {node, corner, revision, document});
      if (!result.trim()) throw new ConfigError("Calibration already exists or changed. Refresh and try again.", 409);
      res.json({revision: result.trim()});
    }));
  }
}
