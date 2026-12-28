import {useEffect, useState, type ReactNode} from "react";
import { useTranslation } from "../i18n";
import { useAppDispatch, useAppSelector } from "../store";
import { profileSimulation } from "../lib/profileScope";
import { rateProfilePass, setProfileTraining, continueProfileReview, profileFilterPreviewSelected, exposureBusy, setProfileCaptureInterval, setProfileCreation, setProfileGrayFilter } from "../store/exposureSlice";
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
  const { profileCreation, profileGrayFilter, profileFilterPreview, profileFilterHistory, profileCaptureInterval, phase, viewPhase } = useAppSelector(s => s.exposure);
  const selectedPattern = useAppSelector(s => {
    const key = s.processing.activeKey ?? s.exposure.profileExpandedKey ?? PROFILE_PATTERN_KEY;
    return s.processing.specs.find(spec => spec.key === key) ??
      s.processing.specs.find(spec => spec.key === PROFILE_PATTERN_KEY);
  });
  const driftLimit = useAppSelector(s => s.exposure.millingDriftLimitUm);
  const stairCut = selectedPattern?.model === "StairCutModel";
  const locked = exposureBusy(phase) || viewPhase === "queued" || viewPhase === "scanning";
  const createProfile = profileCreation;
  const visible = useAppSelector(profileSimulation);
  const {profileTraining, reviewPass, ratings} = useAppSelector(s => s.exposure);
  const [draft, setDraft] = useState<{pass:number; value:string} | null>(null);
  useEffect(() => {
    if (!visible && !locked && profileGrayFilter) dispatch(setProfileGrayFilter(false));
    if (reviewPass === undefined) setDraft(null);
  }, [dispatch,visible,locked,profileGrayFilter,reviewPass]);
  const score = draft && draft.pass === reviewPass ? draft.value : "";
  const reviewing = reviewPass !== undefined && profileFilterPreview?.pass === reviewPass;
  const valid = /^[0-5]$/.test(score);
  const average = ratings.length ? ratings.reduce((sum, item) => sum + item.score, 0) / ratings.length : null;
  const exportScores = () => {
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([JSON.stringify(ratings, null, 2)], {type:"application/json"}));
    link.download = "profile-scores.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };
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
    {visible && <div className="profile-training">
      <label className="checkbox"><input type="checkbox" checked={profileTraining}
        disabled={locked && !profileGrayFilter}
        onChange={e => {
          setDraft(null);
          if (e.target.checked && !profileGrayFilter) dispatch(setProfileGrayFilter(true));
          dispatch(setProfileTraining(e.target.checked));
        }}/>{t("processing.profileCreation.training")}</label>
      <div className="pattern-profile-panel__interval pattern-profile-panel__score">
        <span>{t("processing.profileCreation.score")}</span>
        <NumberStepperInput key={reviewPass ?? "idle"} min={0} max={5} step={1} inputMode="numeric"
          className={average !== null && average >= 4.9 ? "profile-score-good" : ""}
          value={score} invalid={!!score && !valid} ariaLabel={t("processing.profileCreation.score")}
          disabled={!reviewing}
          onValueChange={value => reviewPass !== undefined && setDraft({pass:reviewPass, value})}/>
        <HelpPopover title={t("processing.profileCreation.score")} ariaLabel={t("processing.profileCreation.scoreHelpLabel")}>
          <p>{t("processing.profileCreation.scoreHelp")}</p>
        </HelpPopover>
      </div>
      {reviewPass !== undefined && <div className="profile-training__score-actions">
        <button type="button" className="btn" disabled={!reviewing || !valid || ratings.some(item => item.pass === reviewPass)}
          onClick={() => dispatch(rateProfilePass({pass:reviewPass, score:Number(score)}))}>
          <span aria-hidden="true">▣ </span>{t("processing.profileCreation.save")}</button>
        <button type="button" className="btn btn--primary" disabled={!ratings.some(item => item.pass === reviewPass)}
          onClick={() => { dispatch(continueProfileReview()); }}>
          <span aria-hidden="true">▶ </span>{t("processing.profileCreation.continue")}</button>
      </div>}
      {average !== null && <button type="button" className="btn btn--ghost" onClick={exportScores}>
        Ø {average.toFixed(2)} / 5 · {ratings.length} ↓ JSON</button>}
    </div>}
    {visible && profileGrayFilter && profileFilterPreview &&
      <FilterHistory items={profileFilterHistory} selectedPass={profileFilterPreview.pass}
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
