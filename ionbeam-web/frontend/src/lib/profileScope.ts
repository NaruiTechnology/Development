import { selectedEquipmentId, selectedEquipmentRegion } from "./adminActivity";
import { PROFILE_PATTERN_KEY } from "./processingPatterns";
import type { PatternInstance, ProcessingState } from "../store/processingSlice";

export function profileReplayPatternKey(processing: Pick<ProcessingState, "activeKey" | "instances">,
  expandedPatternKey: string | null): string | null {
  const key = processing.activeKey ?? expandedPatternKey;
  return key && processing.instances[key]?.typeKey === PROFILE_PATTERN_KEY ? key : null;
}

export function profileTechnologyNode(pattern: PatternInstance | undefined): string | null {
  const node = pattern?.typeKey === "stairCut" ? pattern.stairRecipeNode : pattern?.technicalNode;
  return node?.trim() ? node : null;
}

// Keep unsaved runs on the card that captured them, including when its node changes.
export function profileSeriesKey(patternKey: string, technologyNode: string | null,
  region = selectedEquipmentRegion(), equipmentId = selectedEquipmentId()): string {
  return JSON.stringify([region, equipmentId, technologyNode, patternKey]);
}

export function subscribeProfileEquipment(listener: () => void) {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("ionbeam:equipment-changed", listener);
  window.addEventListener("storage", listener);
  return () => {
    window.removeEventListener("ionbeam:equipment-changed", listener);
    window.removeEventListener("storage", listener);
  };
}
