import {useEffect, useState} from "react";
import {NumberStepperInput} from "./NumberStepperField";
import {useTranslation} from "../i18n";
import {useAppDispatch, useAppSelector} from "../store";
import {setGuardDrift, profileFilterPreviewSelected, setProfileGrayFilter} from "../store/exposureSlice";
import {FilterHistory} from "./FilterHistory";
import {HelpPopover} from "./HelpPopover";

/** Filter switch and mask wedges. Collapsed until a filtered run starts. */
export function GrayLevelFilterCard({locked}: {locked: boolean}) {
  const {t} = useTranslation();
  const dispatch = useAppDispatch();
  const {guardDriftNM, shadowLog, profileCreation, profileGrayFilter, profileFilterPreview, profileFilterHistory, phase} =
    useAppSelector(s => s.exposure);
  const [open, setOpen] = useState(profileFilterHistory.length > 0);
  // Start moves the run into "preparing".
  useEffect(() => {
    if (phase === "preparing" && profileCreation || (phase === "running" && profileFilterHistory.length === 1)) setOpen(true);
  }, [phase, profileCreation, profileFilterHistory.length]);
  const title = t("processing.profileCreation.grayCard");
  const helpLabel = t("processing.profileCreation.grayHelpLabel");
  const toggle = () => setOpen(value => !value);
  const latestAdvice = shadowLog[0];
  // Reports the switches only. Whether a pass gets a mask is decided at run time.
  const protectionLabel = t(!profileGrayFilter ? "processing.profileCreation.statusOff"
    : guardDriftNM !== null ? "processing.profileCreation.statusGuard"
    : "processing.profileCreation.statusOn");
  const protectionTone = !profileGrayFilter ? "neutral" : latestAdvice?.reason ? "warning" : "active";

  return <section className="pattern-profile-panel__recognition pattern-profile-panel__gray-filter">
    <div className="pattern-profile-panel__recognition-header">
      <button type="button" className="pattern-profile-panel__recognition-toggle" aria-expanded={open} onClick={toggle}>
        <span>{title}</span>
      </button>
      <span
        className={"gray-filter-status gray-filter-status--" + protectionTone}
        role="status"
        aria-live="polite"
        title={latestAdvice?.reason ? reviewText(t, latestAdvice.reason) : protectionLabel}
      >
        <span className="gray-filter-status__dot" aria-hidden="true" />
        {protectionLabel}
        {latestAdvice?.reason ? " · " + t("processing.profileCreation.statusReview") : ""}
      </span>
      <HelpPopover title={title} ariaLabel={helpLabel}>
        <p>{t("processing.profileCreation.grayHelp")}</p>
        <p>{t("processing.profileCreation.grayStats")}</p>
      </HelpPopover>
      <label className="checkbox vacuum-switch app-switch pattern-card__enable pattern-profile-panel__recognition-enable">
        <input type="checkbox" role="switch" aria-label={`${title}: ${t("processing.enable")}`}
          checked={profileGrayFilter} disabled={locked}
          onChange={event => dispatch(setProfileGrayFilter(event.target.checked))} />
        <span className="vacuum-switch__track"><span className="vacuum-switch__thumb" /></span>
        <span>{t("processing.enable")}</span>
      </label>
      <button type="button" className="pattern-profile-panel__recognition-chevron-button" aria-expanded={open}
        aria-label={`${title}: ${t(open ? "controls.collapse" : "controls.expand")}`}
        title={t(open ? "controls.collapse" : "controls.expand")} onClick={toggle}>
        <span className="pattern-profile-panel__recognition-chevron" aria-hidden="true" />
      </button>
    </div>
    {open && <div className="pattern-profile-panel__recognition-body">
      <div className="gray-filter-guard-row">
        <label className="checkbox vacuum-switch app-switch pattern-profile-panel__recognition-enable" title={t("processing.profileCreation.spotGuardHelp")}>
          <input type="checkbox" role="switch" checked={guardDriftNM != null} disabled={locked || !profileGrayFilter}
            onChange={e=>dispatch(setGuardDrift(e.target.checked ? 0 : null))}/>
          <span className="vacuum-switch__track"><span className="vacuum-switch__thumb" /></span>
          <span>{t("processing.profileCreation.spotGuard")}</span>
        </label>
        {guardDriftNM != null && <div className="gray-filter-margin">
          <span>{t("processing.profileCreation.spotGuardDrift")}</span>
          <NumberStepperInput min={0} step={1} disabled={locked} resetOnBlur value={guardDriftNM}
            ariaLabel={t("processing.profileCreation.spotGuardDrift")}
            onValueChange={value => {
              const margin = Number(value);
              if (value.trim() && Number.isFinite(margin) && margin >= 0) dispatch(setGuardDrift(margin));
            }}/>
        </div>}
      </div>
      {shadowLog.length > 0 && <ShadowPanel log={shadowLog}/>}
      {profileFilterHistory.length > 0
        ? <FilterHistory items={profileFilterHistory} selectedPass={profileFilterPreview?.pass}
            onSelect={pass => dispatch(profileFilterPreviewSelected(pass))} />
        : <p className="patterns-card__status">{t(profileGrayFilter
            ? "processing.profileCreation.grayEmpty" : "processing.profileCreation.grayOff")}</p>}
    </div>}
  </section>;
}

const REASON_KEYS = {
  "Check capture and alignment": "processing.profileCreation.reasonCapture",
  "No confirmed reference boundaries": "processing.profileCreation.reasonNoReference",
  "Unexpected transition": "processing.profileCreation.reasonUnexpected",
  "Expected boundary missing": "processing.profileCreation.reasonMissing",
  "End of reference": "processing.profileCreation.reasonEnd",
  "Boundary due for review": "processing.profileCreation.reasonDue",
  "Tiles differ by more than one layer": "processing.profileCreation.reasonTiles",
} as const;

function reviewText(t: ReturnType<typeof useTranslation>["t"], reason: string) {
  const key = REASON_KEYS[reason as keyof typeof REASON_KEYS];
  return t("processing.profileCreation.shadowReview", {reason: key ? t(key) : reason});
}

export function ShadowPanel({log}:{log:import("../lib/millingShadow").Advice[]}) {
  const {t} = useTranslation();
  const latest = log[0];
  const title = t("processing.profileCreation.shadowTitle");
  return <section className="gray-filter-shadow" aria-label={title}>
    <div className="gray-filter-shadow__heading">
      <strong>{title}</strong>
      <HelpPopover title={title} ariaLabel={title}>
        <p>{t("processing.profileCreation.shadowHelp")}</p>
        <div className="dwell-help__table-wrap">
          <table className="dwell-help__table">
            <thead><tr>
              <th scope="col">{t("processing.automation.function")}</th>
              <th scope="col">{t("processing.automation.status")}</th>
            </tr></thead>
            <tbody>
              {([
                ["recognition", "enabled"],
                ["filter", "conditional"],
                ["guard", "enabled"],
                ["layer", "advisory"],
                ["shadow", "unavailable"],
              ] as const).map(([feature, status]) => (
                <tr key={feature}>
                  <td>{t(`processing.automation.${feature}`)}</td>
                  <td>{t(`processing.automation.${status}`)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>{t("processing.profileCreation.shadowLayers")}</p>
      </HelpPopover>
    </div>
    {latest?.reason && <p role="status" className="gray-filter-shadow__latest">
      {reviewText(t, latest.reason)}
    </p>}
  </section>;
}
