import type { BrightnessMaterial } from "./materialGrayLookup";
import type { ProfileMetalEvidence } from "./profileGray";

export enum LayerType {
  Oxide = "Oxide",
  DummyM = "DummyM",
  Metal = "Metal",
  Via = "Via",
}

export function savedLayerType(choice: string | undefined, materials: readonly BrightnessMaterial[]): LayerType | "" {
  const key = choice?.trim().toLowerCase();
  if (!key) return "";
  if (key === "via") return LayerType.Via;
  if (["oxid", "oxide", "sio2", "si"].includes(key)) return LayerType.Oxide;
  if (["dummym", "dummy metal"].includes(key)) return LayerType.DummyM;
  if (["metal", "al", "au", "pt", "cu", "w", "ti", "ta", "ag", "ni", "co", "fe", "cr", "pd"].includes(key))
    return LayerType.Metal;
  return materials.some(m => m.brightness > 1 && [m.name, m.caption].some(name => name?.toLowerCase() === key))
    ? LayerType.Metal : "";
}

/**
 * Classify the first measured run without inventing an entry boundary.
 *
 * Dummy metal is metal: it shares the plane (and the metal-like contrast) of the line level it fills, so a dark
 * sample can never be dummy fill. A metal-like signal that is not (yet) confirmed is the only provisional DummyM.
 * Measured non-metal samples that sit between two metal-like runs are the inter-metal dielectric of the via level,
 * so they become Via once the lower plane is confirmed. Nothing is inferred above the first metal run.
 */
export function profileLayerTypes(evidence: readonly (ProfileMetalEvidence | null)[]): LayerType[] {
  const layers: LayerType[] = [];
  let layer = LayerType.Oxide;
  let lastPlane: number | null = null;
  evidence.forEach((item, index) => {
    if (item?.confirmed && (item.onset || item.previousMeasuredIndex === null)) {
      // A stripe-only onset can confirm a plane but cannot establish a Via.
      if ((!item.stripeAxis || item.contrastConfirmed) && item.previousMeasuredIndex !== null &&
          evidence[item.previousMeasuredIndex]?.metalLike === false) {
        // Prefer the last confirmed plane across provisional blips. Before
        // any confirmed plane the upper bound is the nearest metal-like run.
        let upper = lastPlane;
        if (upper === null) {
          upper = item.previousMeasuredIndex;
          while (upper !== null && !evidence[upper]?.metalLike)
            upper = evidence[upper]?.previousMeasuredIndex ?? null;
        }
        if (upper !== null) {
          for (let gap = upper + 1; gap < index; gap++)
            if (!evidence[gap]?.metalLike) layers[gap] = LayerType.Via;
        }
      }
      layer = LayerType.Metal;
    } else if (item && !item.metalLike) {
      layer = LayerType.Oxide;
    } else if (item && (item.onset || item.previousMeasuredIndex === null)) {
      layer = LayerType.DummyM;
    }
    if (item && layer === LayerType.Metal) lastPlane = index;
    layers.push(layer);
  });
  return layers;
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
