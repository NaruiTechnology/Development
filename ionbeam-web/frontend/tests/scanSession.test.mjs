import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { Provider } from "react-redux";
import { act, create } from "react-test-renderer";
import { createServer } from "vite";

test("an expired scan session can sign in and retry a raster preview", async () => {
  const original = { window: globalThis.window, fetch: globalThis.fetch };
  const vite = await createServer({
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: "custom",
  });
  let renderer;
  try {
    let token = "expired";
    let account = { ok: true, registered: true, session_expired: true, user: null };
    let signIns = 0;
    let queueAttempts = 0;
    globalThis.window = {
      location: { hostname: "example.test", host: "example.test", port: "", protocol: "http:" },
      localStorage: {
        getItem: key => key === "ionbeam:adminUser" ? JSON.stringify({ session_token: token }) : null,
      },
      addEventListener() {}, removeEventListener() {}, setTimeout, clearTimeout, setInterval, clearInterval,
    };
    globalThis.fetch = async (url, init) => {
      if (String(url).endsWith("/auth/current-account")) {
        assert.equal(init.headers["X-Iobeam-Auth"], token);
        return { ok: true, json: async () => account };
      }
      if (init?.method === "POST" && String(url).includes("/api/scan/queues")) queueAttempts++;
      return { ok: false, status: 404, json: async () => ({}) };
    };
    const { store } = await vite.ssrLoadModule("/src/store/index.ts");
    const { ScanControls } = await vite.ssrLoadModule("/src/components/ScanControls.tsx");
    const { setPreview } = await vite.ssrLoadModule("/src/store/scanSlice.ts");
    store.dispatch({ type: "status/defaults/fulfilled", payload: { is_production: false, raster: {}, vector: {} } });
    store.dispatch(setPreview(true));

    const layout = () => React.createElement(Provider, { store },
      React.createElement(ScanControls, { kind: "raster", sessionToken: token, onRequestSignIn: () => signIns++ }));
    const button = label => renderer.root.findAllByType("button").find(node => node.children.includes(label));
    const alerts = () => renderer.root.findAllByProps({ role: "alert" });
    await act(async () => { renderer = create(layout()); });
    assert.equal(button("Scan").props.disabled, false);
    await act(async () => { await button("Scan").props.onClick(); });
    assert.equal(queueAttempts, 0);
    assert.equal(store.getState().scan.phase, "idle");
    assert.match(JSON.stringify(alerts().map(node => node.findByType("span").children)), /Session expired/);
    await act(async () => { button("Sign in").props.onClick(); });
    assert.equal(signIns, 1);

    token = "renewed";
    account = { ok: true, registered: true, user: { is_active: true, role: 1 } };
    await act(async () => { renderer.update(layout()); });
    assert.equal(button("Sign in"), undefined);
    await act(async () => { await button("Scan").props.onClick(); });
    assert.equal(queueAttempts, 1);

    account = { ok: true, registered: true, user: { is_active: true, role: 0 } };
    await act(async () => { await button("Scan").props.onClick(); });
    assert.equal(queueAttempts, 1);
    assert.match(store.getState().scan.errorMessage, /requires SuperUser/);
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    Object.assign(globalThis, original);
    await vite.close();
  }
});
