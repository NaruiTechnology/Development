import { useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { CustomPatternsCard } from "./CustomPatternsCard";
import { useAppDispatch, useAppSelector, useAppStore } from "../store";
import { PROFILE_PATTERN_KEY } from "../lib/processingPatterns";
import { exposureBusy } from "../store/exposureSlice";
import { selectPattern, setPatternEnabled } from "../store/processingSlice";
import { HelpPopover } from "./HelpPopover";
import { useTranslation, type TranslationKey } from "../i18n";

function useTr() {
  const { t } = useTranslation();
  const tr = (key: string, fallback: string) => {
    const text = t(key as TranslationKey);
    return text === key ? fallback : text;
  };
  return { tr };
}

/** Sub tabs of the Patterns table: "default" holds the built-in pattern wedges, "custom" is reserved for user-defined ones. */
export type PatternTableTab = "default" | "custom";
const TABS: readonly PatternTableTab[] = ["default", "custom"];

// The strip and the pattern cards render in different parts of the tree, so the selected sub tab lives in a tiny shared store.
let current: PatternTableTab = "default";
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; };
const setTab = (tab: PatternTableTab) => { if (tab !== current) { current = tab; listeners.forEach(fn => fn()); } };

export function usePatternTableTab(): PatternTableTab {
  return useSyncExternalStore(subscribe, () => current, () => "default");
}

export function PatternTableTabs() {
  const dispatch = useAppDispatch();
  const store = useAppStore();
  const { tr } = useTr();
  const { t } = useTranslation();
  const tab = usePatternTableTab();
  const limit = useAppSelector(state => state.exposure.millingDriftLimitUm);
  const profileBusy = useAppSelector(({exposure, processing}) =>
    (exposureBusy(exposure.phase) || exposure.viewPhase === "queued" || exposure.viewPhase === "scanning") &&
    Object.values(processing.instances).some(instance => instance.typeKey === PROFILE_PATTERN_KEY && instance.enabled));
  function changeTab(next: PatternTableTab) {
    if (next === tab) return;
    if (next === "default") {
      if (profileBusy) return;
      const { activeKey, instances } = store.getState().processing;
      for (const [key, instance] of Object.entries(instances)) {
        if (instance.typeKey === PROFILE_PATTERN_KEY && instance.enabled)
          dispatch(setPatternEnabled({ key, enabled: false }));
      }
      if (activeKey && instances[activeKey]?.typeKey === PROFILE_PATTERN_KEY) dispatch(selectPattern(null));
    }
    setTab(next);
  }
  const label = (name: PatternTableTab) => name === "default" ? tr("processing.table.default", "Default") : tr("processing.table.custom", "Advanced");
  return <div className="pattern-table__tabs" role="tablist" aria-label={tr("processing.table.aria", "Pattern table")}>
    {TABS.map((name, i) => <div key={name} className="pattern-table__tab" role="presentation">
      <button type="button" role="tab"
        id={`pattern-table-tab-${name}`} aria-controls="pattern-table-panel"
        aria-selected={tab === name} tabIndex={tab === name ? 0 : -1}
        disabled={name === "default" && profileBusy}
        onClick={() => changeTab(name)}
        onKeyDown={event => {
          const next = event.key === "ArrowRight" ? (i + 1) % TABS.length
            : event.key === "ArrowLeft" ? (i + TABS.length - 1) % TABS.length
            : event.key === "Home" ? 0 : event.key === "End" ? TABS.length - 1 : -1;
          if (next < 0 || (TABS[next] === "default" && profileBusy)) return;
          event.preventDefault();
          changeTab(TABS[next]);
          event.currentTarget.closest('[role="tablist"]')?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
        }}>{label(name)}</button>
      {name === "custom" && <HelpPopover title={t("processing.advanced.helpTitle")} ariaLabel={t("processing.advanced.helpTitle")}>
        <ol>
          <li>{t("processing.advanced.helpSize", {limit})}</li>
          <li>{t("processing.advanced.helpResolution")}</li>
          <li>{t("processing.advanced.helpReference")}</li>
          <li>{t("processing.advanced.helpCapture")}</li>
          <li>{t("processing.advanced.helpRetry")}</li>
          <li>{t("processing.advanced.helpCorrection", {limit})}</li>
        </ol>
      </HelpPopover>}
    </div>)}
  </div>;
}

export function PatternTableCustom({ imageAvailable = false, defaultWedges, registrationPanel, onResetPatternCards, hasCanvasRoi }: {
  imageAvailable?: boolean; defaultWedges?: ReactNode; registrationPanel?: ReactNode;
  onResetPatternCards?: () => void; hasCanvasRoi: boolean;
}) {
  return <CustomPatternsCard imageAvailable={imageAvailable} defaultWedges={defaultWedges}
    registrationPanel={registrationPanel} onResetPatternCards={onResetPatternCards} hasCanvasRoi={hasCanvasRoi} />;
}
