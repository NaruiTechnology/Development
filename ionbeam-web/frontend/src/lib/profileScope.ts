import { selectedEquipmentId, selectedEquipmentRegion } from "./adminActivity";
import { PROFILE_PATTERN_KEY } from "./processingPatterns";
import { profileTestEnabled } from "./profileTestSetting";
import type { RootState } from "../store";
import type { PatternInstance } from "../store/processingSlice";
import type { ProfileTransitionRowKey } from "./profileSeries";
import type { ProfileSample } from "./profileGray";

/** PNG replay draws the Profile plot, so it runs only while the Create profile switch is on. */
export function profileReplayPatternKey({ processing, exposure, settings, status }:
  Pick<RootState, "processing" | "exposure" | "settings" | "status">, advancedMilling: boolean): string | null {
  if (!advancedMilling || !exposure.profileCreation || status.defaults?.is_production !== false ||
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

/**
 * What the Profile card reports for one scope (equipment, region, Tech node, pattern):
 * whether a saved gray layer profile exists, and which Layer transition list rows have Select checked.
 * "error" means the saved-profile lookup failed, so availability is unknown.
 */
export type ProfileGateStatus = "loading" | "available" | "unavailable" | "error";
export interface ProfileGateState {
  status: ProfileGateStatus;
  selectedRows: ProfileTransitionRowKey[];
}

/**
 * The gray layer profile gate applies only in simulation (IsProduction === false), with the
 * Create profile switch on, a pattern that shows that switch (not Stair Cut), and a selected Tech node.
 * It covers both live exposure and the simulation PNG replay of the Profile pattern.
 */
export function profileExposureGateApplies({isProduction, profileSwitchOn, model, technologyNode}: {
  isProduction: boolean | undefined; profileSwitchOn: boolean; model: string | undefined; technologyNode: string | null;
}): boolean {
  return isProduction === false && profileSwitchOn && model !== "StairCutModel" && technologyNode !== null;
}

export type ProfileExposureGateDecision =
  | {kind: "proceed"}
  | {kind: "highlight"; rows: ProfileTransitionRowKey[]}
  | {kind: "bail"; reason: "noSelection" | "unverified"};

/** No saved profile: expose as before. Saved profile: Select rows are required, otherwise bail out. */
export function profileExposureGateDecision(gate: ProfileGateState | undefined): ProfileExposureGateDecision {
  if (!gate || gate.status === "loading" || gate.status === "error") return {kind: "bail", reason: "unverified"};
  if (gate.status === "unavailable") return {kind: "proceed"};
  return gate.selectedRows.length ? {kind: "highlight", rows: [...gate.selectedRows]} : {kind: "bail", reason: "noSelection"};
}

/**
 * Whether the running exposure has reached a point of the saved profile plot. Points are matched by what
 * they measure: pass number for live milling captures, frame index for PNG replay. When the two series are
 * of different kinds, the plot order (sample position) is compared instead.
 */
export function profilePointReached(live: readonly ProfileSample[], point: ProfileSample | undefined, pointIndex: number): boolean {
  const latest = live.at(-1);
  if (!latest || pointIndex < 0) return false;
  if (point && "pass" in point && "pass" in latest) return latest.pass >= point.pass;
  if (point && "replayIndex" in point && "replayIndex" in latest) return latest.replayIndex >= point.replayIndex;
  return live.length - 1 >= pointIndex;
}

/** Always capture the final completed pass, even when it is between intervals. */
export function shouldCaptureProfilePass(completed: number, interval: number, final: boolean): boolean {
  return final || (Number.isInteger(interval) && interval > 0 && completed % interval === 0);
}
