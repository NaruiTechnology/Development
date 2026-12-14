export { CustomPatternsCard as PatternTableCustom } from "./CustomPatternsCard";
import { useSyncExternalStore } from "react";

/** The Advanced pattern view is now the only Patterns subcategory. */
export type PatternTableTab = "custom";
let current: PatternTableTab = "custom";
const subscribe = (_fn: () => void) => () => {};

export function usePatternTableTab(): PatternTableTab {
  return useSyncExternalStore(subscribe, () => current, () => "custom");
}

export function PatternTableTabs() { return null; }
