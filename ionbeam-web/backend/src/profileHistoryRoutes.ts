import type {Express, Request, RequestHandler, Response} from "express";
import {queryAdminStoredStrict} from "./adminDbRepository";
import {ConfigError} from "./configManager";

type Fields = Record<string, unknown>;

function object(value: unknown): Fields {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalidDocument();
  return value as Fields;
}

function invalidDocument(): never {
  throw new ConfigError("Invalid pattern grayscale profile data.", 422);
}

function measurement(value: unknown, minimum = -Infinity, maximum = Infinity): number | null {
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < minimum || value > maximum) invalidDocument();
  return value;
}

function contrast(value: unknown) {
  const fields = object(value);
  return {
    referenceRelativeGray: measurement(fields.referenceRelativeGray),
    contrastJump: measurement(fields.contrastJump),
    referenceThreshold: measurement(fields.referenceThreshold, 1),
  };
}

export function parseProfileDocument(value: unknown) {
  const {samples, replayDepth} = object(value);
  if (!Array.isArray(samples) || samples.length === 0) invalidDocument();
  const replay = "image" in object(samples[0]);
  let lastIndex = -1;
  const normalized = samples.map(value => {
    const fields = object(value);
    const {image, pass, replayIndex, regions, alignmentUnavailable, technologyNodeNM} = fields;
    const index = replay ? replayIndex : pass;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index <= lastIndex ||
      !Array.isArray(regions) || (regions.length !== 0 && regions.length !== 8)) invalidDocument();
    lastIndex = index;
    const sample = {...contrast(fields), grayLevel: measurement(fields.grayLevel, 0, 255),
      regions: regions.map(contrast), ...(alignmentUnavailable === true ? {alignmentUnavailable: true} : {})};
    if (replay) {
      if (typeof image !== "string" || !/^[^/\\]{1,240}\.png$/i.test(image)) invalidDocument();
      return {...sample, image, replayIndex: index, recordedDepthNM: measurement(fields.recordedDepthNM, 0),
        ...(technologyNodeNM == null ? {} : {technologyNodeNM: measurement(technologyNodeNM, Number.MIN_VALUE)})};
    }
    return {...sample, pass: index, estimatedDepthNM: measurement(fields.estimatedDepthNM, 0)};
  });
  if (replayDepth === undefined) return {samples: normalized};
  const {first, step} = object(replayDepth);
  if (!replay || typeof first !== "string" || typeof step !== "string" || first.length > 32 || step.length > 32 ||
    (first !== "" && (!Number.isFinite(Number(first)) || Number(first) < 0)) ||
    (step !== "" && !Number.isFinite(Number(step)))) invalidDocument();
  return {samples: normalized, replayDepth: {first, step}};
}

function profileScope(req: Request) {
  const {equipmentId, patternKey, region} = req.query;
  const equipment = typeof equipmentId === "string" && /^\d+$/.test(equipmentId) ? Number(equipmentId) : NaN;
  if (typeof region !== "string" || region.length > 50 || !region.trim())
    throw new ConfigError("Select a valid SCAN region.", 400);
  if (!Number.isSafeInteger(equipment) || equipment < 1 || equipment > 2147483647 ||
    typeof patternKey !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,99}(?:~[1-9]\d*)?$/.test(patternKey))
    throw new ConfigError("Invalid equipment or pattern key.", 400);
  return {equipment, patternKey, region};
}

const path = "/api/processing/profile-history";
// Some deployed profile tables were created with region as JSONB, while the
// repository schema declares varchar(50). Normalize either representation to
// a plain region name for matching (including the older {region: ...} shape).
const normalizedRegion = `COALESCE(to_jsonb(region)->>'region', to_jsonb(region)#>>'{}', to_jsonb(region)::text)`;
const filter = `equipment_id = (p->>'equipment')::integer AND ${normalizedRegion} = p->>'region' AND pattern_key = p->>'patternKey'
  AND CASE WHEN jsonb_typeof(document->'samples') = 'array'
    THEN jsonb_array_length(document->'samples') > 0 ELSE false END`;
export const LOAD_PROFILE_SQL = `SELECT document FROM ionbeam_asset.pattern_gray_profile, (SELECT $$payload$$ AS p) input
  WHERE ${filter};`;
const PROFILE_AVAILABLE_SQL = `SELECT EXISTS (
  SELECT 1 FROM ionbeam_asset.pattern_gray_profile, (SELECT $$payload$$ AS p) input
  WHERE ${filter}
);`;
export const SAVE_PROFILE_SQL = `WITH input AS (SELECT $$payload$$ AS p), saved AS (
  INSERT INTO ionbeam_asset.pattern_gray_profile (equipment_id, region, pattern_key, document)
  SELECT (row_value).equipment_id, (row_value).region, (row_value).pattern_key, (row_value).document
  FROM (SELECT jsonb_populate_record(NULL::ionbeam_asset.pattern_gray_profile,
    jsonb_build_object('equipment_id', (p->>'equipment')::integer, 'region', p->>'region',
      'pattern_key', p->>'patternKey', 'document', p->'document')) AS row_value
    FROM input) typed
  WHERE EXISTS (SELECT 1 FROM ionbeam_asset.equipment
    WHERE id = (row_value).equipment_id AND site = COALESCE(
      to_jsonb((row_value).region)->>'region', to_jsonb((row_value).region)#>>'{}',
      to_jsonb((row_value).region)::text))
  ON CONFLICT (equipment_id, region, pattern_key) DO UPDATE
    SET document = EXCLUDED.document, updated_at = now()
  RETURNING 1
) SELECT count(*) FROM saved;`;

export function registerProfileHistoryRoutes(app: Express, authorize: RequestHandler,
  sendError: (res: Response, error: unknown) => void) {
  app.get(path, authorize, async (req, res) => {
    try {
      const scope = profileScope(req);
      if (req.query.available === "1") {
        const result = await queryAdminStoredStrict(PROFILE_AVAILABLE_SQL, scope);
        res.set("Cache-Control", "no-store").json({available: result === "t"});
        return;
      }
      const result = await queryAdminStoredStrict(LOAD_PROFILE_SQL, scope);
      res.set("Cache-Control", "no-store").json({document: result ? JSON.parse(result) : null});
    } catch (error) { sendError(res, error); }
  });
  app.put(path, authorize, async (req, res) => {
    try {
      const scope = profileScope(req);
      const document = parseProfileDocument(req.body);
      const result = await queryAdminStoredStrict(SAVE_PROFILE_SQL, {...scope, document});
      if (result !== "1") throw new ConfigError("Equipment was not found in the selected region.", 404);
      res.sendStatus(204);
    } catch (error) { sendError(res, error); }
  });
}
