import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createServer} from "vite";

test("fixture replay retains the exact PNG belonging to every measured frame", async () => {
  const previous = Object.fromEntries(["window", "document", "fetch", "createImageBitmap"].map(key => [key, globalThis[key]]));
  const names = Array.from({length: 11}, (_, index) => `${index + 1}.png`);
  const files = new Map(names.map(name => [name, readFileSync(new URL(`../../../unitest/Profile/${name}`, import.meta.url))]));
  globalThis.window = {location: {hostname: "example.test", host: "example.test", protocol: "http:"},
    localStorage: {getItem: () => null}, setTimeout: callback => setTimeout(callback, 0), clearTimeout};
  globalThis.fetch = async input => {
    const path = new URL(String(input), "http://example.test").pathname;
    if (path.endsWith("/profile-images")) return Response.json({images: names});
    const name = decodeURIComponent(path.split("/").at(-1));
    return new Response(files.get(name), {headers: {"Content-Type": "image/png"}});
  };
  globalThis.createImageBitmap = async () => ({width: 168, height: 139, close() {}});
  globalThis.document = {createElement: () => ({getContext: () => ({drawImage() {},
    getImageData: (_x, _y, width, height) => ({data: new Uint8ClampedArray(width * height * 4).fill(127)})})})};
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  try {
    const {replayProfileImages, loadVirtualProfileSpecimen, profileSnapshotCandidateIndices} = await vite.ssrLoadModule("/src/lib/profileGray.ts");
    const samples = [];
    await replayProfileImages(new AbortController().signal, sample => samples.push(sample));
    assert.equal(samples.length, 11);
    for (const [index, sample] of samples.entries()) {
      assert.equal(sample.image, names[index]);
      assert.equal(sample.imageData, `data:image/png;base64,${files.get(names[index]).toString("base64")}`);
      assert.deepEqual([sample.imageWidth, sample.imageHeight], [168, 139]);
    }
    const specimen = await loadVirtualProfileSpecimen(new AbortController().signal);
    const selected = specimen.measure(8, 1);
    assert.equal(selected.image, "9.png");
    assert.equal(selected.imageData, `data:image/png;base64,${files.get("9.png").toString("base64")}`);
    const transition = [0, 0, 3, 3].map((gray, pass) => ({pass, estimatedDepthNM: null, grayLevel: gray,
      referenceRelativeGray: gray, contrastJump: pass === 0 ? null : pass === 2 ? 2.5 : 0,
      referenceThreshold: pass === 0 ? null : 3, regions: []}));
    assert.deepEqual(profileSnapshotCandidateIndices(transition.slice(0, 3), [false, false, false]), []);
    assert.deepEqual(profileSnapshotCandidateIndices(transition, [false, false, false, false]), [2],
      "a transition confirmed by a later frame uses the previous frame's image");
    const {default: reducer, profileRunStarted, profileSampleRecorded, profileSnapshotAttached} = await vite.ssrLoadModule("/src/store/exposureSlice.ts");
    let state = reducer(undefined, profileRunStarted({key: "profile", patternKey: "solidBox"}));
    for (const sample of transition) state = reducer(state, profileSampleRecorded({key: "profile", sample}));
    const capture = {image: samples[8].imageData, width: 1, height: 1,
      bounds: {x_start: 0, x_end: 1, y_start: 0, y_end: 1}};
    state = reducer(state, profileSnapshotAttached({key: "profile", pass: 2, snapshot: capture}));
    assert.equal(state.profileSeries.profile.samples[2].snapshot.image, samples[8].imageData);
    assert.equal(state.profileSeries.profile.samples[3].snapshot, undefined, "confirmation does not move the snapshot to the later pass");
  } finally {
    await vite.close();
    Object.assign(globalThis, previous);
  }
});
