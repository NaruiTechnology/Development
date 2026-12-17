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

/** Classify the first measured run without inventing an entry boundary. */
export function profileLayerTypes(evidence: readonly (ProfileMetalEvidence | null)[]): LayerType[] {
  const layers: LayerType[] = [];
  let layer = LayerType.Oxide;
  for (const item of evidence) {
    if (item?.confirmed && (item.onset || item.previousMeasuredIndex === null)) {
      // Infer the dummy layer from up to two preceding measured non-metal samples.
      // A short stripe transition does not establish a preceding dummy layer.
      let previous = item.stripeAxis && !item.contrastConfirmed ? null : item.previousMeasuredIndex;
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

/** A confirmed change in stripe orientation can separate adjacent metal layers. */
export function profileMetalNumbers(layers: readonly LayerType[], startMetal: number,
  evidence?: readonly (ProfileMetalEvidence | null)[]) {
  let next = startMetal;
  let current: number | undefined;
  return layers.map((layer, index) => {
    if (evidence?.[index]?.onset && evidence[index]?.confirmed) current = undefined;
    if (layer !== LayerType.Metal) current = undefined;
    else if (current === undefined && next > 0) current = next--;
    return current;
  });
}
