import { useEffect, useId, useMemo, useState } from "react";
import { useTranslation } from "../i18n";
import { useAppDispatch, useAppSelector } from "../store";
import { useExposureRun } from "../hooks/useExposureRun";
import { useOtherWorkspaceBusy } from "../hooks/useScanWorkspace";
import { exposureBusy, setMillingChangeThresholdPercent, setMillingRegistrationResolution, setMillingDriftLimitUm,
  setMillingReferenceSelectionActive, setMillingReferenceSelection,
  setAdvancedMillingContext,
  setExposureMode, setExposureViewZoom, setExposurePauseAfterView } from "../store/exposureSlice";
import { setPatternRoi } from "../store/processingSlice";
import { NumberStepperInput } from "./NumberStepperField";
import { MAX_SCAN_ZOOM } from "../lib/scanRegions";
import { fitMillingRoi, millingRegistrationBounds } from "../lib/millingRegistration";
import { patternBounds, type PatternRoi, PROFILE_PATTERN_KEY } from "../lib/processingPatterns";
import { profileReplayPatternKey } from "../lib/profileScope";
import { PROFILE_SAVE_REQUEST_EVENT } from "../lib/profileAdminApi";
import { Icon } from "./Icon";
import { HelpPopover } from "./HelpPopover";
import { ProfileFailureDialog } from "./ProfileFailureDialog";
import { usePatternTableTab } from "./PatternTable";

export function ExposureReviewPauseToggle() {
  const {t} = useTranslation(), dispatch = useAppDispatch();
  const enabled = useAppSelector(s => s.exposure.pauseAfterView);
  const phase = useAppSelector(s => s.exposure.phase);
  if (phase !== "running" && phase !== "paused") return null;
  return <button type="button" className={`image-panel-pause-toggle${enabled ? " image-panel-pause-toggle--active" : ""}`}
    aria-label={t("processing.exposure.pauseAtView")}
    aria-pressed={enabled}
    title={t("processing.exposure.pauseAtViewHelp")}
    onClick={() => dispatch(setExposurePauseAfterView(!enabled))}>
    <Icon name="pause" />
  </button>;
}

function useExposureScanLocks() {
  const scanBusy = useAppSelector(s => ["running", "stopping"].includes(s.scan.phase) || s.scan.streamRestarting || s.scan.infiniteActive || s.scan.roiTargetGrayRun.status === "running");
  const otherBusy = useOtherWorkspaceBusy();
  return { scanBusy, otherBusy };
}

export function LiveViewPanel({disabled}: {disabled: boolean}) {
  const {t} = useTranslation();
  const dispatch = useAppDispatch();
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const zoomValue = useAppSelector(s => s.exposure.viewZoom);
  const threshold = useAppSelector(s => s.exposure.millingChangeThresholdPercent);
  const viewBusy = useAppSelector(s => s.exposure.viewPhase === "queued" || s.exposure.viewPhase === "scanning");
  const toggle = () => setOpen(value => !value);
  return <section className="pattern-profile-panel__recognition live-view-panel">
    <div className="pattern-profile-panel__recognition-header">
      <button type="button" className="pattern-profile-panel__recognition-toggle"
        aria-expanded={open} aria-controls={bodyId} onClick={toggle}>
        {t("processing.exposure.liveViewTitle")}
      </button>
      <label className="patterns-exposure__zoom"
        title={t("processing.exposure.viewZoomHelp")}>
        <Icon name="zoomIn" />
        <NumberStepperInput value={zoomValue} min={1} max={MAX_SCAN_ZOOM} step={1}
          inputMode="numeric" ariaLabel={t("scan.zoom")} disabled={disabled || viewBusy}
          onValueChange={value => {
            const zoom = Number(value);
            if (Number.isInteger(zoom) && zoom >= 1 && zoom <= MAX_SCAN_ZOOM)
              dispatch(setExposureViewZoom(zoom));
          }} />
      </label>
      <button type="button" className="pattern-profile-panel__recognition-chevron-button"
        aria-expanded={open} aria-controls={bodyId} onClick={toggle}
        aria-label={t(open ? "controls.collapse" : "controls.expand")}>
        <span className="pattern-profile-panel__recognition-chevron" aria-hidden="true" />
      </button>
    </div>
    {open &&
      <div id={bodyId} className="pattern-profile-panel__recognition-body patterns-exposure__change-row">
        <div className="patterns-exposure__pause">
          <div className="patterns-exposure__change-label">
            <span id={`${bodyId}-change-threshold-label`}>{t("processing.exposure.changeThreshold")} <output>{threshold}%</output></span>
            <HelpPopover title={t("processing.exposure.changeThreshold")} ariaLabel={t("processing.exposure.changeThresholdHelp.aria")}>
              <p>{t("processing.exposure.changeThresholdHelp")}</p>
            </HelpPopover>
          </div>
          <div className="patterns-exposure__pause-shell">
            <div className="patterns-exposure__pause-slider" onClick={event => {
              if (event.button !== 0 || event.target instanceof HTMLInputElement) return;
              const rect = event.currentTarget.getBoundingClientRect();
              const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left - 4) / (rect.width - 8)));
              const next = threshold + (ratio < threshold / 100 ? -1 : 1);
              dispatch(setMillingChangeThresholdPercent(Math.max(0, Math.min(100, next))));
            }}>
              <div className="patterns-exposure__pause-track" />
              <div className="patterns-exposure__pause-ticks" aria-hidden="true">
                {Array.from({length: 21}, (_, index) => {
                  const value = index * 5;
                  const major = index % 5 === 0;
                  return <span key={index} className={major ? "patterns-exposure__pause-tick--major" : ""}
                    style={{left:`${value}%`}}>{major && <i>{value}%</i>}</span>;
                })}
              </div>
              <input type="range" min={0} max={100} step={1} value={threshold}
                aria-labelledby={`${bodyId}-change-threshold-label`} aria-valuetext={`${threshold}%`}
                onChange={event => dispatch(setMillingChangeThresholdPercent(Number(event.target.value)))} />
            </div>
          </div>
        </div>
      </div>}
  </section>;
}

export function MillingRegistrationPanel({ resolutions, resolution, driftLimitInvalid, onDriftLimitInvalidChange }: {
  resolutions: number[];
  resolution: number | undefined;
  driftLimitInvalid: boolean;
  onDriftLimitInvalidChange: (invalid: boolean) => void;
}) {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const limit = useAppSelector(s => s.exposure.millingDriftLimitUm);
  const exposureLocked = useAppSelector(s => exposureBusy(s.exposure.phase) || s.exposure.viewPhase === "queued" || s.exposure.viewPhase === "scanning");
  const { scanBusy, otherBusy } = useExposureScanLocks();
  const enabled = useAppSelector(s => s.exposure.millingImageRecognition);
  const disabled = !enabled || exposureLocked || scanBusy || otherBusy;
  return <div className="milling-registration-panel">
    <label className="milling-registration-panel__row">
      <span>{t("processing.advanced.resolution")}</span>
      <select className="select milling-registration-panel__resolution"
        value={resolution ?? ""} disabled={disabled || resolution === undefined}
        onChange={event => dispatch(setMillingRegistrationResolution(Number(event.target.value)))}>
        {resolution === undefined && <option value="">{t("processing.advanced.resolutionUnavailableOption")}</option>}
        {resolutions.map(size => <option key={size} value={size}>{size} × {size}</option>)}
      </select>
    </label>
    <label className="milling-registration-panel__row milling-registration-panel__buffer">
      <span title={t("processing.advanced.driftLimitHelp")}>{t("processing.advanced.driftLimit")}</span>
      <NumberStepperInput value={limit} min={0} step={0.1}
        ariaLabel={t("processing.advanced.driftLimit")} disabled={disabled} invalid={driftLimitInvalid}
        onValueChange={value => {
          const limitUm = Number(value);
          const valid = value.trim() !== "" && Number.isFinite(limitUm) && limitUm >= 0;
          onDriftLimitInvalidChange(!valid);
          if (valid) dispatch(setMillingDriftLimitUm(limitUm));
        }} />
    </label>
    <MillingReferenceControl busy={exposureLocked} disabled={disabled} />
    {driftLimitInvalid && <p className="scan-inline-error" role="status">{t("processing.advanced.driftLimitInvalid")}</p>}
  </div>;
}

function MillingReferenceControl({busy, disabled}: {busy: boolean; disabled: boolean}) {
  const {t} = useTranslation(), dispatch = useAppDispatch();
  const selection = useAppSelector(s => s.exposure.millingReferenceSelection);
  const selectionActive = useAppSelector(s => s.exposure.millingReferenceSelectionActive);
  const referenceHint = t(selectionActive ? "processing.advanced.referencePrompt"
    : selection ? "processing.advanced.referenceSelected" : "processing.advanced.referenceInstruction");
  return <div className="milling-registration-panel__row milling-reference-control">
    <span tabIndex={0} data-tooltip={referenceHint}
      aria-description={referenceHint}>{t("processing.advanced.referenceTitle")}</span>
    {selection
      ? <button type="button" className="btn"
        disabled={busy} onClick={() => dispatch(setMillingReferenceSelection(null))}>
        <Icon name="x" tone="danger" />
        {t("processing.advanced.referenceClear")}
      </button>
      : <button type="button" className="btn btn--primary"
        aria-pressed={selectionActive} disabled={disabled}
        onClick={() => dispatch(setMillingReferenceSelectionActive(!selectionActive))}>
        <Icon name={selectionActive ? "x" : "edit"} tone={selectionActive ? "danger" : "accent"} />
        {t(selectionActive ? "processing.advanced.referenceCancel" : "processing.advanced.referenceSelect")}
      </button>}
  </div>;
}

function roiSize(roi: PatternRoi) {
  const b = patternBounds(roi);
  const size = (n: number) => Number(n.toPrecision(5));
  return `${size(b.x_end - b.x_start)} × ${size(b.y_end - b.y_start)} µm`;
}

export function ExposureControls({disabled = false, advancedMilling = false, imageAvailable = false,
  registrationUnavailable = false, driftLimitInvalid = false}: {
  disabled?: boolean;
  advancedMilling?: boolean;
  imageAvailable?: boolean;
  registrationUnavailable?: boolean;
  driftLimitInvalid?: boolean;
}) {
  const {t} = useTranslation(), dispatch = useAppDispatch();
  const {state, start, stop, resume} = useExposureRun();
  useEffect(() => {
    dispatch(setAdvancedMillingContext(advancedMilling));
    return () => { dispatch(setAdvancedMillingContext(false)); };
  }, [advancedMilling, dispatch]);
  useEffect(() => {
    if (state.mode !== "milling" && !exposureBusy(state.phase)) dispatch(setExposureMode("milling"));
  }, [dispatch, state.mode, state.phase]);
  const defaults = useAppSelector(s => s.status.defaults);
  const defaultsReady = Boolean(defaults);
  const patterns = useAppSelector(s => s.processing);
  const advanced = usePatternTableTab() === "custom";
  const { scanBusy, otherBusy } = useExposureScanLocks();
  const viewBusy = state.viewPhase === "queued" || state.viewPhase === "scanning";
  const busy = exposureBusy(state.phase) || viewBusy;
  const enabled = patterns.specs.find(spec => {
    const instance = patterns.instances[spec.key];
    return spec.key === patterns.activeKey &&
      instance?.enabled && instance.roi && (advanced || instance.typeKey !== PROFILE_PATTERN_KEY);
  });
  const replayingProfile = useAppSelector(s => profileReplayPatternKey(s, advancedMilling) !== null);
  const profileSaveAction = useAppSelector(s => patterns.activeKey ? s.exposure.profileSaveActions[patterns.activeKey] : undefined);
  const imageRequired = advancedMilling && !replayingProfile && !imageAvailable;
  const exposureUnavailable = registrationUnavailable || driftLimitInvalid || patterns.status !== "ready" ||
    !patterns.lensLookup || !enabled || imageRequired;
  const field = useAppSelector(s => s.scan.roi);
  // The drift margin only constrains the ROI while drift compensation is on.
  const spec = advancedMilling && state.millingImageRecognition && !replayingProfile && !driftLimitInvalid ? enabled : undefined;
  const instance = spec && patterns.instances[spec.key];
  const roi = instance?.roi;
  const limit = state.millingDriftLimitUm;
  const width = Number(instance?.parameters.lineWidth ?? 0.5);
  const fit = useMemo(() => {
    if (!roi || !spec || millingRegistrationBounds(roi, field, limit)) return null;
    return {key: spec.key, original: roi, proposal: fitMillingRoi(roi, field, limit, spec.model, width)};
  }, [roi, spec, field, limit, width]);
  const fitHint = fit?.proposal
    ? `${t("processing.advanced.fitHint", {limit})}\n${roiSize(fit.original)} → ${roiSize(fit.proposal)}`
    : undefined;
  const startDisabled = state.mode !== "milling" || !!fit || disabled || !defaultsReady || busy || scanBusy || otherBusy || (!replayingProfile && exposureUnavailable);
  const showProfileSave = state.profileCreation && !!profileSaveAction &&
    ["completed", "stopped", "error"].includes(state.phase);
  return <footer className="patterns-exposure patterns-exposure__body" aria-label={t("processing.exposure.millingTab")}>
    {state.phase === "paused" && !state.millingProgress && <p className="scan-inline-note" role="status">{t("processing.exposure.paused").replace("{step}", state.progress.find(n => n.id === state.pausedAfterId)?.caption ?? "")}</p>}
    {fit && !fit.proposal && !busy && <p className="scan-inline-error" role="alert">
      {t("processing.advanced.fitUnavailable", {limit})}
    </p>}
    {state.error && <p className="scan-inline-error" role="alert">{state.error}</p>}
    <ProfileFailureDialog />
    {state.guardPause && <p className="scan-inline-note" role="alert">{t("processing.guard.paused")}</p>}
    <div className="patterns-exposure__controls">
      <button type="button" className="btn btn--stop" disabled={!busy || state.phase === "stopping"}
        onClick={() => void stop()}><Icon name="hand" />{t("scan.stop")}</button>
      {fit?.proposal && !busy && <input type="checkbox" className="patterns-exposure__fit"
        checked={false} disabled={disabled || scanBusy || otherBusy}
        aria-label={t("processing.advanced.fitApply")} aria-description={fitHint} data-tooltip={fitHint}
        onChange={event => {
          if (!event.currentTarget.checked || !fit.proposal) return;
          event.currentTarget.blur();
          dispatch(setPatternRoi({key: fit.key, roi: fit.proposal}));
        }} />}
      {state.phase === "paused"
        ? <button type="button" className="btn btn--primary" disabled={viewBusy || !!state.guardPause} title={t("processing.exposure.resumeHelp")}
            onClick={resume}><Icon name="play" tone="success" />{t("processing.exposure.resume")}</button>
        : <button type="button" className="btn btn--primary" disabled={showProfileSave ? state.profileSaving : startDisabled}
            title={fit ? t("processing.advanced.geometryError", {limit}) : replayingProfile ? t("processing.customPatterns.profileReplay") :
              imageRequired ? t("processing.advanced.imageRequired") : registrationUnavailable
              ? t("processing.advanced.serviceError") : driftLimitInvalid
                ? t("processing.advanced.driftLimitInvalid") : t("processing.exposure.startHelp")}
            onClick={() => showProfileSave && patterns.activeKey
              ? window.dispatchEvent(new CustomEvent(PROFILE_SAVE_REQUEST_EVENT, {detail: patterns.activeKey}))
              : void start({registerMilling: advancedMilling})}>
            {showProfileSave
              ? <><Icon name="database" />{t(profileSaveAction === "update" ? "recipes.update" : "processing.customPatterns.profileSave")}</>
              : <><Icon name="play" tone="success" />{t("processing.exposure.start")}</>}
          </button>}
    </div>
  </footer>;
}
