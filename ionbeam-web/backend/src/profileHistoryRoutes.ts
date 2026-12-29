import type {Express, Request, RequestHandler, Response} from "express";
import {queryAdminStoredStrict} from "./adminDbRepository";
import {ConfigError} from "./configManager";
import {deflateSync, inflateSync} from "node:zlib";
import {createHash} from "node:crypto";

type Fields = Record<string, unknown>;

const profilePrecision = new Intl.NumberFormat("en-US", {useGrouping: false, maximumFractionDigits: 2});

/** Round persisted profile values while retaining the shape of older documents. */
export function roundProfileDocument(value: unknown, replayDepth = false, preserveDose = false): unknown {
  if (typeof value === "number" && Number.isFinite(value)) return preserveDose ? value : Number(profilePrecision.format(value));
  if (Array.isArray(value)) return value.map(item => roundProfileDocument(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      key, key === "snapshot" ? item : roundProfileDocument(item, key === "replayDepth" || (replayDepth && (key === "first" || key === "step")), (key === "cumulativeDose" || key === "doseGuard" || key === "tolerance")),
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
  const stripes: {stripeX?: number; stripeY?: number} = {};
  for (const axis of ["stripeX", "stripeY"] as const) {
    if (!(axis in fields)) continue;
    const value = measurement(fields[axis], 0, 255);
    if (value === null) invalidDocument();
    stripes[axis] = value;
  }
  return {floor, peak, brightFraction, ...stripes};
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** 8-bit grayscale view of a stored 16-bit raster, stretched to its own sample range. */
export function rasterPng(raster: Buffer, width: number, height: number): string {
  let low = 0xffff, high = 0;
  for (let i = 0; i < width * height; i++) {
    const value = raster.readUInt16LE(i * 2);
    low = Math.min(low, value);
    high = Math.max(high, value);
  }
  const rows = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++)
    rows[y * (width + 1) + 1 + x] = high > low
      ? Math.round((raster.readUInt16LE((y * width + x) * 2) - low) * 255 / (high - low)) : low >> 8;
  const chunk = (type: string, data: Buffer) => {
    const out = Buffer.alloc(data.length + 12);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, data.length + 8)), data.length + 8);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8;
  return "data:image/png;base64," + Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]).toString("base64");
}

function pngData(value: unknown, expectedWidth?: unknown, expectedHeight?: unknown): string {
  if (typeof value !== "string" || value.length > 2_000_000 ||
      !/^data:image\/png;base64,(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) invalidDocument();
  const bytes = Buffer.from(value.slice("data:image/png;base64,".length), "base64");
  if (bytes.length < 57 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) invalidDocument();
  let offset = 8, width = 0, height = 0, sawHeader = false, sawEnd = false;
  const imageChunks: Buffer[] = [];
  while (offset + 12 <= bytes.length) {
    const length = bytes.readUInt32BE(offset), end = offset + 12 + length;
    if (end > bytes.length) invalidDocument();
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    if (crc32(bytes.subarray(offset + 4, offset + 8 + length)) !== bytes.readUInt32BE(offset + 8 + length)) invalidDocument();
    if (!sawHeader) {
      if (type !== "IHDR" || length !== 13) invalidDocument();
      width = bytes.readUInt32BE(offset + 8); height = bytes.readUInt32BE(offset + 12);
      if (width < 1 || width > 2048 || height < 1 || height > 2048) invalidDocument();
      sawHeader = true;
    } else if (type === "IHDR") invalidDocument();
    if (type === "IDAT") imageChunks.push(bytes.subarray(offset + 8, offset + 8 + length));
    if (type === "IEND") { if (length !== 0 || end !== bytes.length) invalidDocument(); sawEnd = true; break; }
    offset = end;
  }
  if (!sawEnd || !imageChunks.length || (expectedWidth !== undefined && expectedWidth !== width) ||
      (expectedHeight !== undefined && expectedHeight !== height)) invalidDocument();
  try { if (!inflateSync(Buffer.concat(imageChunks), {maxOutputLength: width * height * 8 + height * 8 + 65536}).length) invalidDocument(); }
  catch { invalidDocument(); }
  return value;
}

function fixtureImage(value: unknown) {
  const fields = object(value);
  if (typeof fields.name !== "string" || !/^[^/\\]{1,240}\.png$/i.test(fields.name)) invalidDocument();
  if ((fields.width !== undefined || fields.height !== undefined) &&
      (!Number.isSafeInteger(fields.width) || !Number.isSafeInteger(fields.height) ||
       (fields.width as number) < 1 || (fields.width as number) > 2048 ||
       (fields.height as number) < 1 || (fields.height as number) > 2048)) invalidDocument();
  return {name: fields.name, data: pngData(fields.data, fields.width, fields.height),
    ...(fields.width === undefined ? {} : {width: fields.width, height: fields.height})};
}

function captureBounds(value: unknown) {
  const {x_start, x_end, y_start, y_end} = object(value);
  if (![x_start, x_end, y_start, y_end].every(v => typeof v === "number" && Number.isFinite(v)) ||
      (x_start as number) >= (x_end as number) || (y_start as number) >= (y_end as number)) invalidDocument();
  return {x_start, x_end, y_start, y_end};
}

function snapshot(value: unknown) {
  const fields = object(value);
  const bounds = fields.source === "fixture" && fields.bounds === null ? null : captureBounds(fields.bounds);
  const {image, width, height, id} = fields;
  if (fields.source !== undefined && fields.source !== "liveview" && fields.source !== "fixture") invalidDocument();
  if (fields.source === "fixture" && (typeof fields.fixtureName !== "string" || !/^[^/\\]{1,240}\.png$/i.test(fields.fixtureName))) invalidDocument();
  if (fields.source !== "fixture" && fields.fixtureName !== undefined) invalidDocument();
  if (id !== undefined && (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id))) invalidDocument();
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      (width as number) < 1 || (width as number) > 2048 || (height as number) < 1 || (height as number) > 2048) invalidDocument();
  const encoded = pngData(image, width, height);
  return {...(id === undefined ? {} : {id}), ...(fields.source === undefined ? {} : {source: fields.source}),
    ...(fields.source === "fixture" ? {fixtureName: fields.fixtureName} : {}), image: encoded, width, height, bounds,
    ...(fields.displayBounds === undefined ? {} : {displayBounds: captureBounds(fields.displayBounds)})};
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type FrameImage = {source: "liveview" | "raster"; pass: number; image: string; width: number; height: number; bounds: unknown};
type FrameCacheEntry = {value: FrameImage; expiresAt: number; bytes: number};
const FRAME_CACHE_TTL_MS = 30_000;
const FRAME_CACHE_MAX_ENTRIES = 24;
const FRAME_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const FRAME_CACHE_MAX_ENTRY_BYTES = 4 * 1024 * 1024;
const frameImageCache = new Map<string, FrameCacheEntry>();
let frameImageCacheBytes = 0;

function frameCacheKey(scope: ReturnType<typeof parseProfileScope>, id: string, runId: string): string {
  return createHash("sha256").update(JSON.stringify([scope.region, scope.equipment, scope.technologyNode, runId, id])).digest("hex");
}

function getCachedFrame(key: string): FrameImage | undefined {
  const entry = frameImageCache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    frameImageCache.delete(key);
    frameImageCacheBytes -= entry.bytes;
    return undefined;
  }
  // Refresh insertion order to keep the hottest frames when the cache is full.
  frameImageCache.delete(key);
  frameImageCache.set(key, entry);
  return entry.value;
}

function removeCachedFrame(key: string): void {
  const entry = frameImageCache.get(key);
  if (!entry) return;
  frameImageCache.delete(key);
  frameImageCacheBytes -= entry.bytes;
}

function cacheFrame(key: string, value: FrameImage): void {
  const bytes = Buffer.byteLength(value.image, "utf8") + 128;
  if (bytes > FRAME_CACHE_MAX_ENTRY_BYTES) return;
  const previous = frameImageCache.get(key);
  if (previous) {
    frameImageCache.delete(key);
    frameImageCacheBytes -= previous.bytes;
  }
  while (frameImageCache.size >= FRAME_CACHE_MAX_ENTRIES || frameImageCacheBytes + bytes > FRAME_CACHE_MAX_BYTES) {
    const oldestKey = frameImageCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = frameImageCache.get(oldestKey);
    frameImageCache.delete(oldestKey);
    if (oldest) frameImageCacheBytes -= oldest.bytes;
  }
  frameImageCache.set(key, {value, expiresAt: Date.now() + FRAME_CACHE_TTL_MS, bytes});
  frameImageCacheBytes += bytes;
}

function uuid(value: unknown): string {
  if (typeof value !== "string" || !UUID.test(value)) invalidDocument();
  return value;
}

/** A profile sample refers to its stored capture; the images stay in profile_frame. */
function frameReference(value: unknown) {
  const {id, runId} = object(value);
  return {id: uuid(id), runId: uuid(runId)};
}

function profileFrame(body: Fields) {
  const {id, runId, patternKey, pass, width, height, raster, bounds, liveview} = body;
  if (typeof patternKey !== "string" || !patternKey.trim() || patternKey.length > 200 ||
      typeof pass !== "number" || !Number.isSafeInteger(pass) || pass < 0 || pass > 2147483647 ||
      ![width, height].every(v => typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= 2048)) invalidDocument();
  const bytes = (width as number) * (height as number) * 2;
  if (typeof raster !== "string" || raster.length !== Math.ceil(bytes / 3) * 4 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(raster) || Buffer.from(raster, "base64").length !== bytes) invalidDocument();
  let view = null;
  if (liveview != null) {
    const {image, width, height, bounds, displayBounds} = object(liveview);
    view = snapshot({source: "liveview", image, width, height, bounds, displayBounds});
  }
  return {id: uuid(id), runId: uuid(runId), patternKey, pass, width: width as number, height: height as number,
    raster, bounds: captureBounds(bounds), liveview: view};
}

function grayFilter(value: unknown) {
  const {mode, threshold} = object(value);
  if (mode === "open" && threshold === undefined) return {mode};
  if ((mode !== "skip" && mode !== "sputt") || typeof threshold !== "number" ||
      !Number.isInteger(threshold) || threshold < 1 || threshold > 255) invalidDocument();
  return {mode, threshold};
}

/** Diagnostic runs are never returned by the node-binding lookup. */
function detectionReport(value:unknown, diagnostic:boolean) {
  const report = object(value);
  const config = object(report.config);
  const integer = (n:unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const qualities = diagnostic ? ["VALID","PARTIAL","NO_STRUCTURE_DETECTED","NO_VALID_TRANSITION",
    "IMAGE_QUALITY_FAILURE","OPERATOR_ABORTED","RUN_ERROR"] : ["VALID","PARTIAL"];
  if (typeof report.quality !== "string" || !qualities.includes(report.quality) ||
      !["enabled","adaptive","manual"].every(k=>typeof config[k] === "boolean") ||
      !["baseline","warning","flat","changing","extension"].every(k=>integer(config[k]) && Number(config[k]) > 0 && Number(config[k]) <= 10000) ||
      !["pass","valid","since","limit","warning","repeated"].every(k=>integer(report[k])) ||
      !["threshold","variation","corrected"].every(k=>Number.isFinite(report[k])) ||
      typeof report.changing !== "boolean" ||
      ![report.candidates,report.rejected,report.extensions].every(v=>Array.isArray(v) && v.every(integer)) ||
      !Array.isArray(report.transitions) || (!diagnostic && !report.transitions.length)) invalidDocument();
  let last = 0;
  for (const item of report.transitions) {
    const {pass,direction,source} = object(item);
    if (typeof pass !== "number" || !integer(pass) || pass <= last || pass > Number(report.pass) ||
        (direction !== "Oxide → Metal" && direction !== "Metal → Oxide") ||
        (source !== "automatic" && source !== "manual") ||
        (source === "manual" && report.quality === "VALID")) invalidDocument();
    last = pass;
  }
  return report;
}

export function parseProfileDocument(value: unknown) {
  const {samples, replayDepth, patternKey, controller, recess, layerProfileZoom} = object(value);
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
      ...(fields.fixtureImage === undefined ? {} : {fixtureImage: fixtureImage(fields.fixtureImage)}),
      ...(fields.snapshot === undefined ? {} : {snapshot: snapshot(fields.snapshot)}),
      ...(fields.frame === undefined ? {} : {frame: frameReference(fields.frame)}),
      ...(alignmentUnavailable === true ? {alignmentUnavailable: true} : {})};
    if (replay) {
      if (typeof image !== "string" || !/^[^/\\]{1,240}\.png$/i.test(image)) invalidDocument();
      if ((fields.imageWidth !== undefined || fields.imageHeight !== undefined) &&
          (!Number.isSafeInteger(fields.imageWidth) || !Number.isSafeInteger(fields.imageHeight) ||
           (fields.imageWidth as number) < 1 || (fields.imageWidth as number) > 2048 ||
           (fields.imageHeight as number) < 1 || (fields.imageHeight as number) > 2048)) invalidDocument();
      return {...sample, image, ...(fields.imageData === undefined ? {} : {imageData: pngData(fields.imageData, fields.imageWidth, fields.imageHeight)}),
        ...(fields.imageWidth === undefined ? {} : {imageWidth: fields.imageWidth, imageHeight: fields.imageHeight}),
        replayIndex: index, recordedDepthNM: measurement(fields.recordedDepthNM, 0),
        ...(technologyNodeNM == null ? {} : {technologyNodeNM: measurement(technologyNodeNM, 0)})};
    }
    return {...sample, pass: index, estimatedDepthNM: measurement(fields.estimatedDepthNM, 0),
      ...(fields.grayFilter === undefined ? {} : {grayFilter: grayFilter(fields.grayFilter)}),
      ...(fields.cumulativeDose === undefined ? {} : {cumulativeDose: measurement(fields.cumulativeDose, 0)})};
  });
  const validKeys = new Set(normalized.map(sample => "image" in sample
    ? `frame:${sample.replayIndex}` : `pass:${sample.pass}`));
  let normalizedLayerProfileZoom: Record<string, number> | undefined;
  if (layerProfileZoom !== undefined) {
    const entries = object(layerProfileZoom);
    normalizedLayerProfileZoom = {};
    for (const [key, zoom] of Object.entries(entries)) {
      if (!validKeys.has(key) || typeof zoom !== "number" || !Number.isFinite(zoom) || zoom < 1 || zoom > 8 || !Number.isInteger(zoom * 4)) invalidDocument();
      normalizedLayerProfileZoom[key] = zoom;
    }
  }
  let normalizedController: {target: string; tolerance: number; extraPasses: number; doseGuard: number | null} | undefined;
  if (controller !== undefined) {
    const fields = object(controller);
    const {target, tolerance, extraPasses, doseGuard} = fields;
    if (typeof target !== "string" || !validKeys.has(target) || typeof tolerance !== "number" ||
        !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 1 ||
        !Number.isSafeInteger(extraPasses) || (extraPasses as number) < 0 || (extraPasses as number) > 1000 ||
        (doseGuard !== null && (typeof doseGuard !== "number" || !Number.isFinite(doseGuard) || doseGuard <= 0))) invalidDocument();
    normalizedController = {target, tolerance, extraPasses: extraPasses as number, doseGuard: doseGuard as number | null};
  }
  let normalizedRecess;
  if (recess !== undefined) {
    const {target, percent, passes, enabled} = object(recess);
    if (enabled !== undefined && typeof enabled !== "boolean") invalidDocument();
    if (typeof target !== "string" || !validKeys.has(target) || typeof percent !== "number" ||
        !Number.isFinite(percent) || percent < 0 || percent > 100 ||
        (passes !== null && (typeof passes !== "number" || !Number.isSafeInteger(passes) || passes < 0))) invalidDocument();
    normalizedRecess = {target, percent, passes, ...(enabled === undefined ? {} : {enabled})};
  }
  const detection = object(value).detection;
  const result = {samples: normalized, ...(detection === undefined ? {} : {detection:detectionReport(detection,false)}), ...(normalizedRecess ? {recess: normalizedRecess} : {}), ...(normalizedController ? {controller: normalizedController} : {}),
    ...(normalizedLayerProfileZoom ? {layerProfileZoom: normalizedLayerProfileZoom} : {}),
    ...(patternKey === undefined ? {} : {patternKey})};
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
    THEN NULL ELSE document END)
  FROM ionbeam_asset.pattern_gray_profile, (SELECT $$payload$$ AS p) input,
    LATERAL (SELECT md5(document::text) AS version) AS hashed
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
    (region, equipment_id, technology_node, document)
  SELECT p->>'region', equipment.id, p->>'technologyNode', p->'document'
  FROM input JOIN ionbeam_asset.equipment AS equipment
    ON equipment.id = (p->>'equipment')::integer AND equipment.site = p->>'region'
  ON CONFLICT (region, equipment_id, technology_node) DO UPDATE
    SET document = EXCLUDED.document, updated_at = now()
  RETURNING 1
) SELECT count(*) FROM saved;`;

export function registerProfileHistoryRoutes(app: Express, authorize: RequestHandler,
  sendError: (res: Response, error: unknown) => void, query = queryAdminStoredStrict) {
  app.post(`${path}/diagnostics`, authorize, async (req,res) => {
    try {
      const scope = parseProfileScope(req.body ?? {});
      const {patternKey,samples,thumbnails = {}} = req.body;
      const runId = uuid(req.body.runId);
      const detection = detectionReport(req.body.detection,true);
      const document = parseProfileDocument({patternKey,samples});
      if (!patternKey || Object.entries(object(thumbnails)).some(([pass,bytes]) =>
          !/^\d+$/.test(pass) || typeof bytes !== "string" || !/^[A-Za-z0-9+/]{3072}$/.test(bytes))) invalidDocument();
      const result = await query(`WITH input AS (SELECT $$payload$$ AS p), saved AS (
        INSERT INTO ionbeam_asset.profile_diagnostic (run_id,equipment_id,region,technology_node,pattern_key,document)
        SELECT (p->>'runId')::uuid, e.id, e.site, p->>'technologyNode', p->>'patternKey', p->'document'
        FROM input JOIN ionbeam_asset.equipment e ON e.id=(p->>'equipment')::integer AND e.site=p->>'region'
        ON CONFLICT DO NOTHING RETURNING 1
      ) SELECT count(*) FROM saved;`, {...scope,runId,patternKey,document:{...document,detection,thumbnails}});
      if (result !== "1") throw new ConfigError("Diagnostic run already exists or equipment was not found.",409);
      res.sendStatus(201);
    } catch(error) {sendError(res,error);}
  });
  app.get(`${path}/diagnostics`, authorize, async (req,res) => {
    try {
      const scope = parseProfileScope(req.query);
      const {patternKey} = req.query;
      if (typeof patternKey !== "string" || !patternKey.trim() || patternKey.length > 200) invalidDocument();
      const result = await query(`SELECT jsonb_build_object('runId',run_id,'createdAt',created_at,'document',document)
        FROM ionbeam_asset.profile_diagnostic, (SELECT $$payload$$ AS p) input
        WHERE equipment_id=(p->>'equipment')::integer AND region=p->>'region'
          AND technology_node=p->>'technologyNode' AND pattern_key=p->>'patternKey'
        ORDER BY created_at DESC LIMIT 1;`, {...scope,patternKey});
      res.set("Cache-Control","no-store").json(result ? JSON.parse(result) : null);
    } catch(error) {sendError(res,error);}
  });
  app.post(`${path}/frames`, authorize, async (req, res) => {
    try {
      const scope = parseProfileScope(req.body ?? {});
      const frame = profileFrame(req.body ?? {});
      const result = await query(`WITH input AS (SELECT $$payload$$ AS p), saved AS (
        INSERT INTO ionbeam_asset.profile_frame
          (id, run_id, equipment_id, region, technology_node, pattern_key, pass, width, height, raster, bounds, liveview)
        SELECT (p->>'id')::uuid, (p->>'runId')::uuid, equipment.id, equipment.site, p->>'technologyNode',
          p->>'patternKey', (p->>'pass')::integer, (p->>'width')::integer, (p->>'height')::integer,
          decode(p->>'raster', 'base64'), p->'bounds', NULLIF(p->'liveview', 'null'::jsonb)
        FROM input JOIN ionbeam_asset.equipment AS equipment
          ON equipment.id = (p->>'equipment')::integer AND equipment.site = p->>'region'
        ON CONFLICT DO NOTHING RETURNING 1
      ) SELECT count(*) FROM saved;`, {...scope, ...frame});
      if (result !== "1") throw new ConfigError("Equipment was not found or the frame already exists.", 409);
      res.sendStatus(201);
    } catch (error) { sendError(res, error); }
  });
  app.get(`${path}/frames/:id`, authorize, async (req, res) => {
    try {
      const scope = parseProfileScope(req.query);
      const id = uuid(req.params.id), runId = uuid(req.query.runId);
      const cacheKey = frameCacheKey(scope, id, runId);
      const cached = getCachedFrame(cacheKey);
      if (cached) {
        // Keep existence and scope checks live even on hits so removed or re-scoped
        // database rows cannot be served until the cache expires.
        const available = await query(`SELECT EXISTS (
          SELECT 1 FROM ionbeam_asset.profile_frame f, (SELECT $$payload$$ AS p) input
          WHERE f.id = (p->>'id')::uuid AND f.run_id = (p->>'runId')::uuid AND f.region = p->>'region'
            AND f.equipment_id = (p->>'equipment')::integer AND f.technology_node = p->>'technologyNode'
        );`, {...scope, id, runId});
        if (available === "t") {
          res.set("Cache-Control", "no-store").json(cached);
          return;
        }
        removeCachedFrame(cacheKey);
        throw new ConfigError("Profile frame was not found.", 404);
      }
      // The raster is transferred only when there is no LiveView image to show.
      const result = await query(`SELECT jsonb_build_object('pass', f.pass, 'width', f.width, 'height', f.height,
          'bounds', f.bounds, 'liveview', f.liveview,
          'raster', CASE WHEN f.liveview IS NULL THEN encode(f.raster, 'base64') END)
        FROM ionbeam_asset.profile_frame f, (SELECT $$payload$$ AS p) input
        WHERE f.id = (p->>'id')::uuid AND f.run_id = (p->>'runId')::uuid AND f.region = p->>'region'
          AND f.equipment_id = (p->>'equipment')::integer AND f.technology_node = p->>'technologyNode';`,
      {...scope, id, runId});
      if (!result) throw new ConfigError("Profile frame was not found.", 404);
      const {pass, width, height, bounds, liveview, raster} = JSON.parse(result);
      const frame: FrameImage = liveview
        ? {source: "liveview", pass, image: liveview.image, width: liveview.width, height: liveview.height, bounds: liveview.bounds}
        // PostgreSQL wraps base64 lines; Buffer ignores the newlines.
        : {source: "raster", pass, image: rasterPng(Buffer.from(raster, "base64"), width, height), width, height, bounds};
      cacheFrame(cacheKey, frame);
      res.set("Cache-Control", "no-store").json(frame);
    } catch (error) { sendError(res, error); }
  });
  app.post(`${path}/snapshots`, authorize, async (req, res) => {
    try {
      const scope = parseProfileScope(req.body ?? {});
      const {id, patternKey, pass} = req.body ?? {};
      if (typeof id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ||
          typeof patternKey !== "string" || !patternKey.trim() || patternKey.length > 200 ||
          !Number.isSafeInteger(pass) || pass < 0 || pass > 2147483647) invalidDocument();
      const capture = snapshot(req.body.snapshot);
      if (capture.id !== undefined && capture.id !== id) invalidDocument();
      const result = await query(`WITH input AS (SELECT $$payload$$ AS p), saved AS (
        INSERT INTO ionbeam_asset.profile_runtime_snapshot
          (id, equipment_id, region, technology_node, pattern_key, pass, snapshot)
        SELECT (p->>'id')::uuid, equipment.id, equipment.site, p->>'technologyNode', p->>'patternKey',
          (p->>'pass')::integer, p->'snapshot'
        FROM input JOIN ionbeam_asset.equipment AS equipment
          ON equipment.id = (p->>'equipment')::integer AND equipment.site = p->>'region'
        ON CONFLICT (id) DO NOTHING RETURNING 1
      ) SELECT count(*) FROM saved;`, {...scope, id, patternKey, pass, snapshot: capture});
      if (result !== "1") throw new ConfigError("Equipment was not found or the snapshot already exists.", 409);
      res.sendStatus(201);
    } catch (error) { sendError(res, error); }
  });
  app.get(`${path}/snapshots`, authorize, async (req, res) => {
    try {
      const scope = parseProfileScope(req.query);
      const result = await query(`SELECT COALESCE(jsonb_agg(row_to_json(capture) ORDER BY capture.created_at DESC), '[]'::jsonb)
        FROM (SELECT s.id, s.pattern_key, s.pass, s.snapshot, s.created_at,
          CASE WHEN t.snapshot_id IS NULL THEN NULL ELSE jsonb_build_object('centerXUm', t.center_x_um,
            'centerYUm', t.center_y_um, 'diameterNM', t.diameter_nm, 'verifiedWidthNM', t.verified_width_nm,
            'widthSource', t.width_source) END AS target
          FROM ionbeam_asset.profile_runtime_snapshot s LEFT JOIN ionbeam_asset.profile_metal_target t ON t.snapshot_id = s.id,
          (SELECT $$payload$$ AS p) input WHERE s.region = p->>'region' AND s.equipment_id = (p->>'equipment')::integer
          AND s.technology_node = p->>'technologyNode' ORDER BY s.created_at DESC LIMIT 100) capture;`, scope);
      res.set("Cache-Control", "no-store").json({snapshots: JSON.parse(result || "[]")});
    } catch (error) { sendError(res, error); }
  });
  app.put(`${path}/snapshots/:id/target`, authorize, async (req, res) => {
    try {
      const scope = parseProfileScope(req.body ?? {});
      const id = req.params.id;
      const {centerXUm, centerYUm, diameterNM, verifiedWidthNM, widthSource} = req.body ?? {};
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id) ||
          ![centerXUm, centerYUm, diameterNM, verifiedWidthNM].every(v => typeof v === "number" && Number.isFinite(v)) ||
          diameterNM <= 0 || verifiedWidthNM <= 0 || diameterNM >= 0.3 * verifiedWidthNM ||
          typeof widthSource !== "string" || !widthSource.trim() || widthSource.length > 500) invalidDocument();
      const result = await query(`WITH input AS (SELECT $$payload$$ AS p), eligible AS (
        SELECT capture.id, p FROM ionbeam_asset.profile_runtime_snapshot capture, input
        WHERE capture.id = (p->>'id')::uuid AND capture.equipment_id = (p->>'equipment')::integer
          AND capture.region = p->>'region' AND capture.technology_node = p->>'technologyNode'
          AND (p->>'centerXUm')::double precision - (p->>'diameterNM')::double precision / 2000 >= (capture.snapshot#>>'{bounds,x_start}')::double precision
          AND (p->>'centerXUm')::double precision + (p->>'diameterNM')::double precision / 2000 <= (capture.snapshot#>>'{bounds,x_end}')::double precision
          AND (p->>'centerYUm')::double precision - (p->>'diameterNM')::double precision / 2000 >= (capture.snapshot#>>'{bounds,y_start}')::double precision
          AND (p->>'centerYUm')::double precision + (p->>'diameterNM')::double precision / 2000 <= (capture.snapshot#>>'{bounds,y_end}')::double precision
      ), saved AS (
        INSERT INTO ionbeam_asset.profile_metal_target
          (snapshot_id, center_x_um, center_y_um, diameter_nm, verified_width_nm, width_source)
        SELECT id, (p->>'centerXUm')::double precision, (p->>'centerYUm')::double precision,
          (p->>'diameterNM')::double precision, (p->>'verifiedWidthNM')::double precision, p->>'widthSource' FROM eligible
        ON CONFLICT (snapshot_id) DO UPDATE SET center_x_um = EXCLUDED.center_x_um, center_y_um = EXCLUDED.center_y_um,
          diameter_nm = EXCLUDED.diameter_nm, verified_width_nm = EXCLUDED.verified_width_nm,
          width_source = EXCLUDED.width_source, updated_at = now() RETURNING 1
      ) SELECT count(*) FROM saved;`, {...scope, id, centerXUm, centerYUm, diameterNM, verifiedWidthNM, widthSource: widthSource.trim()});
      if (result !== "1") throw new ConfigError("Snapshot was not found in this scope or the target is outside its bounds.", 404);
      res.sendStatus(204);
    } catch (error) { sendError(res, error); }
  });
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
      const document = parseProfileDocument(req.body);
      const result = await query(SAVE_PROFILE_SQL, {...scope, document: roundProfileDocument(document)});
      if (result !== "1") throw new ConfigError("Equipment was not found in the selected region.", 404);
      res.sendStatus(204);
    } catch (error) { sendError(res, error); }
  });
}
