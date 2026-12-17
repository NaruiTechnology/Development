import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { Provider } from "react-redux";
import { act, create } from "react-test-renderer";
import { createServer } from "vite";

test("Scan restores the region and equipment after remounting", async () => {
  const previous = { window: globalThis.window, fetch: globalThis.fetch };
  const beijing = "Beijing(北京)";
  const shanghai = "Shanghai(上海)";
  const idKey = "ionbeam:selectedEquipmentId";
  const regionKey = "ionbeam:selectedEquipmentRegion";
  const storage = new Map([[idKey, "3"]]);
  let equipment = [
    { id: 3, name: "Beijing 1", site: beijing },
    { id: 6, name: "   ", site: shanghai },
    { id: 7, name: "", site: shanghai },
    { id: 8, name: null, site: shanghai },
    { id: 4, name: "Shanghai 1", site: shanghai },
    { id: 5, name: "Shanghai 2", site: shanghai },
  ];
  globalThis.window = Object.assign(new EventTarget(), {
    location: { hostname: "example.test", port: "", protocol: "http:", host: "example.test" },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    setTimeout, clearTimeout, setInterval, clearInterval,
  });
  globalThis.fetch = async url => String(url).endsWith("/api/admin/iobeam/equipment")
    ? Response.json({ ok: true, equipment })
    : Response.json({ ok: true });
  const vite = await createServer({
    server: { middlewareMode: true, watch: null, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
    appType: "custom",
  });
  let renderer;
  try {
    const { store } = await vite.ssrLoadModule("/src/store/index.ts");
    const { ScanControls } = await vite.ssrLoadModule("/src/components/ScanControls.tsx");
    const controls = React.createElement(Provider, { store }, React.createElement(ScanControls, { kind: "raster" }));
    const selectors = () => renderer.root.findAllByProps({ className: "scan-equipment-field" })
      .map(field => field.findByType("select"));
    const selectedValues = () => selectors().map(field => field.props.value);
    const select = (index, value) => act(async () => {
      selectors()[index].props.onChange({ target: { value } });
    });
    const remount = async () => {
      if (renderer) await act(async () => renderer.unmount());
      await act(async () => { renderer = create(controls); });
    };

    await remount();
    assert.deepEqual(selectedValues(), [beijing, "3"], "restore an older equipment-only preference");
    await select(0, shanghai);
    assert.deepEqual(selectedValues(), [shanghai, "4"]);
    assert.deepEqual(selectors()[1].findAllByType("option").map(option => option.children.join("")),
      ["Shanghai 1", "Shanghai 2"]);
    await select(1, "5");
    assert.equal(storage.get(idKey), "5");
    assert.deepEqual(JSON.parse(storage.get(regionKey)), {id: 5, region: shanghai});
    await remount();
    assert.deepEqual(selectedValues(), [shanghai, "5"]);

    equipment = equipment.filter(row => row.id !== 5);
    await remount();
    assert.deepEqual(selectedValues(), [shanghai, "4"]);
    equipment = equipment.filter(row => row.id !== 4);
    await remount();
    assert.deepEqual(selectedValues(), [shanghai, ""]);
    assert.equal(storage.has(idKey), false);
    await remount();
    assert.deepEqual(selectedValues(), [shanghai, ""], "keep the region without available equipment");
  } finally {
    if (renderer) await act(async () => renderer.unmount());
    await vite.close();
    Object.assign(globalThis, previous);
  }
});
