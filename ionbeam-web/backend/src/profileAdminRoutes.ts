import type { Express, Request, Response } from "express";
import { queryAdminStoredStrict } from "./adminDbRepository";
import { ConfigError } from "./configManager";
import { parseProfileDocument, parseProfileScope, roundProfileDocument } from "./profileHistoryRoutes";

const base = "/api/admin/iobeam/profile-data";
const input = "SELECT $$payload$$ AS p";
const scopeMatch = (scope: string) => `profile.region = ${scope}->>'region'
  AND profile.equipment_id = (${scope}->>'equipment')::integer
  AND profile.technology_node = ${scope}->>'technologyNode'`;
const revision = "EXTRACT(EPOCH FROM profile.updated_at)::text";

const listSql = `SELECT jsonb_build_object(
  'profiles', COALESCE((
    SELECT jsonb_agg(jsonb_build_object(
      'region', profile.region, 'equipmentId', profile.equipment_id,
      'equipmentName', equipment.name, 'technologyNode', profile.technology_node,
      'updatedAt', profile.updated_at, 'revision', ${revision},
      'sampleCount', CASE WHEN jsonb_typeof(profile.document->'samples') = 'array'
        THEN jsonb_array_length(profile.document->'samples') ELSE 0 END
    ) ORDER BY profile.updated_at DESC, profile.region, profile.equipment_id, profile.technology_node)
    FROM ionbeam_asset.pattern_gray_profile AS profile
    JOIN ionbeam_asset.equipment AS equipment ON equipment.id = profile.equipment_id
  ), '[]'::jsonb),
  'equipment', COALESCE((
    SELECT jsonb_agg(jsonb_build_object('id', id, 'name', name, 'region', site) ORDER BY site, name, id)
    FROM ionbeam_asset.equipment WHERE btrim(site) <> ''
  ), '[]'::jsonb)
);`;

const detailSql = `SELECT jsonb_build_object(
  'document', profile.document || jsonb_build_object('transitionSettings', profile.transition_settings),
  'revision', ${revision})
  FROM ionbeam_asset.pattern_gray_profile AS profile, (${input}) AS input
  WHERE ${scopeMatch("p")};`;

const eligible = `SELECT p, equipment.id AS equipment_id, equipment.site AS region
  FROM input JOIN ionbeam_asset.equipment AS equipment
    ON equipment.id = (p#>>'{scope,equipment}')::integer AND equipment.site = p#>>'{scope,region}'`;
const writeResult = `SELECT CASE WHEN EXISTS (SELECT 1 FROM saved) THEN 'saved'
  WHEN EXISTS (SELECT 1 FROM eligible) THEN 'conflict' ELSE 'equipment' END;`;

const createSql = `WITH input AS (${input}), eligible AS (${eligible}), saved AS (
  INSERT INTO ionbeam_asset.pattern_gray_profile (region, equipment_id, technology_node, document, transition_settings)
  SELECT region, equipment_id, p#>>'{scope,technologyNode}', p->'document', p->'transitionSettings' FROM eligible
  ON CONFLICT (region, equipment_id, technology_node) DO NOTHING
  RETURNING 1
) ${writeResult}`;

const updateSql = `WITH input AS (${input}), eligible AS (${eligible}), saved AS (
  UPDATE ionbeam_asset.pattern_gray_profile AS profile
  SET region = eligible.region, equipment_id = eligible.equipment_id,
    technology_node = p#>>'{scope,technologyNode}', document = p->'document',
    transition_settings = p->'transitionSettings', updated_at = clock_timestamp()
  FROM eligible WHERE ${scopeMatch("p->'original'")} AND ${revision} = p#>>'{original,revision}'
  RETURNING 1
) ${writeResult}`;

const deleteSql = `WITH removed AS (
  DELETE FROM ionbeam_asset.pattern_gray_profile AS profile USING (${input}) AS input
  WHERE ${scopeMatch("p")} AND ${revision} = p->>'revision'
  RETURNING 1
) SELECT count(*) FROM removed;`;

function rowVersion(value: unknown) {
  if (typeof value !== "string" || !/^-?\d{1,16}(?:\.\d{1,6})?$/.test(value))
    throw new ConfigError("A valid profile revision is required.", 400);
  return value;
}

export function registerProfileAdminRoutes(app: Express, {
  authorize, sendError, query = queryAdminStoredStrict,
}: {
  authorize(req: Request): Promise<unknown>;
  sendError(res: Response, error: unknown): void;
  query?: typeof queryAdminStoredStrict;
}) {
  const route = (handler: (req: Request, res: Response) => Promise<void>) =>
    async (req: Request, res: Response) => {
      res.set("Cache-Control", "no-store");
      try {
        await authorize(req);
        await handler(req, res);
      } catch (error) {
        sendError(res, error);
      }
    };

  app.get(base, route(async (_req, res) => {
    res.json(JSON.parse(await query(listSql)));
  }));
  app.get(`${base}/document`, route(async (req, res) => {
    const result = await query(detailSql, parseProfileScope(req.query));
    if (!result) throw new ConfigError("Profile was not found.", 404);
    const {document, revision} = JSON.parse(result);
    res.json({document: roundProfileDocument(document), revision});
  }));
  const save = (edit: boolean) => route(async (req, res) => {
    const scope = parseProfileScope(req.body?.scope ?? {});
    const {transitionSettings = {}, ...document} = parseProfileDocument(req.body?.document);
    const original = edit ? {
      ...parseProfileScope(req.body?.original ?? {}),
      revision: rowVersion(req.body?.original?.revision),
    } : undefined;
    const conflict = edit
      ? "The profile changed, was deleted, or the destination already exists. Refresh the grid and try again."
      : "A profile already exists for this Region, Equipment, and Tech Node.";
    let result: string;
    try {
      result = await query(edit ? updateSql : createSql, {
        scope, original, document: roundProfileDocument(document), transitionSettings,
      });
    } catch (error) {
      if (error instanceof Error && /duplicate key value violates unique constraint "pattern_gray_profile_pkey"/.test(error.message))
        throw new ConfigError(conflict, 409);
      throw error;
    }
    if (result === "equipment") throw new ConfigError("Equipment was not found in the selected region.", 404);
    if (result !== "saved") throw new ConfigError(conflict, 409);
    res.sendStatus(edit ? 204 : 201);
  });
  app.post(base, save(false));
  app.put(base, save(true));
  app.delete(base, route(async (req, res) => {
    const scope = parseProfileScope(req.query);
    if (await query(deleteSql, {...scope, revision: rowVersion(req.query.revision)}) !== "1")
      throw new ConfigError("The profile changed or was deleted. Refresh the grid and try again.", 409);
    res.sendStatus(204);
  }));
}
