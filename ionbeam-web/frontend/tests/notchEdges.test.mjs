import test from "node:test";
import assert from "node:assert/strict";
import {createServer} from "vite";

test("notch edge candidates are limited to the selection and define a semicircular preview", async () => {
  const vite = await createServer({server: {middlewareMode: true, watch: null, ws: false},
    optimizeDeps: {noDiscovery: true, include: []}, appType: "custom"});
  try {
    const {detectNotchEdges, recessPreview} = await vite.ssrLoadModule("/src/lib/notchEdges.ts");
    const width = 32, height = 32, pixels = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 4;
      pixels[offset] = pixels[offset + 1] = pixels[offset + 2] = x >= 16 ? 255 : 0;
      pixels[offset + 3] = 255;
    }
    const edges = detectNotchEdges(pixels, width, height, {x: 8, y: 8, width: 16, height: 16});
    assert.ok(edges.length);
    assert.ok(edges.every(edge => edge.x >= 8 && edge.x < 24 && edge.y >= 8 && edge.y < 24));
    assert.ok(edges.every(edge => edge.x === 15 || edge.x === 16));
    const chosen = edges[0], preview = recessPreview(chosen, {x: chosen.x + 6, y: chosen.y});
    assert.equal(preview.radius, 6);
    assert.ok(preview.normal.x > 0);
    assert.match(preview.path, /^M .* Z$/);
    assert.equal(recessPreview(chosen, {x: chosen.x + 1, y: chosen.y}), null);
    assert.deepEqual(detectNotchEdges(new Uint8ClampedArray(width * height * 4), width, height,
      {x: 8, y: 8, width: 16, height: 16}), []);
  } finally { await vite.close(); }
});
