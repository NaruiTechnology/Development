interface GrayMaterial {
  name: string;
  caption?: string;
  grayValueRange?: [number, number] | null;
}

/** Preserve ties and overlapping ranges. Materials without a gray range have no comparable value. */
export function nearestGrayMaterials<T extends GrayMaterial>(gray: number | null, materials: readonly T[]) {
  if (gray === null || !Number.isFinite(gray)) return null;
  let distance = Number.POSITIVE_INFINITY;
  const nearest: T[] = [];
  for (const material of materials) {
    if (!material.grayValueRange) continue;
    const [low, high] = material.grayValueRange;
    const candidateDistance = Math.max(0, low - gray, gray - high);
    if (candidateDistance > distance) continue;
    if (candidateDistance < distance) {
      nearest.length = 0;
      distance = candidateDistance;
    }
    nearest.push(material);
  }
  return nearest.length ? {materials: nearest, distance} : null;
}
