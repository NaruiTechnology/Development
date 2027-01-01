import {useEffect, useState} from "react";
import {useTranslation} from "../i18n";
import {useAppDispatch, useAppSelector} from "../store";
import {profileFilterPreviewSelected, setProfileGrayFilter} from "../store/exposureSlice";
import {FilterHistory} from "./FilterHistory";
import {HelpPopover} from "./HelpPopover";

/** Filter switch and mask wedges. Collapsed until a filtered run starts. */
export function GrayLevelFilterCard({locked}: {locked: boolean}) {
  const {t} = useTranslation();
  const dispatch = useAppDispatch();
  const {profileCreation, profileGrayFilter, profileFilterPreview, profileFilterHistory, phase} =
    useAppSelector(s => s.exposure);
  const [open, setOpen] = useState(profileFilterHistory.length > 0);
  // Start moves the run into "preparing".
  useEffect(() => {
    if (phase === "preparing" && profileCreation || (phase === "running" && profileFilterHistory.length === 1)) setOpen(true);
  }, [phase, profileCreation, profileFilterHistory.length]);
  const title = t("processing.profileCreation.grayCard");
  const helpLabel = t("processing.profileCreation.grayHelpLabel");
  const toggle = () => setOpen(value => !value);

  return <section className="pattern-profile-panel__recognition pattern-profile-panel__gray-filter">
    <div className="pattern-profile-panel__recognition-header">
      <button type="button" className="pattern-profile-panel__recognition-toggle" aria-expanded={open} onClick={toggle}>
        <span>{title}</span>
      </button>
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
      {profileFilterHistory.length > 0
        ? <FilterHistory items={profileFilterHistory} selectedPass={profileFilterPreview?.pass}
            onSelect={pass => dispatch(profileFilterPreviewSelected(pass))} />
        : <p className="patterns-card__status">{t(profileGrayFilter
            ? "processing.profileCreation.grayEmpty" : "processing.profileCreation.grayOff")}</p>}
    </div>}
  </section>;
}
