import type { BrightnessMaterial } from "./materialGrayLookup";
import { profileStepResponse, profileTransitionEvidence, type ProfileMetalEvidence, type ProfileSample } from "./profileGray";

export enum LayerType {
  Oxide = "Oxide",
  DummyM = "DummyM",
  Metal = "Metal",
  Via = "Via",
}

export type LayerStartChoice = LayerType.Metal | LayerType.Oxide | "Auto";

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
export function profileLayerTypes(evidence: readonly (ProfileMetalEvidence | null)[],
  startLayer?: LayerStartChoice, samples?: readonly ProfileSample[]): LayerType[] {
  const hasConfirmedMetal = evidence.some(item => item?.metalLike && item.confirmed);
  let effectiveStartLayer: LayerType.Metal | LayerType.Oxide | undefined =
    startLayer === LayerType.Metal || startLayer === LayerType.Oxide ? startLayer : undefined;
  if (startLayer === "Auto" && samples && samples.length === evidence.length && !hasConfirmedMetal) {
    const firstTransitionIndex = samples.findIndex((_, index) => profileTransitionEvidence(samples, index)?.confirmed);
    const response = firstTransitionIndex >= 0
      ? profileStepResponse(samples, firstTransitionIndex) ?? samples[firstTransitionIndex]?.contrastJump
      : null;
    // A directional transition identifies the layer after its boundary. The
    // other side of that earliest boundary is the best available frame-1 label.
    effectiveStartLayer = response !== null && response !== undefined && response !== 0
      ? response > 0 ? LayerType.Oxide : LayerType.Metal
      : LayerType.Metal;
  }
  if (startLayer && samples && samples.length === evidence.length && !hasConfirmedMetal) {
    // With only gray-transition evidence, the transition labels the layer after
    // its boundary. Infer frame 1 from the earliest confirmed transition so an
    // automatic parse does not contradict that first boundary. Explicit choices
    // remain operator overrides.
    let layer = effectiveStartLayer ?? LayerType.Metal;
    return evidence.map((_, index) => {
      if (index === 0) return layer;
      if (profileTransitionEvidence(samples, index)?.confirmed) {
        const step = profileStepResponse(samples, index) ?? samples[index]?.contrastJump;
        if (step !== null && step !== undefined && step !== 0)
          layer = step > 0 ? LayerType.Metal : LayerType.Oxide;
      }
      return layer;
    });
  }
  const explicitStart = effectiveStartLayer;
  const layers: LayerType[] = [];
  let layer: LayerType = explicitStart ?? LayerType.Oxide;
  let lastPlane: number | null = null;
  evidence.forEach((item, index) => {
    // The selected start layer anchors frame 1. Evidence from later frames
    // determines subsequent layers; frame 1 is not treated as a measured
    // upper plane for Via backfilling.
    if (index === 0 && explicitStart) {
      layers.push(explicitStart);
      layer = explicitStart;
      return;
    }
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
