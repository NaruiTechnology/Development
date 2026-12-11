import assert from "node:assert/strict";
import test from "node:test";
import type { Express, Request, Response } from "express";
import { ConfigError } from "../src/configManager";
import { registerProfileAdminRoutes } from "../src/profileAdminRoutes";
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

test("material matches survive profile validation and reject malformed values", () => {
  const {samples} = parseProfileDocument({samples: [sample(0), sample(1, {materialMatches: ["Si", "Al"]})]});
  assert.equal("materialMatches" in samples[0], false);
  assert.deepEqual((samples[1] as {materialMatches: string[]}).materialMatches, ["Si", "Al"]);
  for (const materialMatches of [null, [""], [5], "Si", ["x".repeat(201)]])
    assert.throws(() => parseProfileDocument({samples: [sample(0, {materialMatches})]}));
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

test("profile administration validates documents and requires authorization and matching revisions", async () => {
  const base = "/api/admin/iobeam/profile-data";
  const handlers = new Map<string, (req: Request, res: Response) => Promise<void>>();
  const app = Object.fromEntries(["get", "post", "put", "delete"].map(method => [
    method, (path: string, handler: (req: Request, res: Response) => Promise<void>) =>
      handlers.set(`${method} ${path}`, handler),
  ])) as unknown as Express;
  const scope = {region: "Beijing(北京)", equipmentId: 7, technologyNode: "28nm"};
  const revision = "1765120123.123456";
  const document = {samples: [sample(0, {recordedDepthNM: 1.235, technologyNodeNM: 0.004,
    structure: {floor: 20.345, peak: 40.125, brightFraction: 0.456}})],
    replayDepth: {first: "1.235", step: "-0.125"}, transitionSettings: {
    "frame:0": {selected: true, action: "link"},
  }};
  const roundedDocument = {...document,
    samples: [sample(0, {recordedDepthNM: 1.24, technologyNodeNM: 0,
      structure: {floor: 20.35, peak: 40.13, brightFraction: 0.46}})],
    replayDepth: {first: "1.24", step: "-0.13"},
  };
  const expectedScope = {region: scope.region, equipment: scope.equipmentId, technologyNode: scope.technologyNode};
  let authorized = false;
  let result = "";
  const calls: {sql: string; payload: unknown}[] = [];
  registerProfileAdminRoutes(app, {
    authorize: async () => {
      if (!authorized) throw new ConfigError("Admin access required.", 403);
    },
    sendError: (res, error) => res.status(error instanceof ConfigError ? error.status : 500).json({error}),
    query: async (sql, payload) => { calls.push({sql, payload}); return result; },
  });
  const request = async (method: string, path = "", body?: unknown, query?: object) => {
    let status = 200;
    let data: unknown;
    const res = {
      set() { return this; },
      status(code: number) { status = code; return this; },
      sendStatus(code: number) { status = code; return this; },
      json(value: unknown) { data = value; return this; },
    } as unknown as Response;
    await handlers.get(`${method} ${base}${path}`)!({body, query} as Request, res);
    return {status, data};
  };

  for (const method of ["get", "post", "put", "delete"])
    assert.equal((await request(method)).status, 403);
  assert.equal(calls.length, 0);
  authorized = true;
  result = JSON.stringify({profiles: [{...scope, revision}], equipment: []});
  assert.deepEqual((await request("get")).data, JSON.parse(result));
  result = JSON.stringify({document, revision});
  assert.deepEqual((await request("get", "/document", undefined, scope)).data, {document: roundedDocument, revision});
  assert.deepEqual(calls.at(-1)?.payload, expectedScope);

  const callsBeforeInvalid = calls.length;
  assert.equal((await request("post", "", {scope, document: {samples: []}})).status, 422);
  assert.equal((await request("delete", "", undefined, scope)).status, 400);
  assert.equal(calls.length, callsBeforeInvalid);
  result = "saved";
  assert.equal((await request("post", "", {scope, document})).status, 201);
  assert.match(calls.at(-1)!.sql, /ON CONFLICT .* DO NOTHING/);
  assert.deepEqual(calls.at(-1)?.payload, {
    scope: expectedScope, original: undefined,
    document: {samples: roundedDocument.samples, replayDepth: roundedDocument.replayDepth},
    transitionSettings: {"frame:0:before": {selected: true, action: "link"}, "frame:0:after": {selected: true, action: "link"}},
  });
  const moved = {...scope, technologyNode: "7nm"};
  assert.equal((await request("put", "", {scope: moved, original: {...scope, revision}, document})).status, 204);
  assert.deepEqual((calls.at(-1)?.payload as {original: unknown}).original, {...expectedScope, revision});
  result = "conflict";
  assert.equal((await request("post", "", {scope, document})).status, 409);
  assert.equal((await request("put", "", {scope: moved, original: {...scope, revision}, document})).status, 409);
  result = "equipment";
  assert.equal((await request("post", "", {scope, document})).status, 404);

  result = "0";
  assert.equal((await request("delete", "", undefined, {...scope, revision})).status, 409);
  result = "1";
  assert.equal((await request("delete", "", undefined, {...scope, revision})).status, 204);
  assert.deepEqual(calls.at(-1)?.payload, {...expectedScope, revision});
});

test("an unchanged saved plot answers a conditional read with 304", async () => {
  const {registerProfileHistoryRoutes, profileVersionFromEtag} = await import("../src/profileHistoryRoutes");
  const version = "0123456789abcdef0123456789abcdef";
  assert.equal(profileVersionFromEtag(`"${version}"`), version);
  assert.equal(profileVersionFromEtag(`W/"${version}"`), version, "a proxy may weaken the tag");
  for (const header of [undefined, "*", version, `"${version.toUpperCase()}"`, `"${version}0"`])
    assert.equal(profileVersionFromEtag(header), undefined);

  const handlers = new Map<string, (req: Request, res: Response) => Promise<void>>();
  const app = {
    get: (path: string, _authorize: unknown, handler: never) => handlers.set(`get ${path}`, handler),
    put: (path: string, _authorize: unknown, handler: never) => handlers.set(`put ${path}`, handler),
  } as unknown as Express;
  const calls: {sql: string; payload: Record<string, unknown>}[] = [];
  let stored: {version: string; document: unknown} | null = null;
  registerProfileHistoryRoutes(app, (() => undefined) as never, (res, error) => res.status(500).json({error}),
    async (sql, payload) => {
      calls.push({sql, payload: payload as Record<string, unknown>});
      if (!stored) return "";
      const known = (payload as {version?: string}).version;
      return JSON.stringify({version: stored.version, document: known === stored.version ? null : stored.document});
    });
  const read = async (ifNoneMatch?: string) => {
    let status = 200, body: unknown;
    const headers: Record<string, string> = {};
    const res = {
      set(name: string, value?: string) { if (value !== undefined) headers[name] = value; return this; },
      status(code: number) { status = code; return this; },
      json(value: unknown) { body = value; return this; },
      end() { return this; },
    } as unknown as Response;
    const query = {equipmentId: "3", region: "Glasgow", technologyNode: "7nm"};
    await handlers.get("get /api/processing/profile-history")!(
      {query, get: (name: string) => name === "If-None-Match" ? ifNoneMatch : undefined} as unknown as Request, res);
    return {status, body, headers};
  };

  assert.deepEqual((await read()).body, {document: null}, "no saved plot");
  stored = {version, document: {samples: [sample(0, {grayLevel: 63.456})]}};
  const full = await read();
  assert.equal(full.status, 200);
  assert.equal(full.headers.ETag, `"${version}"`);
  assert.equal((full.body as {version: string}).version, version);
  assert.equal((full.body as {document: {samples: {grayLevel: number}[]}}).document.samples[0].grayLevel, 63.46,
    "full reads keep the stored precision");
  assert.equal("version" in calls.at(-1)!.payload, false);

  const unchanged = await read(`"${version}"`);
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.body, undefined);
  assert.equal(calls.at(-1)!.payload.version, version, "the known version reaches the query");

  stored = {version: "fedcba9876543210fedcba9876543210", document: {samples: [sample(0)]}};
  const changed = await read(`"${version}"`);
  assert.equal(changed.status, 200);
  assert.equal(changed.headers.ETag, `"${stored.version}"`);
});

test("profile references preserve pattern provenance and precise cumulative dose", async () => {
  const {roundProfileDocument} = await import("../src/profileHistoryRoutes");
  const live = {pass: 0, estimatedDepthNM: null, cumulativeDose: 0.0000123456789, grayLevel: 63, ...contrast, regions: []};
  const parsed = parseProfileDocument({patternKey: "solidBox", samples: [live]});
  assert.equal(parsed.patternKey, "solidBox");
  assert.equal((roundProfileDocument(parsed) as typeof parsed).samples[0].cumulativeDose, live.cumulativeDose);
  assert.throws(() => parseProfileDocument({patternKey: "", samples: [live]}));
});

test("profile controller round-trips precise limits and rejects ambiguous targets", async () => {
  const {roundProfileDocument} = await import("../src/profileHistoryRoutes");
  const controller = {target: "frame:1", tolerance: .123456, extraPasses: 2, doseGuard: .000012345};
  const parsed = parseProfileDocument({samples: [sample(0), sample(1)], controller});
  assert.deepEqual(parsed.controller, controller);
  assert.deepEqual((roundProfileDocument(parsed) as typeof parsed).controller, controller);
  for (const bad of [{...controller, target: "frame:9"}, {...controller, tolerance: 1.1},
    {...controller, extraPasses: -1}, {...controller, doseGuard: 0}])
    assert.throws(() => parseProfileDocument({samples: [sample(0), sample(1)], controller: bad}));
  assert.throws(() => parseProfileDocument({samples: [sample(0), sample(1)], controller,
    transitionSettings: {"frame:1:before": {selected: true, action: "link"}}}));
});
