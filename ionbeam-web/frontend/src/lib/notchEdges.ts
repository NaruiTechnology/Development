export interface ImagePoint {x: number; y: number}
export interface NotchRect {x: number; y: number; width: number; height: number}
export interface NotchEdge extends ImagePoint {nx: number; ny: number; strength: number}

/** Rank local image gradients in the user-selected area; the operator chooses the edge. */
export function detectNotchEdges(data: Uint8ClampedArray, width: number, height: number, region: NotchRect): NotchEdge[] {
  if (data.length !== width * height * 4 || width < 3 || height < 3) return [];
  const left = Math.max(1, Math.floor(region.x)), top = Math.max(1, Math.floor(region.y));
  const right = Math.min(width - 1, Math.ceil(region.x + region.width));
  const bottom = Math.min(height - 1, Math.ceil(region.y + region.height));
  if (right <= left || bottom <= top) return [];
  const gray = (x: number, y: number) => {
    const i = (y * width + x) * 4;
    return (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) * data[i + 3] / 255;
  };
  const tile = Math.max(4, Math.ceil(Math.max(right - left, bottom - top) / 24));
  const edges: NotchEdge[] = [];
  for (let y0 = top; y0 < bottom; y0 += tile) for (let x0 = left; x0 < right; x0 += tile) {
    let best: NotchEdge | undefined;
    for (let y = y0; y < Math.min(y0 + tile, bottom); y++) for (let x = x0; x < Math.min(x0 + tile, right); x++) {
      const gx = gray(x + 1, y) - gray(x - 1, y), gy = gray(x, y + 1) - gray(x, y - 1);
      const strength = Math.hypot(gx, gy);
      if (strength > (best?.strength ?? 0)) best = {x, y, nx: gx / strength, ny: gy / strength, strength};
    }
    if (best) edges.push(best);
  }
  if (!edges.length) return [];
  const ranked = edges.map(edge => edge.strength).sort((a, b) => b - a);
  const threshold = Math.max(8, ranked[Math.min(ranked.length - 1, Math.floor(ranked.length * 0.4))]);
  return edges.filter(edge => edge.strength >= threshold).sort((a, b) => b.strength - a.strength).slice(0, 400);
}

/** The flat diameter follows the local edge tangent; the drag selects radius and side. */
export function recessPreview(edge: NotchEdge, end: ImagePoint): {radius: number; normal: ImagePoint; path: string; points: number[][]} | null {
  const dx = end.x - edge.x, dy = end.y - edge.y, radius = Math.hypot(dx, dy);
  if (!Number.isFinite(radius) || radius < 2) return null;
  // Let the pointer control orientation continuously; the detected edge only
  // anchors the semicircle center and its initial drag direction.
  const normal = {x: dx / radius, y: dy / radius};
  const tangent = {x: -normal.y, y: normal.x};
  const points = Array.from({length: 33}, (_, index) => {
    const angle = Math.PI * index / 32;
    return [edge.x + radius * (tangent.x * Math.cos(angle) + normal.x * Math.sin(angle)),
      edge.y + radius * (tangent.y * Math.cos(angle) + normal.y * Math.sin(angle))];
  });
  return {radius, normal, points, path: `M ${points.map(point => point.join(" ")).join(" L ")} Z`};
}
