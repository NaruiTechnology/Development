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

/** Only report inclusive matches. A gap between ranges provides no material evidence. */
export function grayRangeMatches<T extends GrayMaterial>(gray: number | null, materials: readonly T[]): T[] {
  const result = nearestGrayMaterials(gray, materials);
  return result?.distance === 0 ? result.materials : [];
}

export interface BrightnessMaterial extends GrayMaterial {
  /** Gray brightness relative to silicon (1.0). */
  brightness: number;
}

/** Materials brighter than silicon in the table (Al, Cu, Au, Pt) are the metals. Si and SiO2 sit at 1.0. */
export function metalMaterials<T extends BrightnessMaterial>(materials: readonly T[]): T[] {
  return materials.filter(material => material.brightness > 1);
}

/** Weakest metal brightness in the table, or null when it lists none. */
export function weakestMetalRatio(materials: readonly BrightnessMaterial[]): number | null {
  const ratios = metalMaterials(materials).map(material => material.brightness);
  return ratios.length ? Math.min(...ratios) : null;
}

/** The metal whose brightness is closest to an observed bright-to-dark ratio. The first listed metal wins a tie. */
export function nearestMetalByRatio<T extends BrightnessMaterial>(ratio: number, materials: readonly T[]): T | null {
  let distance = Number.POSITIVE_INFINITY;
  let nearest: T | null = null;
  for (const material of metalMaterials(materials)) {
    const candidate = Math.abs(material.brightness - ratio);
    if (candidate < distance) { distance = candidate; nearest = material; }
  }
  return nearest;
}
