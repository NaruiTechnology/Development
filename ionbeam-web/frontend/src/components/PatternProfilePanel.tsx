import {useEffect, useState, type ReactNode} from "react";
import { useTranslation } from "../i18n";
import { useAppDispatch, useAppSelector } from "../store";
import { profileCreationActive } from "../lib/profileScope";
import { profileFilterPreviewSelected, exposureBusy, setProfileCaptureInterval, setMillingImageRecognition, setProfileCreation, setProfileGrayFilter } from "../store/exposureSlice";
import { PROFILE_PATTERN_KEY } from "../lib/processingPatterns";
import { HelpPopover } from "./HelpPopover";
import { NumberStepperInput } from "./NumberStepperField";
import { FilterHistory } from "./FilterHistory";
import { PatternTechnologyNode } from "./PatternTechnologyNode";

export function PatternProfilePanel({ children, liveViewPanel, imageRecognition, imageRecognitionOpen, onImageRecognitionOpenChange }: {
  children: ReactNode; liveViewPanel?: ReactNode; imageRecognition?: ReactNode; imageRecognitionOpen?: boolean;
  onImageRecognitionOpenChange?: (open: boolean) => void;
}) {
  const [recognitionOpen, setRecognitionOpen] = useState(false);
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const { profileCreation, profileGrayFilter, profileFilterPreview, profileFilterHistory, profileCaptureInterval, profileSaving, phase, viewPhase } = useAppSelector(s => s.exposure);
  const selectedPattern = useAppSelector(s => {
    const key = s.processing.activeKey ?? s.exposure.profileExpandedKey ?? PROFILE_PATTERN_KEY;
    return s.processing.specs.find(spec => spec.key === key) ??
      s.processing.specs.find(spec => spec.key === PROFILE_PATTERN_KEY);
  });
  const driftLimit = useAppSelector(s => s.exposure.millingDriftLimitUm);
  const driftCompensation = useAppSelector(s => s.exposure.millingImageRecognition);
  const stairCut = selectedPattern?.model === "StairCutModel";
  const locked = profileSaving || exposureBusy(phase) || viewPhase === "queued" || viewPhase === "scanning";
  const createProfile = profileCreation;
  const visible = useAppSelector(profileCreationActive);
  useEffect(() => {
    if (!visible && !locked && profileGrayFilter) dispatch(setProfileGrayFilter(false));
    if (visible && createProfile && !locked && !profileGrayFilter) dispatch(setProfileGrayFilter(true));
  }, [dispatch,visible,locked,profileGrayFilter,createProfile]);
  const intervalLabel = t("processing.profileCreation.interval");
  const recognitionExpanded = imageRecognitionOpen ?? recognitionOpen;
  const toggleRecognition = () => {
    const next = !recognitionExpanded;
    setRecognitionOpen(next);
    onImageRecognitionOpenChange?.(next);
  };

  const profileSettings = <div className="pattern-profile-panel__controls">
    <PatternTechnologyNode patternKey={stairCut ? null : selectedPattern?.key ?? null} disabled={locked} />
    <label className="checkbox vacuum-switch app-switch">
      <input type="checkbox" role="switch" aria-label={t("processing.profileCreation.label")}
        checked={createProfile} disabled={locked}
        onChange={event => dispatch(setProfileCreation(event.target.checked))} />
      <span className="vacuum-switch__track"><span className="vacuum-switch__thumb" /></span>
      <span>{t("processing.profileCreation.label")}</span>
    </label>
  </div>;

  return <div className="pattern-profile-panel">
    {children}
    {profileSettings}
    {imageRecognition && <section className="pattern-profile-panel__recognition">
      <div className="pattern-profile-panel__recognition-header">
        <button type="button" className="pattern-profile-panel__recognition-toggle"
          aria-expanded={recognitionExpanded}
          onClick={toggleRecognition}>
        <span>{t("processing.imageRecognition")}</span>
        </button>
        <HelpPopover title={t("processing.advanced.helpTitle")} ariaLabel={t("processing.advanced.helpTitle")}>
          <ol>
            <li>{t("processing.advanced.helpSize", {limit: driftLimit})}</li>
            <li>{t("processing.advanced.helpResolution")}</li>
            <li>{t("processing.advanced.helpReference")}</li>
            <li>{t("processing.advanced.helpCapture")}</li>
            <li>{t("processing.advanced.helpRetry")}</li>
            <li>{t("processing.advanced.helpCorrection", {limit: driftLimit})}</li>
          </ol>
        </HelpPopover>
        <label className="checkbox vacuum-switch app-switch pattern-card__enable pattern-profile-panel__recognition-enable">
          <input type="checkbox" role="switch" aria-label={`${t("processing.imageRecognition")}: ${t("processing.enable")}`}
            checked={driftCompensation} disabled={locked}
            onChange={event => dispatch(setMillingImageRecognition(event.target.checked))} />
          <span className="vacuum-switch__track"><span className="vacuum-switch__thumb" /></span>
          <span>{t("processing.enable")}</span>
        </label>
        <button type="button" className="pattern-profile-panel__recognition-chevron-button"
          aria-expanded={recognitionExpanded}
          aria-label={t(recognitionExpanded ? "controls.collapse" : "controls.expand")}
          title={t(recognitionExpanded ? "controls.collapse" : "controls.expand")}
          onClick={toggleRecognition}>
          <span className="pattern-profile-panel__recognition-chevron" aria-hidden="true" />
        </button>
      </div>
      {(imageRecognitionOpen ?? recognitionOpen) && <div className="pattern-profile-panel__recognition-body">{imageRecognition}</div>}
    </section>}
    {liveViewPanel}
    {profileFilterHistory.length > 0 &&
      <FilterHistory items={profileFilterHistory} selectedPass={profileFilterPreview?.pass}
        onSelect={pass => dispatch(profileFilterPreviewSelected(pass))} />}
    {createProfile && <div className="pattern-profile-panel__interval">
      <span>{intervalLabel}</span>
      <NumberStepperInput value={profileCaptureInterval} min={1} max={10000} inputMode="numeric"
        ariaLabel={intervalLabel} disabled={locked || (visible && profileGrayFilter)} resetOnBlur
        onValueChange={value => dispatch(setProfileCaptureInterval(Number(value)))} />
      <HelpPopover title={intervalLabel} ariaLabel={t("processing.profileCreation.helpAria")}>
        <p>{t("processing.profileCreation.help")}</p>
      </HelpPopover>
    </div>}
  </div>;
}
