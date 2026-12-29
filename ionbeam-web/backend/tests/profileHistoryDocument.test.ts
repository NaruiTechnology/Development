import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync} from "node:fs";
import path from "node:path";
import type { Express, Request, Response } from "express";
import { ConfigError } from "../src/configManager";
import { registerProfileAdminRoutes } from "../src/profileAdminRoutes";
import { parseProfileDocument } from "../src/profileHistoryRoutes";
const image = `data:image/png;base64,${readFileSync(path.resolve(__dirname, "../../../unitest/Profile/9.png")).toString("base64")}`;

test("profile snapshots preserve calibrated bounds and reject invalid data", async () => {
  const {roundProfileDocument} = await import("../src/profileHistoryRoutes");
  const snapshot = {image, source: "liveview", width: 168, height: 139,
    bounds: {x_start: 0.001234, x_end: 0.012345, y_start: 1.000001, y_end: 1.02},
    displayBounds: {x_start: 1.00001, x_end: 1.12345, y_start: 2.00001, y_end: 2.12345}};
  const parsed = parseProfileDocument({samples: [sample(0, {snapshot})]});
  assert.deepEqual((roundProfileDocument(parsed) as typeof parsed).samples[0].snapshot, snapshot);
  assert.throws(() => parseProfileDocument({samples: [sample(0, {snapshot: {...snapshot, image: "bad"}})]}));
  assert.throws(() => parseProfileDocument({samples: [sample(0, {snapshot: {...snapshot, image: "data:image/png;base64,AQIDBA=="}})]}));
  assert.throws(() => parseProfileDocument({samples: [sample(0, {snapshot: {...snapshot, width: 167}})]}));
  const corrupt = Buffer.from(image.slice("data:image/png;base64,".length), "base64");
  corrupt[50] ^= 1;
  assert.throws(() => parseProfileDocument({samples: [sample(0, {snapshot: {...snapshot,
    image: `data:image/png;base64,${corrupt.toString("base64")}`}})]}), "PNG chunk checksum must match");
  assert.throws(() => parseProfileDocument({samples: [sample(0, {snapshot: {...snapshot, bounds: {...snapshot.bounds, x_end: 0}}})]}));
});

test("fixture data stays attached to its replay frame and simulated pass", () => {
  const data = image;
  const fixtureSnapshot = {id: "01234567-89ab-4cde-8123-456789abcdef", source: "fixture", fixtureName: "1.png",
    image: data, width: 168, height: 139, bounds: null};
  const replay = parseProfileDocument({samples: [sample(0, {imageData: data, imageWidth: 168, imageHeight: 139, snapshot: fixtureSnapshot})]});
  assert.equal((replay.samples[0] as {imageData?: string}).imageData, data);
  assert.deepEqual(replay.samples[0].snapshot, fixtureSnapshot, "a fixture stores no invented physical bounds");
  assert.throws(() => parseProfileDocument({samples: [sample(0, {snapshot: {...fixtureSnapshot, fixtureName: "../1.png"}})]}));
  const live = {pass: 3, estimatedDepthNM: null, grayLevel: 63, ...contrast, regions: [], fixtureImage: {name: "9.png", data}};
  const parsed = parseProfileDocument({samples: [live]});
  assert.deepEqual(parsed.samples[0].fixtureImage, live.fixtureImage);
  assert.throws(() => parseProfileDocument({samples: [{...live, fixtureImage: {name: "../9.png", data}}]}));
  const frames = Array.from({length: 11}, (_, index) => {
    const name = `${index + 1}.png`;
    const data = `data:image/png;base64,${readFileSync(path.resolve(__dirname, `../../../unitest/Profile/${name}`)).toString("base64")}`;
    return sample(index, {image: name, imageData: data, imageWidth: 168, imageHeight: 139});
  });
  assert.equal(parseProfileDocument({samples: frames}).samples.length, 11, "all supplied fixture PNGs remain valid");
});

test("runtime snapshot route saves a validated capture for its equipment scope", async () => {
  const {registerProfileHistoryRoutes} = await import("../src/profileHistoryRoutes");
  const handlers = new Map<string, (req: Request, res: Response) => Promise<void>>();
  const app = Object.fromEntries(["get", "put", "post"].map(method => [method,
    (path: string, _auth: unknown, handler: never) => handlers.set(`${method} ${path}`, handler)])) as unknown as Express;
  let payload: Record<string, unknown> | undefined;
  registerProfileHistoryRoutes(app, (() => undefined) as never, (res, error) => res.status(422).json({error}),
    async (_sql, input) => { payload = input as Record<string, unknown>; return "1"; });
  let status = 200;
  const res = {sendStatus(code: number) { status = code; return this; }, status(code: number) { status = code; return this; },
    json() { return this; }} as unknown as Response;
  const body = {id: "01234567-89ab-4cde-8123-456789abcdef", equipmentId: 3, region: "Glasgow",
    technologyNode: "7nm", patternKey: "profile", pass: 2,
    snapshot: {image, width: 168, height: 139,
      bounds: {x_start: 0, x_end: 1, y_start: 0, y_end: 1}}};
  const route = handlers.get("post /api/processing/profile-history/snapshots")!;
  await route({body} as Request, res);
  assert.equal(status, 201);
  assert.equal(payload?.equipment, 3);
  assert.deepEqual(payload?.snapshot, body.snapshot);
  await route({body: {...body, pass: -1}} as Request, res);
  assert.equal(status, 422);
  const target = handlers.get("put /api/processing/profile-history/snapshots/:id/target")!;
  const selection = {...body, centerXUm: 0.5, centerYUm: 0.5, diameterNM: 2.9, verifiedWidthNM: 10, widthSource: "measured"};
  await target({params: {id: body.id}, body: selection} as unknown as Request, res);
  assert.equal(status, 204);
  await target({params: {id: body.id}, body: {...selection, diameterNM: 3}} as unknown as Request, res);
  assert.equal(status, 422, "30 percent is excluded");
});

const contrast = { referenceRelativeGray: -3, contrastJump: 1.5, referenceThreshold: 4 };
const sample = (replayIndex: number, extra: Record<string, unknown> = {}) => ({
  image: `${replayIndex + 1}.png`, replayIndex, recordedDepthNM: null, grayLevel: 63, ...contrast, regions: [], ...extra,
});

test("live profiles retain only validated gray filter actions", () => {
  const live = {pass: 1, estimatedDepthNM: null, grayLevel: 28, ...contrast, regions: []};
  for (const grayFilter of [{mode: "open"}, {mode: "skip", threshold: 55}, {mode: "sputt", threshold: 124}])
    assert.deepEqual(parseProfileDocument({samples: [{...live, grayFilter}]}).samples[0], {...live, grayFilter});
  for (const grayFilter of [{mode: "skip"}, {mode: "sputt", threshold: 256}, {mode: "other"}])
    assert.throws(() => parseProfileDocument({samples: [{...live, grayFilter}]}));
});

test("saved plots keep the signal-window structure used for metal-like contrast", () => {
  const structure = { floor: 49, peak: 88, brightFraction: 0.39, stripeX: 3, stripeY: 6 };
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
  for (const structure of [{floor: 49, peak: 88, brightFraction: 0.4, stripeX: -1},
    {floor: 49, peak: 88, brightFraction: 0.4, stripeY: 256}, { floor: 49, peak: 300, brightFraction: 0.4 }, { floor: -1, peak: 88, brightFraction: 0.4 },
    { floor: 49, peak: 88, brightFraction: 1.2 }, { floor: 49, peak: 88 }, { floor: "49", peak: 88, brightFraction: 0.4 },
    { floor: 88, peak: 49, brightFraction: 0.4 }, [], 7]) {
    assert.throws(() => parseProfileDocument({samples: [sample(0, { structure })]}), /Invalid pattern grayscale profile data/);
  }
});

test("older profile imports discard retired transition choices", () => {
  const samples = [sample(0), sample(1)];
  const shared = {selected: false, action: "link"};
  for (const transitionSettings of [{"frame:1": shared}, {"frame:1:before": shared}]) {
    const parsed = parseProfileDocument({samples, transitionSettings});
    assert.equal("transitionSettings" in parsed, false);
    assert.equal(parsed.samples.length, samples.length);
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
  const roundedDocument = {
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
  result = JSON.stringify({document: roundedDocument, revision});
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
    post: (path: string, _authorize: unknown, handler: never) => handlers.set(`post ${path}`, handler),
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
});

test("recess settings keep sample keys and distinguish automatic from manual passes", () => {
  const samples = [sample(0), sample(1)];
  for (const passes of [null, 0, 5]) {
    const recess = {target: "frame:1", percent: 35, passes};
    assert.equal(parseProfileDocument({samples, recess: {...recess, enabled: true}}).recess?.enabled, true);
    assert.throws(() => parseProfileDocument({samples, recess: {...recess, enabled: "yes"}}));
    assert.deepEqual(parseProfileDocument({samples, recess}).recess, recess);
    for (const bad of [{target: "frame:9"}, {percent: 101}, {passes: -1}, {passes: 1.5}])
      assert.throws(() => parseProfileDocument({samples, recess: {...recess, ...bad}}));
  }
});

test("saved plots keep only the frame and run IDs of a stored capture", () => {
  const frame = {id: "01234567-89ab-4cde-8123-456789abcdef", runId: "11234567-89ab-4cde-8123-456789abcdef"};
  const live = {pass: 3, estimatedDepthNM: null, grayLevel: 63, ...contrast, regions: []};
  const {samples} = parseProfileDocument({samples: [{...live, frame: {...frame, raster: "ignored"}}]});
  assert.deepEqual((samples[0] as {frame?: unknown}).frame, frame);
  for (const bad of [null, {id: frame.id}, {...frame, runId: "7"}])
    assert.throws(() => parseProfileDocument({samples: [{...live, frame: bad}]}));
});

test("profile frame routes validate the raster and return the exact stored capture", async () => {
  const {registerProfileHistoryRoutes, rasterPng} = await import("../src/profileHistoryRoutes");
  const handlers = new Map<string, (req: Request, res: Response) => Promise<void>>();
  const app = Object.fromEntries(["get", "put", "post"].map(method => [method,
    (path: string, _auth: unknown, handler: never) => handlers.set(`${method} ${path}`, handler)])) as unknown as Express;
  let payload: Record<string, unknown> | undefined, result = "1", status = 200, body: Record<string, unknown> = {};
  registerProfileHistoryRoutes(app, (() => undefined) as never, (res, error) => res.status((error as ConfigError).status ?? 500).json({}),
    async (_sql, input) => { payload = input as Record<string, unknown>; return result; });
  const res = {sendStatus(code: number) { status = code; return this; }, status(code: number) { status = code; return this; },
    set() { return this; }, json(value: Record<string, unknown>) { body = value; return this; }} as unknown as Response;
  const ids = {id: "01234567-89ab-4cde-8123-456789abcdef", runId: "11234567-89ab-4cde-8123-456789abcdef"};
  const raster = Buffer.from(new Uint16Array([100, 200, 300, 400]).buffer).toString("base64");
  const scope = {equipmentId: 3, region: "Glasgow", technologyNode: "7nm"};
  const capture = {...ids, ...scope, patternKey: "box", pass: 2, width: 2, height: 2, raster,
    bounds: {x_start: 0, x_end: 1, y_start: 0, y_end: 1}, liveview: null};
  const save = handlers.get("post /api/processing/profile-history/frames")!;
  await save({body: capture} as Request, res);
  assert.equal(status, 201);
  assert.equal(payload?.raster, raster);
  assert.equal(payload?.runId, ids.runId);
  for (const change of [{raster: raster.slice(4)}, {width: 3}, {runId: "x"}, {pass: -1}]) {
    await save({body: {...capture, ...change}} as Request, res);
    assert.equal(status, 422, JSON.stringify(change));
  }
  result = "0";
  await save({body: capture} as Request, res);
  assert.equal(status, 409);

  const load = handlers.get("get /api/processing/profile-history/frames/:id")!;
  const request = {params: {id: ids.id}, query: {...scope, equipmentId: "3", runId: ids.runId}} as unknown as Request;
  result = JSON.stringify({pass: 2, width: 2, height: 2, bounds: capture.bounds, liveview: null, raster});
  await load(request, res);
  assert.equal(body.source, "raster");
  assert.equal(body.image, rasterPng(Buffer.from(raster, "base64"), 2, 2));
  assert.doesNotThrow(() => parseProfileDocument({samples: [sample(0, {imageData: body.image, imageWidth: 2, imageHeight: 2})]}),
    "the rendered raster is a valid PNG");
  result = JSON.stringify({pass: 2, width: 2, height: 2, bounds: capture.bounds, raster: null,
    liveview: {image, width: 168, height: 139, bounds: capture.bounds}});
  // Immutable frames are cached by ID. Exercise a second frame, then the
  // existence check on a cache hit and its eviction after deletion.
  const second = {...request, params: {id: "21234567-89ab-4cde-8123-456789abcdef"}} as Request;
  await load(second, res);
  assert.equal(body.source, "liveview");
  assert.equal(body.image, image);
  result = "t";
  body = {};
  await load(second, res);
  assert.equal(body.image, image);
  result = "f";
  await load(second, res);
  assert.equal(status, 404);
});

test("diagnostics are saved separately and unresolved profiles cannot be bound", async()=>{
  const {registerProfileHistoryRoutes} = await import("../src/profileHistoryRoutes");
  const handlers = new Map<string,(req:Request,res:Response)=>Promise<void>>();
  const app = Object.fromEntries(["get","put","post"].map(method=>[method,
    (path:string,_auth:unknown,handler:never)=>handlers.set(method+path,handler)])) as unknown as Express;
  let sql = "";
  registerProfileHistoryRoutes(app, (()=>undefined) as never, (_,error)=>{throw error;},
    async statement=>{sql = statement; return "1";});
  const detection = {config:{enabled:true,adaptive:true,manual:true,baseline:5,warning:10,flat:20,changing:20,extension:10},
    pass:1,valid:1,since:1,limit:20,warning:10,repeated:0,threshold:2,variation:0,corrected:0,changing:false,
    quality:"NO_STRUCTURE_DETECTED",transitions:[],candidates:[],extensions:[],rejected:[]};
  const body = {equipmentId:3,region:"Glasgow",technologyNode:"7nm",patternKey:"box",
    runId:"01234567-89ab-4cde-8123-456789abcdef",samples:[sample(0),sample(1)],detection};
  assert.throws(()=>parseProfileDocument(body));
  const route = handlers.get("post/api/processing/profile-history/diagnostics")!;
  await route({body} as Request,{sendStatus:()=>{}} as unknown as Response);
  assert.match(sql,/INSERT INTO ionbeam_asset.profile_diagnostic/);
  assert.doesNotMatch(sql,/pattern_gray_profile/);
  const manual = {...detection,quality:"PARTIAL",transitions:[{pass:1,direction:"Oxide → Metal",source:"manual"}]};
  assert.deepEqual(parseProfileDocument({...body,detection:manual}).detection,manual);
  assert.throws(()=>parseProfileDocument({...body,detection:{...manual,quality:"VALID"}}));
});
