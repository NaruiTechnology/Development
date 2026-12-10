import assert from "node:assert/strict";
import test from "node:test";
import {createServer} from "vite";

test("saved plot loading reuses one worker, cancels outstanding work and skips unchanged plots", async () => {
  const original = {Worker: globalThis.Worker, self: globalThis.self, fetch: globalThis.fetch};
  const vite = await createServer({configFile: false, server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  const workers = [];
  const scope = {};
  try {
    globalThis.self = scope;
    await vite.ssrLoadModule("/src/workers/savedProfile.worker.ts");
    globalThis.Worker = class {
      constructor(url, options) {
        assert.match(url.pathname, /savedProfile\.worker\.ts$/);
        assert.equal(options.type, "module");
        workers.push(this);
      }
      postMessage(data) {
        queueMicrotask(() => {
          if (this.terminated) return;
          scope.postMessage = result => this.onmessage({data: result});
          void scope.onmessage({data});
        });
      }
      terminate() { this.terminated = true; }
    };
    const sample = {pass: 0, grayLevel: 80, contrastJump: null, referenceThreshold: null};
    const request = {endpoint: "http://example.test/profile-history", headers: {"X-Iobeam-Auth": "test-token"}};
    const version = "0123456789abcdef0123456789abcdef";
    let reads = 0, current = version, sent = [], lastSignal;
    globalThis.fetch = async (endpoint, options) => {
      assert.equal(endpoint, request.endpoint);
      lastSignal = options.signal;
      sent.push(options.headers);
      reads++;
      if (options.headers["If-None-Match"] === `"${current}"`) return new Response(null, {status: 304});
      return Response.json({document: {samples: [{...sample, grayLevel: current === version ? 80 : 90}]}, version: current});
    };
    const {loadSavedProfile} = await vite.ssrLoadModule("/src/lib/savedProfileLoader.ts");
    const loaded = await loadSavedProfile(request, new AbortController().signal);
    assert.deepEqual(loaded.samples, [sample]);
    assert.deepEqual(sent.at(-1), request.headers, "the first read is unconditional");

    const reloaded = await loadSavedProfile(request, new AbortController().signal);
    assert.equal(reloaded, loaded, "an unchanged plot keeps the same series object");
    assert.deepEqual(sent.at(-1), {...request.headers, "If-None-Match": `"${version}"`});

    current = "fedcba9876543210fedcba9876543210";
    const changed = await loadSavedProfile(request, new AbortController().signal);
    assert.notEqual(changed, loaded);
    assert.equal(changed.samples[0].grayLevel, 90, "a changed plot is read in full");

    const controller = new AbortController();
    const aborted = loadSavedProfile(request, controller.signal);
    controller.abort();
    await assert.rejects(aborted, {name: "AbortError"});
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(reads, 4);
    assert.equal(lastSignal.aborted, true, "aborting cancels the worker's request");
    assert.equal(workers.length, 1, "every read shares one worker");
    assert.equal(workers[0].terminated, undefined);

    assert.equal(await loadSavedProfile(request, new AbortController().signal), changed);
  } finally {
    Object.assign(globalThis, original);
    await vite.close();
  }
});
