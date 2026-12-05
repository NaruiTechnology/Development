import type { PatternInstance } from "../store/processingSlice";
import { PROFILE_PATTERN_KEY, type PatternSpec } from "../lib/processingPatterns";
import { PatternIcon } from "./PatternIcon";
import { useTranslation, type TranslationKey } from "../i18n";
import { useAppSelector } from "../store";
import { profileTestEnabled } from "../lib/profileTestSetting";

/** Built-in pattern palette shared by the Default tab and successful custom matches. */
export function DefaultPatternWedges({ specs, instances, activeKey, disabled, imageAvailable, onSelect, advanced = false }: {
  specs: PatternSpec[];
  instances: Record<string, PatternInstance>;
  activeKey: string | null;
  disabled: boolean;
  imageAvailable: boolean;
  advanced?: boolean;
  onSelect: (key: string | null) => void;
}) {
  const { t } = useTranslation();
  const profileTest = useAppSelector(s => profileTestEnabled(s.settings.draft ?? s.settings.source,
    s.status.defaults?.is_production));
  return <div className={advanced ? "pattern-strip pattern-strip--advanced" : "pattern-strip"} role="toolbar" aria-label={t("processing.patterns")}>
    {specs.filter(spec => (instances[spec.key]?.typeKey ?? spec.key) === spec.key &&
      (spec.key !== PROFILE_PATTERN_KEY || (advanced && profileTest))).map(spec => {
      const translated = t(`processing.pattern.${spec.key}` as TranslationKey);
      const caption = translated.startsWith("processing.pattern.") ? spec.caption : translated;
      const selected = Boolean(activeKey && instances[activeKey]?.typeKey === spec.key);
      return <button key={spec.key} type="button" className="pattern-strip__btn"
        disabled={disabled || !imageAvailable} aria-pressed={selected}
        aria-controls={`processing-pattern-${encodeURIComponent(activeKey && selected ? activeKey : spec.key)}`}
        data-tooltip={caption} data-styled-tooltip="true" aria-label={caption}
        onClick={() => onSelect(selected ? null : spec.key)}>
        <PatternIcon name={spec.icon} />
      </button>;
    })}
  </div>;
}
