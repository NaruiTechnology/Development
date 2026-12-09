import assert from "node:assert/strict";
import test from "node:test";
import {createServer} from "vite";

test("saved plot loading delegates to the worker and cancels outstanding work", async () => {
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
    let reads = 0;
    globalThis.fetch = async (endpoint, options) => {
      assert.equal(endpoint, request.endpoint);
      assert.deepEqual(options.headers, request.headers);
      reads++;
      return Response.json({document: {samples: [sample]}});
    };
    const {loadSavedProfile} = await vite.ssrLoadModule("/src/lib/savedProfileLoader.ts");
    const loaded = await loadSavedProfile(request, new AbortController().signal);
    assert.deepEqual(loaded.samples, [sample]);
    assert.equal(workers[0].terminated, true);

    const controller = new AbortController();
    const aborted = loadSavedProfile(request, controller.signal);
    controller.abort();
    await assert.rejects(aborted, {name: "AbortError"});
    assert.equal(workers[1].terminated, true);
    assert.equal(reads, 1);
  } finally {
    Object.assign(globalThis, original);
    await vite.close();
  }
});
