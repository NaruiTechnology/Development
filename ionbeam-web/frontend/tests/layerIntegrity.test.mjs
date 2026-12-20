import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "vite";

test("Interconnect integrity requires independent physical evidence for the effective profile", async t => {
  const vite = await createServer({configFile: false, server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  t.after(() => vite.close());
  const {layerIntegrity} = await vite.ssrLoadModule("/src/lib/layerIntegrity.ts");
  const {profileMetalNumbers, savedLayerType} = await vite.ssrLoadModule("/src/lib/layerType.ts");
  assert.equal(savedLayerType("via", []), "Via");
  const layers = ["Metal", "Via", "DummyM", "Metal"];
  const review = (data, stack = layers) => layerIntegrity(stack, profileMetalNumbers(stack, 8), "7nm", JSON.stringify(data));
  const empty = review({});
  assert.equal(empty.status, "UNKNOWN");
  assert.equal(empty.parents[2], 7);
  const data = empty.template;
  data.corner = "typical";
  data.vias[2] = {upper: 8, lower: 7, connected: true};
  data.dummy[3].plane = 7;
  for (const key in data.keepout_overlap) data.keepout_overlap[key] = false;
  Object.assign(data.pdk_bindings, {pitch_nm: 40, min_width_nm: 18, min_space_nm: 18,
    density_window_um: 10, density_bounds: [0.2, 0.7], max_coupling_cap_ratio: 0.1});
  Object.assign(data.measured, data.pdk_bindings, {mask_compatible: true});
  assert.equal(review(data).status, "PASS");
  for (const [group, changes] of Object.entries({
    measured: {pitch_nm: 41, min_width_nm: 17, min_space_nm: 17, mask_phases: 2, mask_compatible: false,
      density_bounds: [0.1, 0.7], max_coupling_cap_ratio: 0.2},
    keepout_overlap: Object.fromEntries(Object.keys(data.keepout_overlap).map(k => [k, true])),
    vias: {2: {upper: 8, lower: 6, connected: true}}, dummy: {3: {plane: 8}}
  })) {
    for (const [key, value] of Object.entries(changes))
      assert.equal(review({...data, [group]: {...data[group], [key]: value}}).status, "FAIL", key);
  }
  assert.equal(review({...data, dummy: {3: {derived: true}}}).status, "PASS");
  assert.equal(review({...data, node: "5nm"}).status, "FAIL");
  assert.equal(review({...data, vias: {2: {connected: false}}}).status, "FAIL");
  assert.equal(review({...data, measured: {...data.measured, density_window_um: 5}}).status, "UNKNOWN");
  assert.equal(review(data, [...layers, "Oxide", "Metal"]).status, "UNKNOWN");
  assert.equal(review(data, ["Metal", "Via"]).status, "UNKNOWN");
  // The inserted example matches the stack, passes only as illustration and is visibly marked EXAMPLE.
  const filled = review({}).example;
  assert.match(filled.corner, /^EXAMPLE/);
  assert.equal(review(filled).status, "PASS");
  assert.equal(review(filled, ["Metal", "DummyM", "Metal"]).checks["DummyM #2 → M7"], "FAIL");
  const stackedExample = review({}, ["Metal", "DummyM", "Metal"]).example;
  assert.equal(review(stackedExample, ["Metal", "DummyM", "Metal"]).checks["DummyM #2 → M7"], "PASS");
  assert.equal(layerIntegrity(layers, profileMetalNumbers(layers, 8), "7nm", "{broken").checks.JSON, "FAIL");
  assert.equal(review({...data, corner: ""}).status, "UNKNOWN");
  assert.equal(review({...data, dummy: {}}).status, "UNKNOWN");
  // Metal → DummyM → Metal with no via level is a vertical stack of fill, which is rejected unless the fill is
  // typed with its plane. Derived fill and unverified fill do not qualify.
  const sandwich = ["Metal", "DummyM", "Metal"];
  const stacked = review({}, sandwich);
  assert.equal(stacked.checks["DummyM #2 → M7"], "FAIL");
  assert.equal(stacked.status, "FAIL");
  const typed = {...data, vias: {}, dummy: {2: {derived: true}}};
  assert.equal(review(typed, sandwich).checks["DummyM #2 → M7"], "FAIL");
  assert.notEqual(review({...typed, dummy: {2: {plane: 7}}}, sandwich).checks["DummyM #2 → M7"], "FAIL");
  assert.equal(review({...typed, dummy: {2: {plane: 8}}}, sandwich).checks["DummyM #2 → M7"], "FAIL");
  // The same fill after a via level is ordinary co-planar fill.
  assert.notEqual(review({}, ["Metal", "Via", "DummyM", "Metal"]).checks["DummyM #3 → M7"], "FAIL");
  // The reference stack Metal → Via → Metal asks for its via evidence rather than reporting a missing level.
  const reference = review({}, ["Metal", "Via", "Metal"]);
  assert.equal(reference.checks["Via #2 · M8 → M7"], "UNKNOWN");
  assert.equal(reference.checks["M8 → M7 · Via"], undefined);
});
