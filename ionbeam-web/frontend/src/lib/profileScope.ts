import { selectedEquipmentId, selectedEquipmentRegion } from "./adminActivity";
import { PROFILE_PATTERN_KEY } from "./processingPatterns";
import type { ProcessingState } from "../store/processingSlice";

export function profileReplayPatternKey(processing: Pick<ProcessingState, "activeKey" | "instances">,
  expandedPatternKey: string | null): string | null {
  const key = processing.activeKey ?? expandedPatternKey;
  return key && processing.instances[key]?.typeKey === PROFILE_PATTERN_KEY ? key : null;
}

export function profileSeriesKey(patternKey: string, region = selectedEquipmentRegion(), equipmentId = selectedEquipmentId()): string {
  return JSON.stringify([equipmentId, region, patternKey]);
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
