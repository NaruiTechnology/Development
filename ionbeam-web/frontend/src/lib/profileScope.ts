import { selectedEquipmentId, selectedEquipmentRegion } from "./adminActivity";
import { PROFILE_PATTERN_KEY } from "./processingPatterns";
import { profileTestEnabled } from "./profileTestSetting";
import type { RootState } from "../store";
import type { PatternInstance } from "../store/processingSlice";

export function profileReplayPatternKey({ processing, exposure, settings, status }:
  Pick<RootState, "processing" | "exposure" | "settings" | "status">, advancedMilling: boolean): string | null {
  if (!advancedMilling || status.defaults?.is_production !== false ||
    !profileTestEnabled(settings.draft ?? settings.source, status.defaults.is_production)) return null;
  const key = processing.activeKey ?? exposure.profileExpandedKey;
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

/** Profile captures are separate from milling; Stair Cut has its own layered recipe. */
export function shouldCreateProfile(milling: boolean, enabled: boolean, model: string | undefined): boolean {
  return milling && enabled && model !== "StairCutModel";
}

/** Always capture the final completed pass, even when it is between intervals. */
export function shouldCaptureProfilePass(completed: number, interval: number, final: boolean): boolean {
  return final || (Number.isInteger(interval) && interval > 0 && completed % interval === 0);
}
