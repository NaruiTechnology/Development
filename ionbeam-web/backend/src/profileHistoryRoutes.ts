import type {Express, Request, RequestHandler, Response} from "express";
import {queryAdminStoredStrict} from "./adminDbRepository";
import {ConfigError} from "./configManager";

type Fields = Record<string, unknown>;
type TransitionDecision = {selected: boolean; action: "cut" | "link"};

const profilePrecision = new Intl.NumberFormat("en-US", {useGrouping: false, maximumFractionDigits: 2});

/** Round persisted profile values while retaining the shape of older documents. */
export function roundProfileDocument(value: unknown, replayDepth = false, preserveDose = false): unknown {
  if (typeof value === "number" && Number.isFinite(value)) return preserveDose ? value : Number(profilePrecision.format(value));
  if (Array.isArray(value)) return value.map(item => roundProfileDocument(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, roundProfileDocument(item, key === "replayDepth" || (replayDepth && (key === "first" || key === "step")), (key === "cumulativeDose" || key === "doseGuard" || key === "tolerance")),
    ]));
  }
  if (replayDepth && typeof value === "string" && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) {
    const original = Number(value);
    if (Number.isFinite(original)) return String(Number(profilePrecision.format(original)));
  }
  return value;
}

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

// Distribution of the signal window, used for metal-like contrast. Plots saved earlier have none.
function structure(value: unknown) {
  const fields = object(value);
  const brightFraction = measurement(fields.brightFraction, 0, 1);
  const floor = measurement(fields.floor, 0, 255);
  const peak = measurement(fields.peak, 0, 255);
  if (brightFraction === null || floor === null || peak === null || peak < floor) invalidDocument();
  return {floor, peak, brightFraction};
}

export function parseProfileDocument(value: unknown) {
  const {samples, replayDepth, transitionSettings, patternKey, controller} = object(value);
  if (patternKey !== undefined && (typeof patternKey !== "string" || !patternKey.trim() || patternKey.length > 200)) invalidDocument();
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
    const matches = fields.materialMatches;
    if (matches !== undefined && (!Array.isArray(matches) || matches.length > 100 ||
      matches.some(name => typeof name !== "string" || !name.trim() || name.length > 200))) invalidDocument();
    const sample = {...contrast(fields), ...(matches === undefined ? {} : {materialMatches: matches}), grayLevel: measurement(fields.grayLevel, 0, 255),
      regions: regions.map(contrast), ...(fields.structure == null ? {} : {structure: structure(fields.structure)}),
      ...(alignmentUnavailable === true ? {alignmentUnavailable: true} : {})};
    if (replay) {
      if (typeof image !== "string" || !/^[^/\\]{1,240}\.png$/i.test(image)) invalidDocument();
      return {...sample, image, replayIndex: index, recordedDepthNM: measurement(fields.recordedDepthNM, 0),
        ...(technologyNodeNM == null ? {} : {technologyNodeNM: measurement(technologyNodeNM, 0)})};
    }
    return {...sample, pass: index, estimatedDepthNM: measurement(fields.estimatedDepthNM, 0),
      ...(fields.cumulativeDose === undefined ? {} : {cumulativeDose: measurement(fields.cumulativeDose, 0)})};
  });
  const settings = transitionSettings === undefined ? {} : object(transitionSettings);
  const validKeys = new Set(normalized.map(sample => "image" in sample
    ? `frame:${sample.replayIndex}` : `pass:${sample.pass}`));
  const legacySettings: Record<string, TransitionDecision> = {};
  const rowSettings: Record<string, TransitionDecision> = {};
  for (const [key, value] of Object.entries(settings)) {
    const sampleKey = key.replace(/:(?:before|after)$/, "");
    if (!validKeys.has(sampleKey)) invalidDocument();
    const fields = object(value);
    if (typeof fields.selected !== "boolean" || (fields.action !== "cut" && fields.action !== "link"))
      invalidDocument();
    const decision: TransitionDecision = {selected: fields.selected, action: fields.action};
    if (sampleKey === key) {
      legacySettings[`${key}:before`] = decision;
      legacySettings[`${key}:after`] = decision;
    } else {
      rowSettings[key] = decision;
    }
  }
  const normalizedSettings = {...legacySettings, ...rowSettings};
  let normalizedController: {target: string; tolerance: number; extraPasses: number; doseGuard: number | null} | undefined;
  if (controller !== undefined) {
    const fields = object(controller);
    const {target, tolerance, extraPasses, doseGuard} = fields;
    if (typeof target !== "string" || !validKeys.has(target) || typeof tolerance !== "number" ||
        !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 1 ||
        !Number.isSafeInteger(extraPasses) || (extraPasses as number) < 0 || (extraPasses as number) > 1000 ||
        (doseGuard !== null && (typeof doseGuard !== "number" || !Number.isFinite(doseGuard) || doseGuard <= 0))) invalidDocument();
    const before = normalizedSettings[`${target}:before`];
    const after = normalizedSettings[`${target}:after`];
    if (before?.action === "link" || after?.action === "link" || after?.selected === false) invalidDocument();
    normalizedController = {target, tolerance, extraPasses: extraPasses as number, doseGuard: doseGuard as number | null};
  }
  const result = {samples: normalized, ...(normalizedController ? {controller: normalizedController} : {}), ...(patternKey === undefined ? {} : {patternKey}), ...(Object.keys(normalizedSettings).length
    ? {transitionSettings: normalizedSettings} : {})};
  if (replayDepth === undefined) return result;
  const {first, step} = object(replayDepth);
  if (!replay || typeof first !== "string" || typeof step !== "string" || first.length > 32 || step.length > 32 ||
    (first !== "" && (!Number.isFinite(Number(first)) || Number(first) < 0)) ||
    (step !== "" && !Number.isFinite(Number(step)))) invalidDocument();
  return {...result, replayDepth: {first, step}};
}

export function parseProfileScope({equipmentId, technologyNode, region}: Fields) {
  const equipment = typeof equipmentId === "number" ? equipmentId
    : typeof equipmentId === "string" && /^\d+$/.test(equipmentId) ? Number(equipmentId) : NaN;
  const node = typeof technologyNode === "string" ? technologyNode : "";
  if (typeof region !== "string" || region.length > 50 || !region.trim())
    throw new ConfigError("Select a valid SCAN region.", 400);
  if (!Number.isSafeInteger(equipment) || equipment < 1 || equipment > 2147483647)
    throw new ConfigError("Select valid equipment.", 400);
  if (!node.trim() || Buffer.byteLength(node, "utf8") > 2000 || node.includes("\0"))
    throw new ConfigError("Select a valid technology node.", 400);
  return {region, equipment, technologyNode: node};
}

const path = "/api/processing/profile-history";
const filter = `region = p->>'region' AND equipment_id = (p->>'equipment')::integer
  AND technology_node = p->>'technologyNode'
  AND CASE WHEN jsonb_typeof(document->'samples') = 'array'
    THEN jsonb_array_length(document->'samples') > 0 ELSE false END`;
/**
 * The version is a content hash, so edits from the Profile data grid change it as well as saves from the plot.
 * When the caller already holds that version the document is not sent again.
 */
export const LOAD_PROFILE_SQL = `SELECT jsonb_build_object('version', version, 'document', CASE WHEN version = p->>'version'
    THEN NULL ELSE document || jsonb_build_object('transitionSettings', transition_settings) END)
  FROM ionbeam_asset.pattern_gray_profile, (SELECT $$payload$$ AS p) input,
    LATERAL (SELECT md5(document::text || transition_settings::text) AS version) AS hashed
  WHERE ${filter};`;

/** Accepts the strong or proxy-weakened form of an ETag this route issued. */
export function profileVersionFromEtag(header: string | undefined): string | undefined {
  return header?.trim().match(/^(?:W\/)?"([0-9a-f]{32})"$/)?.[1];
}
const PROFILE_AVAILABLE_SQL = `SELECT EXISTS (
  SELECT 1 FROM ionbeam_asset.pattern_gray_profile, (SELECT $$payload$$ AS p) input
  WHERE ${filter}
);`;
export const SAVE_PROFILE_SQL = `WITH input AS (SELECT $$payload$$ AS p), saved AS (
  INSERT INTO ionbeam_asset.pattern_gray_profile
    (region, equipment_id, technology_node, document, transition_settings)
  SELECT p->>'region', equipment.id, p->>'technologyNode', p->'document', COALESCE(p->'transitionSettings', '{}'::jsonb)
  FROM input JOIN ionbeam_asset.equipment AS equipment
    ON equipment.id = (p->>'equipment')::integer AND equipment.site = p->>'region'
  ON CONFLICT (region, equipment_id, technology_node) DO UPDATE
    SET document = EXCLUDED.document, transition_settings = EXCLUDED.transition_settings, updated_at = now()
  RETURNING 1
) SELECT count(*) FROM saved;`;

export function registerProfileHistoryRoutes(app: Express, authorize: RequestHandler,
  sendError: (res: Response, error: unknown) => void, query = queryAdminStoredStrict) {
  app.get(path, authorize, async (req, res) => {
    try {
      const scope = parseProfileScope(req.query);
      if (req.query.available === "1") {
        const result = await query(PROFILE_AVAILABLE_SQL, scope);
        res.set("Cache-Control", "no-store").json({available: result === "t"});
        return;
      }
      const known = profileVersionFromEtag(req.get("If-None-Match"));
      const result = await query(LOAD_PROFILE_SQL, known ? {...scope, version: known} : scope);
      res.set("Cache-Control", "no-store");
      if (!result) {
        res.json({document: null});
        return;
      }
      const {version, document} = JSON.parse(result) as {version: string; document: unknown};
      res.set("ETag", `"${version}"`);
      // A reload of an unchanged plot skips the transfer, the rounding and the client rebuild.
      if (document === null) {
        res.status(304).end();
        return;
      }
      res.json({document: roundProfileDocument(document), version});
    } catch (error) { sendError(res, error); }
  });
  app.put(path, authorize, async (req, res) => {
    try {
      const scope = parseProfileScope(req.query);
      const {transitionSettings, ...document} = parseProfileDocument(req.body);
      const result = await query(SAVE_PROFILE_SQL, {...scope, document: roundProfileDocument(document), transitionSettings});
      if (result !== "1") throw new ConfigError("Equipment was not found in the selected region.", 404);
      res.sendStatus(204);
    } catch (error) { sendError(res, error); }
  });
}
