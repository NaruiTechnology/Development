import type { BrightnessMaterial } from "./materialGrayLookup";
import type { ProfileMetalEvidence } from "./profileGray";

export enum LayerType {
  Oxide = "Oxide",
  DummyM = "DummyM",
  Metal = "Metal",
}

export function savedLayerType(choice: string | undefined, materials: readonly BrightnessMaterial[]): LayerType | "" {
  const key = choice?.trim().toLowerCase();
  if (!key) return "";
  if (["oxid", "oxide", "sio2", "si"].includes(key)) return LayerType.Oxide;
  if (["dummym", "dummy metal"].includes(key)) return LayerType.DummyM;
  if (["metal", "al", "au", "pt", "cu", "w", "ti", "ta", "ag", "ni", "co", "fe", "cr", "pd"].includes(key))
    return LayerType.Metal;
  return materials.some(m => m.brightness > 1 && [m.name, m.caption].some(name => name?.toLowerCase() === key))
    ? LayerType.Metal : "";
}

/** Confirmation belongs to the onset, even though it needs two later measurements. */
export function profileLayerTypes(evidence: readonly (ProfileMetalEvidence | null)[]): LayerType[] {
  const layers: LayerType[] = [];
  let layer = LayerType.Oxide;
  for (const item of evidence) {
    if (item?.onset && item.confirmed) {
      // Infer the dummy layer from up to two preceding measured non-metal samples.
      let previous = item.previousMeasuredIndex;
      for (let count = 0; count < 2 && previous !== null; count++) {
        const prior = evidence[previous];
        if (!prior || prior.metalLike) break;
        layers[previous] = LayerType.DummyM;
        previous = prior.previousMeasuredIndex;
      }
      layer = LayerType.Metal;
    } else if (item && !item.metalLike) {
      layer = LayerType.Oxide;
    } else if (item?.onset) {
      layer = LayerType.DummyM;
    }
    layers.push(layer);
  }
  return layers;
}

/** Only a new metal run consumes a metal number. Gray jumps within it do not. */
export function profileMetalNumbers(layers: readonly LayerType[], startMetal: number) {
  let next = startMetal;
  let current: number | undefined;
  return layers.map(layer => {
    if (layer !== LayerType.Metal) current = undefined;
    else if (current === undefined && next > 0) current = next--;
    return current;
  });
}
