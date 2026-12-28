import { selectedEquipmentId, selectedEquipmentRegion } from "./adminActivity";
import { scansUseHardware } from "./takeoverTiming";
import { PROFILE_PATTERN_KEY } from "./processingPatterns";
import { profileTestEnabled } from "./profileTestSetting";
import type { RootState } from "../store";
import type { PatternInstance } from "../store/processingSlice";
import type { ProfileTransitionSampleKey } from "./profileSeries";
import type { ProfileSample } from "./profileGray";

/** PNG replay draws the Profile plot, so it runs only while the Create profile switch is on. */
export function profileReplayPatternKey({ processing, exposure, settings, status }:
  Pick<RootState, "processing" | "exposure" | "settings" | "status">, advancedMilling: boolean): string | null {
  if (!advancedMilling || !exposure.profileCreation || status.defaults?.is_production !== false ||
    !profileTestEnabled(settings.draft ?? settings.source, status.defaults.is_production)) return null;
  const key = processing.activeKey ?? exposure.profileExpandedKey;
  return key && processing.instances[key]?.typeKey === PROFILE_PATTERN_KEY ? key : null;
}

export function profileSimulation({processing, exposure, status}: Pick<RootState, "processing" | "exposure" | "status">) {
  const key = processing.activeKey ?? exposure.profileExpandedKey;
  return Boolean(key && processing.instances[key]?.roi && exposure.profileCreation &&
    !scansUseHardware(status.defaults?.is_production, status.sessionSimulation ?? status.defaults?.simulation));
}

/** Create profile applies to the selected ROI in either simulation or production. */
export function profileCreationActive({processing, exposure}: Pick<RootState, "processing" | "exposure">) {
  const active = processing.activeKey ? processing.instances[processing.activeKey] : undefined;
  const key = active?.enabled && active.roi
    ? processing.activeKey
    : processing.specs.find(spec => processing.instances[spec.key]?.enabled && processing.instances[spec.key]?.roi)?.key;
  return Boolean(key && exposure.profileCreation);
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

/** Profile captures are separate from milling. */
export function shouldCreateProfile(milling: boolean, enabled: boolean, model: string | undefined): boolean {
  return milling && enabled && model !== undefined;
}

/**
 * What the Profile card reports for one scope (equipment, region, Tech node, pattern):
 * whether a saved gray layer profile exists, and which transitions it can highlight.
 * "error" means the saved-profile lookup failed, so availability is unknown.
 */
export type ProfileGateStatus = "loading" | "available" | "unavailable" | "error";
export interface ProfileGateState {
  status: ProfileGateStatus;
  transitions: ProfileTransitionSampleKey[];
  /** The displayed target pass plus the current recess spinner, including unsaved edits. */
  stopPass?: number;
  /** Explicit, operator-selected transition target for a milling stop. */
  millingTargetPass?: number;
  grayFiltered?: boolean;
  boundaryPass?: number;
  recessEnabled?: boolean;
  recessEquivalent?: number;
}

export function simulationProfileStopPass({processing, exposure, status}:
  Pick<RootState, "processing" | "exposure" | "status">, selected: string | null): number | undefined {
  if (!selected || exposure.mode !== "milling" || exposure.profileCreation ||
      scansUseHardware(status.defaults?.is_production, status.sessionSimulation)) return;
  const pattern = processing.instances[selected];
  if (!pattern) return;
  const node = profileTechnologyNode(pattern);
  if (!node) return;
  const gate = exposure.profileGates[profileSeriesKey(selected, node)];
  if (gate?.status === "available" && gate.stopPass !== undefined &&
      Number.isSafeInteger(gate.stopPass) && gate.stopPass > 0) return gate.stopPass;
}

/** Only an explicitly selected, verified saved transition can bound production milling. */
export function profileMillingStopPass({processing, exposure, status}:
  Pick<RootState, "processing" | "exposure" | "status">, selected: string | null): number | undefined {
  if (!selected || exposure.mode !== "milling" || exposure.profileCreation ||
      !scansUseHardware(status.defaults?.is_production, status.sessionSimulation)) return;
  const pattern = processing.instances[selected];
  if (!pattern) return;
  const node = profileTechnologyNode(pattern);
  if (!node) return;
  const gate = exposure.profileGates[profileSeriesKey(selected, node)];
  const pass = gate?.stopPass ?? (gate?.recessEnabled ? undefined : gate?.millingTargetPass);
  if (gate?.status === "available" && Number.isSafeInteger(pass) && pass! > 0) return pass;
}

/**
 * The gray layer profile gate applies only in simulation (IsProduction === false), with the
 * Create profile switch on, a selected pattern, and a selected Tech node.
 * It covers both live exposure and the simulation PNG replay of the Profile pattern.
 */
export function profileExposureGateApplies({isProduction, profileSwitchOn, model, technologyNode}: {
  isProduction: boolean | undefined; profileSwitchOn: boolean; model: string | undefined; technologyNode: string | null;
}): boolean {
  return isProduction === false && profileSwitchOn && model !== undefined && technologyNode !== null;
}

export type ProfileExposureGateDecision =
  | {kind: "proceed"}
  | {kind: "highlight"; transitions: ProfileTransitionSampleKey[]}
  | {kind: "bail"; reason: "unverified"};

/** Verify profile availability before starting and track any reported transitions. */
export function profileExposureGateDecision(gate: ProfileGateState | undefined): ProfileExposureGateDecision {
  if (!gate || gate.status === "loading" || gate.status === "error") return {kind: "bail", reason: "unverified"};
  if (gate.status === "unavailable") return {kind: "proceed"};
  return gate.transitions.length ? {kind: "highlight", transitions: [...gate.transitions]} : {kind: "proceed"};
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
