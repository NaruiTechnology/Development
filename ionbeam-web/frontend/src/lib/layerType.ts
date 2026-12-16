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

/** A gap supplies no evidence. Only a measured loss of contrast ends a run. */
export function profileLayerTypes(evidence: readonly (ProfileMetalEvidence | null)[]): LayerType[] {
  let layer = LayerType.Oxide;
  let run = 0;
  return evidence.map(item => {
    if (item?.onset) run = 1;
    else if (item && !item.metalLike) run = 0;
    else if (item && run) run++;
    layer = !run ? LayerType.Oxide : run < 3 ? LayerType.DummyM : LayerType.Metal;
    return layer;
  });
}
