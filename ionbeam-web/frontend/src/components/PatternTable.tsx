import type { ReactNode } from "react";
import { CustomPatternsCard } from "./CustomPatternsCard";
import { useSyncExternalStore } from "react";

/** The Advanced pattern view is now the only Patterns subcategory. */
export type PatternTableTab = "custom";
let current: PatternTableTab = "custom";
const subscribe = (_fn: () => void) => () => {};

export function usePatternTableTab(): PatternTableTab {
  return useSyncExternalStore(subscribe, () => current, () => "custom");
}

export function PatternTableTabs() { return null; }

export function PatternTableCustom({ imageAvailable = false, defaultWedges, registrationPanel, onResetPatternCards, hasCanvasRoi }: {
  imageAvailable?: boolean; defaultWedges?: ReactNode; registrationPanel?: ReactNode;
  onResetPatternCards?: () => void; hasCanvasRoi: boolean;
}) {
  return <CustomPatternsCard imageAvailable={imageAvailable} defaultWedges={defaultWedges}
    registrationPanel={registrationPanel} onResetPatternCards={onResetPatternCards} hasCanvasRoi={hasCanvasRoi} />;
}
