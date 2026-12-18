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
  return forbidDummyBetweenMetals(layers);
}

/**
 * Layer-order constraint: the layer in front of a metal layer is Oxide or DummyM, and mostly Oxide.
 * DummyM may only sit in front of the first metal layer. Between two metal layers it is forbidden,
 * so a DummyM run there is amended to Oxide.
 */
function forbidDummyBetweenMetals(layers: LayerType[]): LayerType[] {
  const first = layers.indexOf(LayerType.Metal);
  const last = layers.lastIndexOf(LayerType.Metal);
  return layers.map((layer, index) =>
    layer === LayerType.DummyM && index > first && index < last && first >= 0 ? LayerType.Oxide : layer);
}

export interface LayerRun {layer: LayerType | ""; first: number; last: number}

/** Group consecutive frames of the same layer type so the plot can draw one band per layer. */
export function layerRuns(layers: readonly (LayerType | "" | undefined)[]): LayerRun[] {
  const runs: LayerRun[] = [];
  layers.forEach((value, index) => {
    const layer = value ?? "";
    const run = runs.at(-1);
    if (run && run.layer === layer) run.last = index;
    else runs.push({layer, first: index, last: index});
  });
  return runs;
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
