import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { createServer } from "vite";

const profileDirectory = new URL("../../../unitest/Profile/", import.meta.url);

/** Minimal PNG reader for the 8-bit, non-interlaced Profile fixtures. Returns the browser's luma formula per pixel. */
function decodePng(buffer) {
  assert.deepEqual([...buffer.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  let offset = 8, width = 0, height = 0, colorType = 0;
  const data = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("latin1", offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4); colorType = body[9];
      assert.equal(body[8], 8, "8-bit samples only");
      assert.equal(body[12], 0, "non-interlaced only");
    } else if (type === "IDAT") data.push(body);
    offset += length + 12;
  }
  const channels = {0: 1, 2: 3, 6: 4}[colorType];
  assert.ok(channels, `unsupported PNG color type ${colorType}`);
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const rows = [];
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Uint8Array.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    const above = rows[y - 1] ?? new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? line[i - channels] : 0, b = above[i], c = i >= channels ? above[i - channels] : 0;
      const predictor = [0, a, b, (a + b) >> 1, (() => {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      })()][filter];
      line[i] = (line[i] + predictor) & 255;
    }
    rows.push(line);
  }
  const gray = new Float64Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = x * channels, r = rows[y][p];
      const [g, b, alpha] = channels === 1 ? [r, r, 255] : [rows[y][p + 1], rows[y][p + 2], channels === 4 ? rows[y][p + 3] : 255];
      gray[y * width + x] = (0.2126 * r + 0.7152 * g + 0.0722 * b) * alpha / 255;
    }
  }
  return {gray, width, height};
}

async function load() {
  const vite = await createServer({configFile: false, server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  const profile = await vite.ssrLoadModule("/src/lib/profileGray.ts");
  const materials = await vite.ssrLoadModule("/src/lib/materialGrayLookup.ts");
  return {vite, profile, materials};
}

/** A window of vertical stripes: `lines` bright columns of `lineGray` on a `floorGray` field. */
function stripes(width, height, floorGray, lineGray, lines) {
  const pixels = new Float64Array(width * height).fill(floorGray);
  const span = width / (lines * 2 + 1);
  for (let line = 0; line < lines; line++) {
    for (let y = 0; y < height; y++) {
      for (let x = Math.round((2 * line + 1) * span); x < Math.round((2 * line + 2) * span); x++) pixels[y * width + x] = lineGray;
    }
  }
  return pixels;
}

const MATERIALS = [
  {name: "Si", brightness: 1, grayValueRange: [70, 100]},
  {name: "SiO2", brightness: 1, grayValueRange: null},
  {name: "Pt", brightness: 2.8529, grayValueRange: [230, 255]},
  {name: "Au", brightness: 2.6471, grayValueRange: [210, 240]},
  {name: "Al", brightness: 1.4706, grayValueRange: [110, 140]},
  {name: "Cu", brightness: 1.8824, grayValueRange: [140, 180]},
];

test("Profile fixtures separate the stripe pair at 5–6 from bright metal at 9–11", async () => {
  const {vite, profile, materials} = await load();
  try {
    const comparison = new profile.ProfileComparison();
    const samples = [];
    for (let frame = 1; frame <= 11; frame++) {
      const {gray, width, height} = decodePng(readFileSync(new URL(`${frame}.png`, profileDirectory)));
      samples.push({image: `${frame}.png`, replayIndex: frame - 1, recordedDepthNM: null, ...comparison.measure(gray, width, height)});
    }
    const {profileBoundaries, recessPassCount} = await vite.ssrLoadModule("/src/lib/profileEndpoint.ts");
    const boundaries = profileBoundaries(samples);
    const target = boundaries.findIndex(boundary => boundary.pass === 4);
    assert.ok(target >= 0);
    const span = boundaries[target + 1].pass - boundaries[target].pass;
    assert.equal(boundaries[target].pass + recessPassCount(35, null, null, null, span), 5);
    const minimumRatio = materials.weakestMetalRatio(MATERIALS);
    assert.equal(minimumRatio, 1.4706);
    const evidence = samples.map((_, index) => profile.profileMetalEvidence(samples, index, minimumRatio));
    assert.deepEqual(evidence.map(item => item.stripeAxis ?? "-"),
      ["-", "-", "-", "-", "X", "X", "-", "-", "X", "X", "X"]);
    assert.equal(evidence[4].confirmed, true);
    assert.equal(evidence[5].stripeAxis, "X");
    assert.ok(profile.profileSnapshotCandidateIndices(samples.slice(0, 6), []).includes(4));
    const weak = samples[4], strong = samples[5];
    const onset = pair => profile.profileMetalEvidenceSeries([samples[3], ...pair], minimumRatio)[1].confirmed;
    assert.equal(onset([weak, weak]), false);
    assert.equal(onset([weak, comparison.alignmentGap(), strong]), false);
    assert.equal(onset([weak, {...strong, structure: {...strong.structure, stripeX: 0, stripeY: 6}}]), false);
    const horizontal = [5, 6].map(n => {
      const {gray, width, height} = decodePng(readFileSync(new URL(`${n}.png`, profileDirectory)));
      // Preserve the same 120 × 71 signal window when transposing into the middle half.
      const transposed = new Float64Array(height * 240);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) transposed[(x + 36) * height + y] = gray[y * width + x];
      return comparison.measure(transposed, height, 240, {left: 34 / height, right: 105 / height});
    });
    assert.ok(horizontal[1].structure.stripeY > horizontal[0].structure.stripeY);
    assert.equal(profile.profileMetalEvidenceSeries([samples[3], ...horizontal], minimumRatio)[1].stripeAxis, "Y");
    assert.deepEqual(evidence.map(item => item.metalLike), [false, false, false, false, true, true, false, false, true, true, true]);
    assert.deepEqual(evidence.flatMap((item, index) => item.onset ? [index + 1] : []), [5, 9]);
    assert.deepEqual(evidence.slice(8).map(item => item.confirmed), [true, false, false]);
    const {profileLayerTypes, profileMetalNumbers, savedLayerType} = await vite.ssrLoadModule("/src/lib/layerType.ts");
    assert.deepEqual(profileLayerTypes([null]), ["Oxide"], "the legacy default remains Oxide");
    assert.deepEqual(profileLayerTypes([null], "Metal"), ["Metal"], "the selected start layer seeds unmeasured frames");
    const layers = profileLayerTypes(evidence);
    // Frames 7–8 are the dark dielectric of the via level between M8 and M7. They have no metal contrast
    // (gray 49 against 75 at M8 and 63–80 at M7), so they cannot be dummy metal fill.
    assert.deepEqual(layers, [...Array(4).fill("Oxide"), "Metal", "Metal", "Via", "Via", "Metal", "Metal", "Metal"]);
    assert.deepEqual(profileMetalNumbers(layers, 8), [...Array(4).fill(undefined), 8, 8, undefined, undefined, 7, 7, 7]);
    const metalStartLayers = profileLayerTypes(evidence, "Metal");
    assert.deepEqual(metalStartLayers, ["Metal", ...Array(3).fill("Oxide"), "Metal", "Metal", "Via", "Via", "Metal", "Metal", "Metal"]);
    assert.deepEqual(profileMetalNumbers(metalStartLayers, 8), [8, undefined, undefined, undefined, 7, 7, undefined, undefined, 6, 6, 6]);
    const flatSignal = [100, 100, 100, 80, 80, 80, 110, 110, 110].map((value, index, values) => ({
      pass: index, estimatedDepthNM: null, grayLevel: 120, referenceRelativeGray: value,
      contrastJump: index ? value - values[index - 1] : null, referenceThreshold: 2, regions: [],
      structure: {floor: 120, peak: 121, brightFraction: 0.5, stripeX: 0, stripeY: 0},
    }));
    const flatEvidence = profile.profileMetalEvidenceSeries(flatSignal);
    assert.ok(flatEvidence.every(item => !item?.metalLike), "this case has no structural metal evidence");
    const grayBoundaryLayers = profileLayerTypes(flatEvidence, "Metal", flatSignal);
    assert.deepEqual(grayBoundaryLayers, ["Metal", "Metal", "Metal", "Oxide", "Oxide", "Oxide", "Metal", "Metal", "Metal"]);
    assert.deepEqual(profileMetalNumbers(grayBoundaryLayers, 8), [8, 8, 8, undefined, undefined, undefined, 7, 7, 7]);
    const {layerRuns} = await vite.ssrLoadModule("/src/lib/layerType.ts");
    assert.deepEqual(layerRuns(layers), [{layer: "Oxide", first: 0, last: 3}, {layer: "Metal", first: 4, last: 5},
      {layer: "Via", first: 6, last: 7}, {layer: "Metal", first: 8, last: 10}]);
    const shifted = [samples[0], ...samples, ...samples.slice(6)];
    const repeated = profileLayerTypes(profile.profileMetalEvidenceSeries(shifted, minimumRatio));
    assert.deepEqual(repeated, ["Oxide", ...layers, ...layers.slice(6)]);
    assert.deepEqual(profileMetalNumbers(repeated, 4).filter(n => n !== undefined), [4, 4, 3, 3, 3, 2, 2, 2]);
    for (const symbol of ["Al", "AU", "Pt", "Cu"]) assert.equal(savedLayerType(symbol, MATERIALS), "Metal");
    assert.equal(savedLayerType("Oxid", MATERIALS), "Oxide");
    // Margins around the 1.47 threshold: the strongest early frame stays well below it, metal frames well above.
    assert.ok(Math.max(...evidence.slice(0, 8).map(item => item.ratio)) < 1.35);
    assert.ok(Math.min(...evidence.slice(8).map(item => item.ratio)) > 1.7);
    // Absolute matching of the window median fails twice: the bare surface (frame 1, median 114) lands inside Al's
    // range, while the metal frames 9-11 (medians 63-80, dielectric between the lines) match no metal range.
    const metals = materials.metalMaterials(MATERIALS);
    for (const index of [6, 7]) {
      assert.equal(profile.closestProfileMaterial(samples[index], MATERIALS, minimumRatio), "");
    }
    for (const index of [8, 9, 10]) {
      assert.equal(profile.closestProfileMaterial(samples[index], MATERIALS, minimumRatio), "Cu");
    }
    const distance = index => materials.nearestGrayMaterials(samples[index].grayLevel, metals).distance;
    assert.equal(distance(0), 0);
    assert.ok([8, 9, 10].every(index => distance(index) > 0));
    // The ratio of frames 9-11 (1.8-2.0) is closest to Cu's table brightness.
    assert.equal(materials.nearestMetalByRatio(evidence[8].ratio, MATERIALS).name, "Cu");
  } finally {
    await vite.close();
  }
});

test("metal-like contrast ignores detector gain and a bright rim around a flat dark floor", async () => {
  const {vite, profile} = await load();
  try {
    const measure = pixels => new profile.ProfileComparison().measure(pixels, 120, 100);
    const metal = measure(stripes(120, 100, 40, 90, 6));
    const dimmed = measure(stripes(120, 100, 20, 45, 6));
    assert.equal(profile.profileMetalContrast(metal).metalLike, true);
    assert.equal(profile.profileMetalContrast(dimmed).metalLike, true);
    assert.ok(Math.abs(profile.profileMetalContrast(metal).ratio - profile.profileMetalContrast(dimmed).ratio) < 0.1);
    // Flat floor: no bright population, so the contrast is not metal.
    assert.equal(profile.profileMetalContrast(measure(new Float64Array(120 * 100).fill(50))).metalLike, false);
    // Faint stripes under the weakest metal ratio are not metal.
    assert.equal(profile.profileMetalContrast(measure(stripes(120, 100, 70, 80, 6))).metalLike, false);
    // Very low signal does not become metal just because the ratio of tiny numbers is large.
    assert.equal(profile.profileMetalContrast(measure(stripes(120, 100, 2, 6, 6))).metalLike, false);
    // A few bright pixels are not a layer.
    const speckle = new Float64Array(120 * 100).fill(40);
    for (let index = 0; index < speckle.length; index += 40) speckle[index] = 200;
    assert.equal(profile.profileMetalContrast(measure(speckle)).metalLike, false);
  } finally {
    await vite.close();
  }
});

test("onset needs a preceding frame without metal contrast and skips frames without a measurement", async () => {
  const {vite, profile} = await load();
  try {
    const comparison = new profile.ProfileComparison();
    const frame = (floor, line) => ({...comparison.measure(stripes(120, 100, floor, line, 6), 120, 100)});
    const plain = frame(50, 55), metal = frame(40, 90);
    const gap = comparison.alignmentGap();
    const samples = [plain, gap, metal, metal, plain, metal].map((sample, index) => ({pass: index + 1, estimatedDepthNM: index, ...sample}));
    const evidence = samples.map((_, index) => profile.profileMetalEvidence(samples, index));
    assert.equal(evidence[1], null, "alignment gap carries no structure");
    assert.deepEqual(evidence.map(item => item?.onset ?? null), [false, null, true, false, false, true]);
    assert.equal(evidence[2].confirmed, false);
    assert.equal(evidence[3].confirmed, false, "next frame lost the contrast");
    assert.equal(evidence[5].confirmed, false);
    // Plots saved before this feature have no structure and report nothing.
    const {structure, ...legacy} = samples[2];
    assert.equal(profile.profileMetalEvidence([legacy], 0), null);
    assert.equal(profile.profileMetalEvidence([samples[2]], 0).onset, false, "contrast in the first frame is not a transition");
    assert.equal(profile.profileMetalEvidence([legacy, samples[2]], 1).onset, false, "missing structure provides no baseline");
  } finally {
    await vite.close();
  }
});

test("metal brightness helpers come from the Materials table", async () => {
  const {vite, materials} = await load();
  try {
    assert.deepEqual(materials.metalMaterials(MATERIALS).map(material => material.name), ["Pt", "Au", "Al", "Cu"]);
    assert.equal(materials.weakestMetalRatio(MATERIALS.filter(material => material.brightness <= 1)), null);
    assert.equal(materials.nearestMetalByRatio(1.5, MATERIALS).name, "Al");
    assert.equal(materials.nearestMetalByRatio(2.7, MATERIALS).name, "Au");
    assert.equal(materials.nearestMetalByRatio(1.5, []), null);
    const withoutRanges = MATERIALS.map(material => ({...material, grayValueRange: null}));
    assert.equal(materials.weakestMetalRatio(withoutRanges), materials.weakestMetalRatio(MATERIALS));
    assert.equal(materials.nearestMetalByRatio(1.9, withoutRanges).name, "Cu");
    for (const gray of [49, 105, null]) assert.deepEqual(materials.grayRangeMatches(gray, MATERIALS), []);
    assert.deepEqual(materials.grayRangeMatches(140, MATERIALS).map(m => m.name), ["Al", "Cu"]);
  } finally {
    await vite.close();
  }
});

test("metal evidence for a whole plot matches per-frame evidence, including gaps and older frames", async () => {
  const vite = await createServer({configFile: false, server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  try {
    const {profileMetalEvidence, profileMetalEvidenceSeries} = await vite.ssrLoadModule("/src/lib/profileGray.ts");
    let seed = 7;
    const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let run = 0; run < 40; run++) {
      const samples = Array.from({length: Math.floor(random() * 60)}, (_, pass) => {
        const base = {pass, estimatedDepthNM: null, grayLevel: 80, contrastJump: null, referenceRelativeGray: null,
          referenceThreshold: null, regions: []};
        // Some frames have no measurement (alignment gaps, plots saved before metal detection).
        if (random() < 0.3) return base;
        const floor = 20 + random() * 60;
        return {...base, structure: {floor, peak: floor * (1 + random()), brightFraction: random()}};
      });
      for (const ratio of [1.2, 1.47, 2]) {
        const series = profileMetalEvidenceSeries(samples, ratio);
        assert.equal(series.length, samples.length);
        samples.forEach((_, index) =>
          assert.deepEqual(series[index], profileMetalEvidence(samples, index, ratio), `run ${run} frame ${index}`));
      }
    }
  } finally {
    await vite.close();
  }
});

test("saved replay plots recover stripe layers from embedded or matching fixture pixels", async () => {
  const {vite, profile} = await load();
  const original = {window: globalThis.window, document: globalThis.document, fetch: globalThis.fetch,
    createImageBitmap: globalThis.createImageBitmap, Worker: globalThis.Worker};
  try {
    globalThis.Worker = undefined;
    globalThis.window = {location: {hostname: "example.test"}, localStorage: {getItem: () => null}};
    globalThis.createImageBitmap = async blob => {
      const {width, height, gray} = decodePng(Buffer.from(await blob.arrayBuffer()));
      const data = new Uint8ClampedArray(gray.length * 4);
      gray.forEach((v, i) => {
        data.fill(Math.round(v), 4 * i, 4 * i + 3);
        data[4 * i + 3] = 255;
      });
      return {width, height, data, close() {}};
    };
    globalThis.document = {createElement: () => {
      let bitmap;
      return {getContext: () => ({drawImage(image) { bitmap = image; }, getImageData: () => bitmap})};
    }};
    const {loadSavedProfile} = await vite.ssrLoadModule("/src/lib/savedProfileLoader.ts");
    const {profileLayerTypes} = await vite.ssrLoadModule("/src/lib/layerType.ts");
    const samples = Array.from({length: 11}, (_, replayIndex) => {
      const image = `${replayIndex + 1}.png`;
      const file = readFileSync(new URL(image, profileDirectory));
      const {width, height, gray} = decodePng(file);
      const {structure: {floor, peak, brightFraction}, grayLevel} = new profile.ProfileComparison().measure(gray, width, height);
      return {image, replayIndex, grayLevel, recordedDepthNM: null,
        imageData: "data:image/png;base64," + file.toString("base64"),
        structure: {floor, peak, brightFraction: Number(brightFraction.toFixed(2))}};
    });
    for (const format of ["embedded", "fixture", "legacy", "mismatch"]) {
      const endpoint = "/saved/" + format;
      const stored = structuredClone(samples);
      if (format !== "embedded") stored.forEach(s => {delete s.imageData;});
      if (format === "legacy") stored.forEach(s => {delete s.structure;});
      let requests = 0;
      globalThis.fetch = async path => {
        if (path === endpoint) return Response.json({document: {samples: stored}});
        requests++;
        const name = path.split("/").at(-1);
        return new Response(readFileSync(new URL(format === "mismatch" && name === "5.png" ? "1.png" : name, profileDirectory)));
      };
      const series = await loadSavedProfile({endpoint, headers: {}}, new AbortController().signal);
      assert.equal(requests, format === "embedded" ? 0 : 11);
      assert.deepEqual(series.samples.map(s => s.grayLevel), stored.map(s => s.grayLevel));
      const layers = profileLayerTypes(profile.profileMetalEvidenceSeries(series.samples));
      assert.deepEqual(layers.slice(4, 6), format === "mismatch" ? ["Oxide", "Oxide"] : ["Metal", "Metal"], format);
      assert.deepEqual(layers.slice(8), ["Metal", "Metal", "Metal"]);
    }
  } finally {
    Object.assign(globalThis, original);
    await vite.close();
  }
});

test("full-sequence X/Y scoring detects plateaus, fading layers, rotations and exits without gray jumps", async () => {
  const {vite, profile} = await load();
  try {
    const {profileLayerTypes, profileMetalNumbers} = await vite.ssrLoadModule("/src/lib/layerType.ts");
    const frame = (stripeX, stripeY, relief = 14) => ({
      grayLevel: 80, contrastJump: 0, referenceRelativeGray: 0, referenceThreshold: 3, regions: [],
      structure: {floor: 73, peak: 73 + relief, brightFraction: 0.5, stripeX, stripeY},
    });
    const flat = frame(0, 0), x = frame(5, 0), y = frame(0, 6), weakY = frame(0, 3, 8);
    const sequence = [flat, x, x, x, y, y, weakY, flat, flat, y, weakY, flat, x, x, flat];
    for (const replay of [false, true]) {
      const samples = sequence.map((s, i) => replay
        ? {...s, image: `scan-${100 + i}.png`, replayIndex: i, recordedDepthNM: null}
        : {...s, pass: 100 + i, estimatedDepthNM: null});
      const evidence = profile.profileMetalEvidenceSeries(samples);
      assert.deepEqual(evidence.flatMap((v, i) => v.onset ? [i] : []), [1, 4, 9, 12]);
      const layers = profileLayerTypes(evidence);
      assert.deepEqual(layers, sequence.map(s => s === flat ? "Oxide" : "Metal"));
      assert.deepEqual(profileMetalNumbers(layers, 8, evidence),
        [undefined, 8, 8, 8, 7, 7, 7, undefined, undefined, 6, 6, undefined, 5, 5, undefined]);
      assert.deepEqual(profile.profileSnapshotCandidateIndices(samples.slice(0, 4), []), []);
      assert.deepEqual(profile.profileSnapshotCandidateIndices(samples.slice(0, 6), []), [4]);
    }
    const initial = profile.profileMetalEvidenceSeries([x, x, flat]);
    assert.equal(initial[0].onset, false);
    assert.deepEqual(profileLayerTypes(initial), ["Metal", "Metal", "Oxide"]);
    for (const pair of [[x, y], [weakY, weakY], [x, profileGap(), x], [frame(6, 0, 5), frame(6, 0, 5)]]) {
      const evidence = profile.profileMetalEvidenceSeries([flat, ...pair, flat]);
      assert.ok(!evidence.some(v => v?.confirmed));
    }
    function profileGap() { return new profile.ProfileComparison().alignmentGap(); }
  } finally {
    await vite.close();
  }
});

test("Dark frames between metal planes are Via, never DummyM", async () => {
  const vite = await createServer({configFile: false, server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  try {
    const {profileLayerTypes, layerRuns} = await vite.ssrLoadModule("/src/lib/layerType.ts");
    const plain = {confirmed: false, onset: false, metalLike: false, previousMeasuredIndex: null, stripeAxis: null, contrastConfirmed: false};
    const build = items => {
      const evidence = [];
      let last = null;
      items.forEach(item => {
        if (item === null) { evidence.push(null); return; }
        evidence.push({...plain, ...item, previousMeasuredIndex: last});
        last = evidence.length - 1;
      });
      return evidence;
    };
    const first = {metalLike: true, onset: true, confirmed: true};
    const second = {metalLike: true, onset: true, confirmed: true, contrastConfirmed: true};
    // Nothing above the first metal plane is inferred, however many dark frames precede it.
    // Every measured dark frame between two planes is the via level, with no two-frame limit.
    assert.deepEqual(profileLayerTypes(build([{}, {}, {}, {}, first, {metalLike: true}, {}, {}, {}, second, {metalLike: true}])),
      ["Oxide", "Oxide", "Oxide", "Oxide", "Metal", "Metal", "Via", "Via", "Via", "Metal", "Metal"]);
    // A frame without a measurement inside the gap stays in the same Via run.
    assert.deepEqual(profileLayerTypes(build([first, {}, null, {}, second])),
      ["Metal", "Via", "Via", "Via", "Metal"]);
    // A stripe-only onset without confirmed brightness does not establish the dielectric before it.
    assert.deepEqual(profileLayerTypes(build([first, {}, {}, {...second, stripeAxis: "X", contrastConfirmed: false}])),
      ["Metal", "Oxide", "Oxide", "Metal"]);
    // A rotation between adjacent metal samples has no dielectric to label.
    assert.deepEqual(profileLayerTypes(build([first, null, {...second, stripeAxis: "Y"}])), ["Metal", "Metal", "Metal"]);
    // The only DummyM is an unconfirmed metal-like signal, which keeps the metal-like contrast of fill.
    assert.deepEqual(profileLayerTypes(build([{}, {metalLike: true, onset: true}, {metalLike: true}, {}, first])),
      ["Oxide", "DummyM", "DummyM", "Via", "Metal"]);
    assert.deepEqual(layerRuns(["Oxide", "Oxide", "", "Metal", undefined, undefined]),
      [{layer: "Oxide", first: 0, last: 1}, {layer: "", first: 2, last: 2}, {layer: "Metal", first: 3, last: 3},
        {layer: "", first: 4, last: 5}]);
  } finally {
    await vite.close();
  }
});
