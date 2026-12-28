import {useState, type ReactNode} from "react";
import { useTranslation } from "../i18n";
import { useAppDispatch, useAppSelector } from "../store";
import { exposureBusy, setMillingImageRecognition, setProfileCreation } from "../store/exposureSlice";
import { PROFILE_PATTERN_KEY } from "../lib/processingPatterns";
import { HelpPopover } from "./HelpPopover";
import { PatternTechnologyNode } from "./PatternTechnologyNode";
import { GrayLevelFilterCard } from "./GrayLevelFilterCard";

export function PatternProfilePanel({ children, liveViewPanel, imageRecognition, imageRecognitionOpen, onImageRecognitionOpenChange }: {
  children: ReactNode; liveViewPanel?: ReactNode; imageRecognition?: ReactNode; imageRecognitionOpen?: boolean;
  onImageRecognitionOpenChange?: (open: boolean) => void;
}) {
  const [recognitionOpen, setRecognitionOpen] = useState(false);
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const { profileCreation, profileSaving, phase, viewPhase } = useAppSelector(s => s.exposure);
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
    <GrayLevelFilterCard locked={locked} />
  </div>;
}
