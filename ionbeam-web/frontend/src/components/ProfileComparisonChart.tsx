import {loadFrameImage} from "./FrameStrip";
import { PROFILE_SAVED_EVENT, PROFILE_DELETED_EVENT, PROFILE_SAVE_REQUEST_EVENT, type ProfileScope } from "../lib/profileAdminApi";
import { calibrations, withCalibrationProgress, type CalibrationDestination, type CalibrationRow } from "../lib/techNodeCalibration";
import { createContext, memo, startTransition, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore,
  type ReactNode } from "react";
import { createPortal } from "react-dom";
import { HelpPopover } from "./HelpPopover";
import {prepareExposureSequence} from "../lib/exposureSequence";
import { profileBoundaries, recessEquivalentPasses, recessPreview } from "../lib/profileEndpoint";
import { profileTestEnabled } from "../lib/profileTestSetting";
import {GuardPanel} from "./GuardPanel";
import {guardBindable} from "../lib/profileGuard";
import { apiUrl } from "../lib/backendUrl";
import { selectedEquipmentId, selectedEquipmentRegion } from "../lib/adminActivity";
import { scanAuthHeaders } from "../lib/authIdentity";
import { loadSavedProfile } from "../lib/savedProfileLoader";
import { confirmProfileSave } from "../lib/profileGray";
import { useTranslation } from "../i18n";
import { scansUseHardware } from "../lib/takeoverTiming";
import { nominalDepthPerPassNM } from "../lib/patternExposure";
import { firstOxideLayerDefaultNM } from "../lib/technicalNodeDefaults";
import { layerIntegrity } from "../lib/layerIntegrity";
import { LayerType, layerRuns, profileLayerTypes, profileMetalNumbers, savedLayerType } from "../lib/layerType";
import { DEFAULT_METAL_RATIO, profileMetalContrast, profileMetalEvidenceSeries,
  profileTransitionEvidence, type ProfileMetalContrast, type ProfileMetalEvidence, type ProfileSample, type ProfileTransitionEvidence,
  type ProfileTransitionKind } from "../lib/profileGray";
import { nearestMetalByRatio, weakestMetalRatio } from "../lib/materialGrayLookup";
import { profilePointReached, profileReplayPatternKey, profileSeriesKey, profileTechnologyNode, subscribeProfileEquipment, type ProfileGateStatus } from "../lib/profileScope";
import { useAppDispatch, useAppSelector } from "../store";
import { buildProfileSeries, closeProfileImageReview, exposureBusy, profileGatePublished, profileTransitionSampleKey,
  setProfileGuardEnabled, setProfileSaveAction, setProfileSaving, setSimulationEndpoint, type ProfileDocument, type ProfileTransitionSampleKey } from "../store/exposureSlice";
import { Icon } from "./Icon";
import { LoadingSpinner } from "./LoadingSpinner";
import { NumberStepperInput } from "./NumberStepperField";
import { LayerControl } from "./LayerControl";
import { fullCanvasImageExtent } from "../lib/imageScale";
import { selectGlobalPixelSize } from "../store/selectors";

const LAYER_RULE_YAML = `layer_rule:
  id: interconnect_plane_integrity
  applies_to: [M_i, V_i, "M_{i+1}"]
  invariants:
    - via_connects_adjacent_planes: true
    - dummy_is_derived_or_same_plane: true
    - honor_keepout_regions: [analog, rf, inductor, esd, seal_ring]
  pdk_bindings:
    pitch_nm: null
    min_width_nm: null
    min_space_nm: null
    mask_phases: 1
    density_window_um: null
    density_bounds: [null, null]
    max_coupling_cap_ratio: null`;

const PLOT_WINDOW = 120;
const NO_SAMPLES: ProfileSample[] = [];
const TRANSITION_COLUMNS = ["Id", "Measurement", "LayerType", "GrayLevel", "ContrastJump", "Depth"] as const;
export const ProfileMessagesHost = createContext<HTMLDivElement | null>(null);

function samePersistedValue(expected: unknown, actual: unknown): boolean {
  if (typeof expected === "number" && typeof actual === "number") return Math.abs(expected - actual) <= 0.011;
  if (expected && actual && typeof expected === "object" && typeof actual === "object" &&
      !Array.isArray(expected) && !Array.isArray(actual)) {
    const left = Object.entries(expected);
    const right = actual as Record<string, unknown>;
    return left.length === Object.keys(right).length && left.every(([key, value]) =>
      Object.hasOwn(right, key) && samePersistedValue(value, right[key]));
  }
  return expected === actual;
}

function DeferredProfilePlot({render}: {render: (width: number) => ReactNode}) {
  const plotRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(320);
  const [plot, setPlot] = useState<ReactNode>(null);
  const latest = useRef({render, width});
  const cancelPending = useRef<(() => void) | null>(null);
  useEffect(() => {
    const container = plotRef.current;
    if (!container) return;
    const measure = () => {
      if (container.clientWidth > 0) setWidth(container.clientWidth);
    };
    measure();
    if (!window.ResizeObserver) return;
    const observer = new window.ResizeObserver(measure);
    observer.observe(container);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    latest.current = {render, width};
    // A draw that is already scheduled picks up the newest renderer. Cancelling and rescheduling on every
    // commit starved the plot while samples kept arriving faster than the idle timeout.
    if (cancelPending.current) return;
    // The table has committed by the time drawing is scheduled.
    const draw = () => {
      cancelPending.current = null;
      startTransition(() => setPlot(latest.current.render(latest.current.width)));
    };
    if (typeof window.requestIdleCallback === "function") {
      const task = window.requestIdleCallback(draw, {timeout: 200});
      cancelPending.current = () => window.cancelIdleCallback(task);
    } else {
      const task = setTimeout(draw, 0);
      cancelPending.current = () => clearTimeout(task);
    }
  }, [render, width]);
  useEffect(() => () => {
    cancelPending.current?.();
    cancelPending.current = null;
  }, []);
  return <div ref={plotRef} className="profile-gray__plot">{plot}</div>;
}

const cornerOptions = [
  ["TT", "typ", "typ", "typical"],
  ["FF", "f", "f", "fast"],
  ["SS", "s", "s", "slow"],
  ["FS", "f", "s", "fs"],
  ["SF", "s", "f", "sf"],
] as const;

function CornerField({value, disabled, autoFocus, onChange, savedCorners}: {
  savedCorners?: string[];
  value: string; disabled: boolean; autoFocus?: boolean; onChange: (value: string) => void;
}) {
  const {t} = useTranslation();
  const id = useId();
  const [open, setOpen] = useState(false);
  return <div className="field">
    <div className="calibration-corner-label">
      <label htmlFor={id}>{t("techCal.corner")}</label>
      <button type="button" className="help-btn" title={t("techCal.cornerHelp")}
        aria-label={t("techCal.cornerHelp")} aria-expanded={open} aria-controls={id + "-help"}
        onClick={() => setOpen(current => !current)}><Icon name="help" /></button>
    </div>
    <select id={id} className="select" autoFocus={autoFocus} required={!!autoFocus || !!savedCorners}
      disabled={disabled} value={value} aria-describedby={open ? id + "-help" : undefined}
      onChange={event => onChange(event.currentTarget.value)}>
      <option value="" disabled>{t(savedCorners ? "techCal.choose" : "techCal.select")}</option>
      {!savedCorners && value && !cornerOptions.some(([code]) => code === value) &&
        <option value={value}>{value}</option>}
      {(savedCorners ?? cornerOptions.map(([code]) => code)).map(code =>
        <option key={code} value={code}>{code}</option>)}
    </select>
    <div id={id + "-help"} className="calibration-corner-guide" hidden={!open}>
      <div>{t("techCal.cornerGuide")}</div>
      <div className="calibration-corner-example">{t("techCal.cornerExample")}</div>
      <table aria-label={t("techCal.cornerHelp")}>
        <thead><tr><th>{t("techCal.corner")}</th><th>NMOS</th><th>PMOS</th><th>{t("techCal.behavior")}</th></tr></thead>
        <tbody>{cornerOptions.map(([code, n, p, behavior]) =>
          <tr key={code}><th scope="row">{code}</th><td>{t(`techCal.${n}`)}</td>
            <td>{t(`techCal.${p}`)}</td><td>{t(`techCal.${behavior}`)}</td></tr>)}</tbody>
      </table>
      <div>{t("techCal.cornerUnknown")}</div>
    </div>
  </div>;
}

function CalibrationDialog({input, node, initialCorner, close, saved, load, source}: {
  input: string; node: string; initialCorner: string;
  close: () => void; saved: (json: string) => void;
  load?: (row: CalibrationRow) => void; source?: CalibrationRow;
}) {
  const {t} = useTranslation();
  const title = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const [corner, setCorner] = useState(initialCorner);
  const [target, setTarget] = useState<CalibrationDestination>();
  const [rows, setRows] = useState<CalibrationRow[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    let active = true;
    setError("");
    setTarget(undefined);
    (async () => {
      const destination = await calibrations.destination();
      const records = await calibrations.forNode(node);
      if (active) { setRows(records); setTarget(destination); }
    })().catch(e => { if (active) setError(e instanceof Error ? e.message : String(e)); });
    return () => { active = false; };
  }, [retry, node]);
  const value = corner.trim();
  const valid = !!value && !/^EXAMPLE/i.test(value);
  const previous = rows.find(row => row.document.node === node && row.document.corner === value);
  const stale = !load && source && source.document.corner === value && source.revision !== previous?.revision;
  const mode = (v: "remote" | "local") => t(v === "remote" ? "settings.admin.db.remote" : "settings.admin.db.local");
  const save = async () => {
    if (!target || busy || stale) return;
    if (load) {
      if (previous) load(previous);
      return;
    }
    if (!valid) return;
    setBusy(true);
    setError("");
    try {
      const document = {...JSON.parse(input), corner: value};
      const written = await withCalibrationProgress(async () => {
        const current = await calibrations.destination();
        if (current.active_mode !== target.active_mode || current.configured_mode !== target.configured_mode)
          return false;
        await calibrations.save(document, previous);
        return true;
      });
      if (!written) {
        setTarget(undefined);
        setError(t("techCal.changed"));
        return;
      }
      saved(JSON.stringify(document, null, 2));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally { setBusy(false); }
  };
  return createPortal(<dialog ref={dialog} className="modal calibration-save" aria-labelledby={title}
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <form onSubmit={event => { event.preventDefault(); event.stopPropagation(); void save(); }}>
      <div className="modal__header">
        <span className="modal__title" id={title}>{t(load ? "techCal.load" : "techCal.title")} · {node}</span>
        <button type="button" className="modal__close" aria-label={t("help.close")} disabled={busy}
          onClick={close}><Icon name="x" /></button>
      </div>
      <div className="modal__body">
        {target ? <div className="calibration-save__target">
          <span>{t("techCal.database")}</span><strong>{mode(target.active_mode)}</strong>
          {target.configured_mode !== target.active_mode &&
            <span>{t("techCal.configured", {mode: mode(target.configured_mode)})}</span>}
        </div> : !error && <LoadingSpinner inline size={18} />}
        {load ? target && (rows.length ? <>
          <CornerField value={previous ? value : ""} disabled={busy} onChange={setCorner}
            savedCorners={rows.map(row => row.document.corner)} />
          {previous && <span>{t("settings.admin.profileData.updated")} · {new Date(previous.updatedAt).toLocaleString()}</span>}
          {input.trim() && <strong role="status">{t("techCal.discard")}</strong>}
        </> : <span role="status">{t("techCal.empty", {node})}</span>) : <>
          <CornerField autoFocus value={corner} disabled={busy} onChange={setCorner} />
          {!valid && <span>{t(value ? "techCal.invalid" : "techCal.prompt")}</span>}
          {target && stale && <strong role="alert">{t("techCal.stale")}</strong>}
          {target && !stale && previous && <strong role="status">{t("techCal.replace", {node, corner: value})}</strong>}
        </>}
        {error && <span role="alert" className="profile-integrity__error">{error}</span>}
      </div>
      <div className="calibration-save__footer">
        <button type="button" className="btn" disabled={busy} onClick={close}><Icon name="x" />{t("settings.admin.customPatterns.cancel")}</button>
        {error && <button type="button" className="btn" onClick={() => setRetry(n => n + 1)}>
          <Icon name="refresh" />{t("settings.admin.profileData.refresh")}</button>}
        <button type="submit" className="btn btn--primary calibration-submit" aria-busy={busy} disabled={!target || busy || stale || (load ? !previous : !valid)}>
          <span hidden={!busy}><LoadingSpinner inline size={20} ariaLabel={t("settings.admin.customPatterns.saving")} /></span>
          {!busy && <Icon name={load ? "download" : previous ? "refresh" : "save"} />}
          {t(load ? "techCal.load" : busy ? "settings.admin.customPatterns.saving" : previous ? "techCal.overwrite" : "settings.admin.customPatterns.save")}
        </button>
      </div>
    </form>
  </dialog>, document.body);
}

/** Memoized: the pattern card re-renders for exposure progress that does not change this plot. */
export const ProfileComparisonChart = memo(function ProfileComparisonChart({patternKey}: {patternKey: string}) {
  const equipmentId = useSyncExternalStore(subscribeProfileEquipment, selectedEquipmentId);
  const region = useSyncExternalStore(subscribeProfileEquipment, selectedEquipmentRegion);
  const technologyNode = useAppSelector(s => profileTechnologyNode(s.processing.instances[patternKey]));
  const scopeKey = profileSeriesKey(patternKey, technologyNode, region, equipmentId);
  return <ProfileChart key={scopeKey} {...{patternKey, equipmentId, region, technologyNode, scopeKey}} />;
});

function ProfileChart({patternKey, equipmentId, region, technologyNode, scopeKey}: {
  patternKey: string; equipmentId: number | null; region: string; technologyNode: string | null; scopeKey: string;
}) {
  const chartId = useId();
  const messagesHost = useContext(ProfileMessagesHost);
  const {t, fmt} = useTranslation();
  const dispatch = useAppDispatch();
  const profileImageScaleUM = useAppSelector(state => {
    const extent = fullCanvasImageExtent(state.scan.roi, selectGlobalPixelSize(state));
    if (!extent) return null;
    const unitsToUM: Record<string, number> = {m: 1e6, mm: 1e3, um: 1, "µm": 1, "μm": 1, nm: 1e-3};
    const factor = unitsToUM[extent.unit];
    const widthUM = extent.x * factor;
    return Number.isFinite(widthUM) && widthUM > 0 ? widthUM : null;
  });
  const activeReviewOwner = useAppSelector(s => s.exposure.profileImageReview?.owner);
  const highlight = useAppSelector(s => s.exposure.profileHighlight?.key === scopeKey ? s.exposure.profileHighlight : null);
  const trackedTransitions = useMemo(() => new Set<string>(highlight?.transitions ?? []), [highlight?.transitions]);
  const tableWrap = useRef<HTMLDivElement | null>(null);
  const liveSeries = useAppSelector(s => s.exposure.profileSeries[scopeKey]);
  const simulationEndpoint = useAppSelector(s => s.exposure.simulationEndpoint);
  const startMetal = useAppSelector(s => s.exposure.startMetal);
  const filterEnabled = useAppSelector(s => s.exposure.profileGrayFilter);
  const profileCreation = useAppSelector(s => s.exposure.profileCreation);
  const millingMode = useAppSelector(s => s.exposure.mode === "milling");
  const simulatedProfile = useAppSelector(s => !s.exposure.profileCreation &&
    s.exposure.mode === "milling" && !scansUseHardware(s.status.defaults?.is_production, s.status.sessionSimulation));
  const progress = useAppSelector(s => s.exposure.profileProgress?.key === scopeKey ? s.exposure.profileProgress : null);
  const completed = useAppSelector(s => s.exposure.phase === "completed");
  const endpointAvailable = useAppSelector(s => s.status.defaults?.is_production === false &&
    profileTestEnabled(s.settings.draft ?? s.settings.source, s.status.defaults?.is_production) &&
    s.exposure.mode === "milling" && s.exposure.profileCreation &&
    profileReplayPatternKey(s, s.exposure.advancedMillingContext) === null);
  const busy = useAppSelector(s => exposureBusy(s.exposure.phase));
  const adcHalfPeriod = useAppSelector(s => Number(s.status.defaults?.adc?.adcHalfPeriod ?? 3));
  const [savedSeries, setSavedSeries] = useState<ReturnType<typeof buildProfileSeries> | null>(null);
  const [savedLiveSeries, setSavedLiveSeries] = useState<ReturnType<typeof buildProfileSeries> | null>(null);
  const [savedAvailable, setSavedAvailable] = useState<boolean | null>(null);
  const [liveMaterials, setLiveMaterials] = useState<Record<string, string>>({});
  const [savedMaterials, setSavedMaterials] = useState<Record<string, string>>({});
  const [rowPreview, setRowPreview] = useState<{key: string; phase: string} | null>(null);
  const [targetIndex, setTargetIndex] = useState<number | null>(null);
  const [layerProfileCollapsed, setLayerProfileCollapsed] = useState(true);
  const guardEnabled = useAppSelector(s => s.exposure.profileGuardEnabled);
  const guardPaused = useAppSelector(s=>s.exposure.guardPause === scopeKey);
  useEffect(()=>{if (guardPaused) setLayerProfileCollapsed(false);},[guardPaused]);
  const [previewFrame, setPreviewFrame] = useState<number | null>(1);
  const [savedImageExpanded, setSavedImageExpanded] = useState(true);
  const [layerProfileZoom, setLayerProfileZoom] = useState<Record<string, number>>({});
  const [recessPercent, setRecessPercent] = useState(35);
  const [recessRequested, setRecessEnabled] = useState(false);
  const query = new URLSearchParams({equipmentId: String(equipmentId), region, technologyNode: technologyNode ?? ""});
  const endpoint = apiUrl(`/api/processing/profile-history?${query}`);
  const selectedPass = useRef<{scope: string; pass: number} | null>(null);
  const boundaries = useMemo(() => profileBoundaries(savedSeries?.samples ?? NO_SAMPLES), [savedSeries]);
  useEffect(() => {
    const saved = savedSeries?.recess;
    const kept = selectedPass.current?.scope === endpoint
      ? boundaries.findIndex(boundary => boundary.pass === selectedPass.current?.pass) : -1;
    const restored = saved && savedSeries ? boundaries.findIndex(boundary =>
      profileTransitionSampleKey(savedSeries.samples[boundary.index]) === saved.target) : -1;
    const target = kept >= 0 ? kept : restored >= 0 ? restored : null;
    const restoreRow = target === null && saved?.target;
    setRowPreview(restoreRow ? {key: restoreRow, phase: "saved"} : null);
    setTargetIndex(target);
    setRecessPercent(saved?.percent ?? 35);
    setRecessEnabled((target === restored || !!restoreRow) && saved?.enabled === true);
  }, [savedSeries, boundaries, endpoint]);
  const liveSamples = liveSeries?.samples ?? NO_SAMPLES;
  const firstLiveSample = liveSamples[0];
  const savedSamples = savedSeries?.samples ?? NO_SAMPLES;
  const hasLiveSamples = liveSamples.length > 0;
  const hasProfileData = hasLiveSamples || savedSamples.length > 0 || savedAvailable === true;
  const series = savedSeries ?? liveSeries;
  const allSamples = series?.samples ?? NO_SAMPLES;
  const sampleIndex = useMemo(() => new Map(allSamples.map((sample, index) =>
    [profileTransitionSampleKey(sample), index])), [allSamples]);
  const candidates = series?.candidates;
  const candidatesByPass = useMemo(() => new Map(candidates?.map(candidate => [candidate.pass, candidate])), [candidates]);
  const profile = useAppSelector(s => s.processing.instances[patternKey]);
  const materials = useAppSelector(s => s.processing.materials);
  const lensLookup = useAppSelector(s => s.processing.lensLookup);
  const [liveDepthStep, setLiveDepthStep] = useState<string | null>(liveSeries?.replayDepth?.step ?? null);
  const [savedDepthStep, setSavedDepthStep] = useState<string | null>(null);
  const enteredDepthStep = savedSeries ? savedDepthStep : liveDepthStep;
  const setDepthStep = savedSeries ? setSavedDepthStep : setLiveDepthStep;
  const frameDrag = useRef<{id: number; end: number; clientX: number; direction: number; timer?: ReturnType<typeof setInterval>} | null>(null);
  function stopFrameDrag() {
    clearInterval(frameDrag.current?.timer);
    frameDrag.current = null;
  }
  const plotDrag = useRef<{id: number; x: number; end: number; step: number} | null>(null);
  const [windowEnd, setWindowEnd] = useState<number | null>(null);
  const hasScope = equipmentId !== null && region !== "" && technologyNode !== null;
  const [loadingInitialPlot, setLoadingInitialPlot] = useState(hasScope);
  const [saving, setSaving] = useState(false);
  const [confirmProfileOverride, setConfirmProfileOverride] = useState(false);
  const [profileSaveStatus, setProfileSaveStatus] = useState<"success" | "failed" | null>(null);
  const profileSaving = useAppSelector(s => s.exposure.profileSaving);
  const pending = loadingInitialPlot || saving || profileSaving;
  const [message, setMessage] = useState<{text: string; error?: true} | null>(null);
  const hasMessageError = Boolean(message?.error);
  useEffect(() => {
    setLayerProfileCollapsed(!(hasProfileData || endpointAvailable || hasMessageError));
  }, [hasProfileData, endpointAvailable, hasMessageError]);
  useEffect(() => {
    if (profileCreation) {
      setLoadingInitialPlot(false);
      setSavedAvailable(false);
      setSavedSeries(null);
      setSavedDepthStep(null);
      setPreviewFrame(null);
      setSavedImageExpanded(true);
      setWindowEnd(null);
      setProfileSaveStatus(null);
      setMessage(null);
      return;
    }
    if (!hasScope) return;
    let activeRequest: AbortController | undefined;
    const loadInitialPlot = async () => {
      activeRequest?.abort();
      const controller = new AbortController();
      activeRequest = controller;
      setLoadingInitialPlot(true);
      try {
        const saved = await loadSavedProfile({endpoint, headers: scanAuthHeaders()}, controller.signal);
        if (controller.signal.aborted) return;
        setSavedAvailable(!!saved?.samples.length);
        setPreviewFrame(1);
        setSavedSeries(saved);
        setSavedDepthStep(saved?.replayDepth?.step ?? null);
      } catch (error) {
        if (!controller.signal.aborted) setMessage({text: t("processing.customPatterns.profileDbError", {
          error: error instanceof Error ? error.message : String(error),
        }), error: true});
      } finally {
        if (!controller.signal.aborted) setLoadingInitialPlot(false);
      }
    };
    let availabilityRequest: AbortController | undefined;
    const clearSavedPlot = () => {
      activeRequest?.abort();
      availabilityRequest?.abort();
      setLoadingInitialPlot(false);
      stopFrameDrag();
      setSavedAvailable(false);
      setSavedSeries(null);
      setSavedDepthStep(null);
      setPreviewFrame(null);
      setSavedImageExpanded(true);
      setWindowEnd(null);
      setProfileSaveStatus(null);
      setMessage(null);
    };
    const onDeleted = (event: Event) => {
      const scope = (event as CustomEvent<ProfileScope>).detail;
      if (scope.region === region && scope.equipmentId === equipmentId && scope.technologyNode === technologyNode)
        clearSavedPlot();
    };
    const checkSavedAvailability = async () => {
      availabilityRequest?.abort();
      const controller = new AbortController();
      availabilityRequest = controller;
      try {
        const response = await fetch(`${endpoint}&available=1`, {
          cache: "no-store", headers: scanAuthHeaders(), signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
        });
        if (!response.ok) return;
        const available = (await response.json()).available === true;
        if (controller.signal.aborted) return;
        if (available) setSavedAvailable(true);
        else clearSavedPlot();
      } catch {
        // A failed availability check does not invalidate the last successful load.
      }
    };
    const markSaved = (event: Event) => {
      if ((event as CustomEvent<string>).detail === endpoint) {
        availabilityRequest?.abort();
        setSavedAvailable(true);
      }
    };
    void loadInitialPlot();
    window.addEventListener(PROFILE_DELETED_EVENT, onDeleted);
    window.addEventListener("focus", checkSavedAvailability);
    window.addEventListener(PROFILE_SAVED_EVENT, markSaved);
    return () => {
      availabilityRequest?.abort();
      window.removeEventListener(PROFILE_DELETED_EVENT, onDeleted);
      window.removeEventListener("focus", checkSavedAvailability);
      window.removeEventListener(PROFILE_SAVED_EVENT, markSaved);
      activeRequest?.abort();
    };
  }, [endpoint, hasScope, region, equipmentId, technologyNode, profileCreation, t]);
  useEffect(() => {
    if (allSamples.length === 0) setWindowEnd(null);
  }, [allSamples.length]);
  useEffect(() => {
    setSavedMaterials({});
  }, [savedSeries]);
  useEffect(() => {
    setLayerProfileZoom(savedSeries?.layerProfileZoom ?? {});
  }, [savedSeries]);
  useEffect(() => {
    setLiveMaterials({});
  }, [firstLiveSample]);
  const [cursorPass, setCursorPass] = useState<number | null>(null);
  // Replay pass zero is the first image. Live profiles can skip passes between captures.
  const cursorIndex = useMemo(() => {
    if (cursorPass === null || !allSamples.length) return null;
    const next = allSamples.findIndex((sample, i) => ("pass" in sample ? sample.pass : i) >= cursorPass);
    if (next < 0) return allSamples.length - 1;
    const before = allSamples[next - 1], after = allSamples[next];
    if (!before || !("pass" in before) || !("pass" in after)) return next;
    return next - 1 + (cursorPass - before.pass) / (after.pass - before.pass);
  }, [cursorPass, allSamples]);
  const followEnd = cursorIndex === null ? null : (Math.floor(cursorIndex / PLOT_WINDOW) + 1) * PLOT_WINDOW;
  const end = Math.min((busy ? followEnd : null) ?? windowEnd ?? allSamples.length, allSamples.length);
  useEffect(() => {
    if (followEnd !== null && busy) setWindowEnd(followEnd >= allSamples.length ? null : followEnd);
  }, [followEnd, busy, allSamples.length]);
  const start = Math.max(0, end - PLOT_WINDOW);
  const samples = allSamples.slice(start, end);
  const savedWindowEnd = windowEnd === null || !allSamples.length ? savedSamples.length :
    Math.min(savedSamples.length, Math.round(end / allSamples.length * savedSamples.length));
  const savedPlotSamples = savedSamples.slice(Math.max(0, savedWindowEnd - PLOT_WINDOW), savedWindowEnd);
  const livePlotStart = savedSeries ? Math.max(0, liveSamples.length - PLOT_WINDOW) : start;
  const livePlotEnd = savedSeries ? liveSamples.length : end;
  const livePlotSamples = liveSamples.slice(livePlotStart, livePlotEnd);
  const liveCandidatesByPass = useMemo(() => new Map(liveSeries?.candidates?.map(candidate =>
    [candidate.pass, candidate])), [liveSeries?.candidates]);
  const replay = allSamples.length > 0 && "image" in allSamples[0];
  const defaultFirstDepth = firstOxideLayerDefaultNM(technologyNode ?? undefined);
  const liveReplay = hasLiveSamples && "image" in liveSamples[0];
  const rate = materials.find(material => material.name === profile?.material)?.removalRateUM3PerNC;
  const recipeStep = profile && lensLookup ?
    nominalDepthPerPassNM(profile.parameters, lensLookup, Number(rate ?? profile.parameters.removalRate), adcHalfPeriod) : null;
  const savedFirstDepth = savedSeries?.replayDepth?.first.trim();
  const startDepth = savedFirstDepth && Number.isFinite(Number(savedFirstDepth)) && Number(savedFirstDepth) >= 0
    ? Number(savedFirstDepth) : defaultFirstDepth;
  const recipeDepthStep = recipeStep === null ? "" : String(recipeStep);
  // Automatically estimate one pass per replay frame unless a saved or entered step overrides it.
  const depthStep = enteredDepthStep ?? recipeDepthStep;
  const usingRecipe = enteredDepthStep === null && recipeStep !== null;
  const depthNM = (sample?: ProfileSample) => {
    if (!sample) return null;
    if ("pass" in sample) {
      if (sample.estimatedDepthNM != null) return sample.estimatedDepthNM;
      // Persisted cumulative dose lets a previously uncalibrated run acquire
      // an estimated depth as soon as a material removal rate is available.
      const removalRate = Number(rate ?? profile?.parameters.removalRate);
      const estimated = sample.cumulativeDose != null && removalRate > 0
        ? sample.cumulativeDose * removalRate * 1000 : null;
      return estimated !== null && Number.isFinite(estimated) ? estimated : null;
    }
    if (sample.recordedDepthNM != null) return sample.recordedDepthNM;
    if (sample.replayIndex === 0) return startDepth;
    if (!depthStep.trim()) return null;
    const estimated = startDepth + sample.replayIndex * Number(depthStep);
    return Number.isFinite(estimated) && estimated >= 0 ? estimated : null;
  };
  const label = (sample: {image: string} | {pass: number}) => "image" in sample ? sample.image :
    t("processing.customPatterns.profilePass", {pass: sample.pass});
  const sampleId = (sample: {replayIndex: number} | {pass: number}) => {
    return fmt("replayIndex" in sample ? sample.replayIndex + 1 : sample.pass, {useGrouping: false});
  };
  const sampleName = (sample: {replayIndex: number} | {pass: number}) => "replayIndex" in sample
    ? t("processing.customPatterns.profileFrame", {frame: sampleId(sample)}) : label(sample);
  const transitionId = (sample: {replayIndex: number} | {pass: number}) =>
    `${chartId}-metal-${"replayIndex" in sample ? sample.replayIndex : sample.pass}`;
  const savingMaterials = savedSeries !== null && Object.keys(savedMaterials).length > 0;
  const selectedBoundary = targetIndex === null ? undefined : boundaries[targetIndex];
  const canPreview = savedSamples.length > 0;
  useEffect(() => {
    const action = profileCreation && guardBindable(liveSeries?.detection) && hasLiveSamples && liveSeries !== savedLiveSeries && !loadingInitialPlot
      ? (savedSeries ? "update" : "save") : null;
    dispatch(setProfileSaveAction({key: patternKey, action}));
    return () => { dispatch(setProfileSaveAction({key: patternKey, action: null})); };
  }, [dispatch, patternKey, profileCreation, hasLiveSamples, liveSeries, savedLiveSeries, loadingInitialPlot, savedSeries]);
  const metalRatio = weakestMetalRatio(materials) ?? DEFAULT_METAL_RATIO;
  type Snapshot = NonNullable<ProfileSample["snapshot"]>;
  type RuntimeCapture = {id: string; pass: number; pattern_key: string; snapshot: Snapshot};
  const [runtimeCaptures, setRuntimeCaptures] = useState<RuntimeCapture[]>([]);
  const [loadedCapture, setLoadedCapture] = useState<{key: string; image: string | null; status: string;
    bounds?: Snapshot["bounds"]} | null>(null);
  const [captureListError, setCaptureListError] = useState("");
  useEffect(() => {
    if (!canPreview || !hasScope) return;
    const controller = new AbortController();
    const url = apiUrl(`/api/processing/profile-history/snapshots?${query}`);
    setCaptureListError("");
    void fetch(url, {headers: scanAuthHeaders(), cache: "no-store", signal: controller.signal}).then(async response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = await response.json();
      if (!controller.signal.aborted) setRuntimeCaptures(Array.isArray(body.snapshots) ? body.snapshots.filter((item: RuntimeCapture) =>
        typeof item?.id === "string" && item.pattern_key === patternKey && typeof item.snapshot?.image === "string") : []);
    }).catch(error => { if (!controller.signal.aborted) setCaptureListError(`Could not load runtime captures: ${error instanceof Error ? error.message : String(error)}`); });
    return () => controller.abort();
  }, [canPreview, hasScope, equipmentId, region, technologyNode, patternKey]);
  const linkChoices = useMemo(() => {
    const choices: Array<{key: string; label: string; trusted: boolean; snapshot?: Snapshot; replayImage?: string; embeddedImage?: string;
      frame?: {id: string; runId: string}}> = [];
    const append = (items: readonly ProfileSample[], source: string) => {
      items.forEach(sample => {
        const name = "pass" in sample ? `Pass ${sample.pass}` : `Frame ${sample.replayIndex + 1}`;
        if (sample.frame) choices.push({key: `${source}:${profileTransitionSampleKey(sample)}`,
          label: `${source} · ${name}`, trusted: true, frame: sample.frame});
        else if (sample.snapshot?.image) choices.push({key: `${source}:${profileTransitionSampleKey(sample)}`,
          label: `${source} · ${name}${sample.snapshot.source === "fixture" ? ` · ${sample.snapshot.fixtureName}` : sample.snapshot.source === "liveview" ? "" : " · legacy source unverified"}`,
          trusted: sample.snapshot.source === "liveview" || sample.snapshot.source === "fixture", snapshot: sample.snapshot});
        else if (sample.fixtureImage) choices.push({key: `${source}:${profileTransitionSampleKey(sample)}`,
          label: `${source} · ${name} · ${sample.fixtureImage.name}`, trusted: true, embeddedImage: sample.fixtureImage.data});
        else if ("image" in sample) choices.push({key: `${source}:${profileTransitionSampleKey(sample)}`,
          label: `${source} · ${name} · ${sample.image}`, trusted: true, replayImage: sample.image, embeddedImage: sample.imageData});
      });
    };
    if (savedSeries) append(savedSeries.samples, "Saved profile");
    if (liveSeries) append(liveSeries.samples, "Live profile");
    for (const capture of runtimeCaptures) choices.push({key: `runtime:${capture.id}`,
      label: `Runtime capture · ${capture.snapshot.source === "fixture" ? `frame ${capture.pass + 1} · ${capture.snapshot.fixtureName}` : `pass ${capture.pass}${capture.snapshot.source === "liveview" ? "" : " · legacy source unverified"}`}`,
      trusted: capture.snapshot.source === "liveview" || capture.snapshot.source === "fixture", snapshot: capture.snapshot});
    return choices;
  }, [savedSeries, liveSeries, runtimeCaptures]);
  // A live pass 0 is the pre-run baseline. Replay frames are ordered within the saved profile.
  const firstFrameIndex = savedSamples[0] && "pass" in savedSamples[0] && savedSamples[0].pass === 0 ? 1 : 0;
  const frameCount = savedSamples.length - firstFrameIndex;
  const frameForIndex = (index: number) => Math.max(1, index - firstFrameIndex + 1);
  const boundaryFrame = selectedBoundary ? frameForIndex(selectedBoundary.index) : 1;
  const [browsingFrames, setBrowsingFrames] = useState(false);
  // Interpolated passes between sparse captures use the nearest saved frame.
  // Keep the actual stop boundary independent of the displayed image.
  const following = !profileCreation && canPreview && cursorIndex !== null && (busy || !browsingFrames);
  const frame = Math.min(following ? frameForIndex(Math.round(cursorIndex)) : previewFrame ?? boundaryFrame, frameCount);
  const previewIndex = firstFrameIndex + frame - 1;
  const previewSample = savedSamples[previewIndex];
  // Keep the completed run's cursor until the operator browses frames again.
  useEffect(() => {
    if (following) setSavedImageExpanded(true);
  }, [following]);
  useEffect(() => {
    if (busy) setBrowsingFrames(false);
  }, [busy]);
  const showPreviewCursor = !busy && !profileCreation && canPreview && frame > 0 &&
    (cursorIndex === null || browsingFrames);
  function browseFrame(next: number) {
    setPreviewFrame(Math.max(1, Math.min(frameCount, next)));
    setBrowsingFrames(!busy);
    setSavedImageExpanded(true);
  }
  useEffect(() => {
    window.addEventListener("blur", stopFrameDrag);
    return () => {
      window.removeEventListener("blur", stopFrameDrag);
      stopFrameDrag();
    };
  }, [busy, profileCreation, savedSeries, canPreview]);
  const plotCursorIndex = showPreviewCursor ? previewIndex : cursorIndex;
  useEffect(() => {
    if (!showPreviewCursor) return;
    setWindowEnd(current => {
      const right = current ?? savedSamples.length;
      if (previewIndex >= right - PLOT_WINDOW && previewIndex < right) return current;
      const pageEnd = (Math.floor(previewIndex / PLOT_WINDOW) + 1) * PLOT_WINDOW;
      return pageEnd >= savedSamples.length ? null : pageEnd;
    });
  }, [showPreviewCursor, previewIndex, savedSamples.length]);
  const zoomKey = previewSample ? profileTransitionSampleKey(previewSample) : null;
  const captures = useMemo(() => new Map(linkChoices.filter(choice => choice.trusted)
    .map(choice => [choice.key, choice])), [linkChoices]);
  const linkedCapture = captures.get(`Saved profile:${zoomKey}`);
  const captureKey = linkedCapture?.key;
  const captureLabel = linkedCapture?.label;
  const snapshot = linkedCapture?.snapshot;
  const replayImage = linkedCapture?.replayImage;
  const embeddedImage = linkedCapture?.embeddedImage;
  const storedFrame = linkedCapture?.frame;
  const [frameActive, setFrameActive] = useState(false);
  const showFrameSpinner = canPreview && (frameActive || (!!captureKey && loadedCapture?.key !== captureKey));
  const captureImage = loadedCapture?.key === captureKey ? loadedCapture?.image ?? null : null;
  const captureBounds = loadedCapture?.key === captureKey ? loadedCapture?.bounds : undefined;
  const captureStatus = captureKey
    ? loadedCapture?.key === captureKey ? loadedCapture.status : "Loading profile image…"
    : linkChoices.length ? "No verified image is available for this layer."
      : captureListError || "No capture is available for this profile. Earlier live profiles did not save images.";
  useEffect(() => {
    if (!canPreview || !captureKey) {
      setLoadedCapture(null);
      return;
    }
    const controller = new AbortController();
    const load = async () => {
      const {image, bounds, note} = await loadFrameImage({snapshot, embeddedImage, replayImage, frame: storedFrame},
        query.toString(), controller.signal);
      if (!controller.signal.aborted) {
        setLoadedCapture({key: captureKey, image, bounds,
          status: bounds ? `${captureLabel} loaded${note}.` : `${captureLabel} loaded without recorded coordinates.`});
      }
    };
    void load().catch(error => {
      if (controller.signal.aborted) return;
      setLoadedCapture({key: captureKey, image: null,
        status: `Could not open profile image: ${error instanceof Error ? error.message : String(error)}`});
    });
    return () => controller.abort();
  }, [canPreview, captureKey, captureLabel, snapshot, replayImage, embeddedImage, storedFrame, endpoint]);
  const metalEvidence = useMemo(() => profileMetalEvidenceSeries(allSamples, metalRatio), [allSamples, metalRatio]);
  const startLayer = useAppSelector(s => s.exposure.startLayer);
  const layers = useMemo(() => {
    const result = profileLayerTypes(metalEvidence, startLayer === "Auto" ? "Auto" : startLayer === "Metal" ? LayerType.Metal : LayerType.Oxide, allSamples);
    const transitions = series?.detection?.transitions ?? [];
    // A reviewed annotation applies only until the next confirmed boundary.
    transitions.forEach((item,i)=>{
      if (item.source !== "manual") return;
      const end = transitions[i+1]?.pass ?? Infinity;
      allSamples.forEach((sample,index)=>{
        const position = "pass" in sample ? sample.pass : sample.replayIndex;
        if (position >= item.pass && position < end)
          result[index] = item.direction === "Oxide → Metal" ? LayerType.Metal : LayerType.Oxide;
      });
    });
    return result;
  }, [metalEvidence,startLayer,series?.detection,allSamples]);
  const layerTypes = useAppSelector(s => s.processing.layerTypes);
  const sampleWithMaterialChoice = (sample: ProfileSample, overrides: Record<string, string>): ProfileSample => {
    const choice = overrides[profileTransitionSampleKey(sample)];
    const legacy = sample.materialMatches?.[0];
    if (choice === undefined) {
      const mapped = savedLayerType(legacy, materials);
      return mapped && mapped !== legacy ? {...sample, materialMatches: [mapped]} : sample;
    }
    const {materialMatches: _savedChoice, ...measurement} = sample;
    return choice ? {...measurement, materialMatches: [choice]} : measurement;
  };
  const materialChoice = (sample: ProfileSample | undefined) => {
    const overrides = savedSeries ? savedMaterials : liveMaterials;
    const key = sample && profileTransitionSampleKey(sample);
    const closest = key ? layers[sampleIndex.get(key) ?? -1] : "";
    const savedChoice = savedLayerType(sample?.materialMatches?.[0], materials);
    const value = (key && (overrides[key] ?? savedChoice)) || closest || "";
    return {closest, savedChoice, value};
  };
  const effective = allSamples.map(sample => materialChoice(sample).value as LayerType);
  const metalNumbers = profileMetalNumbers(effective, startMetal, metalEvidence);
  const [review, setReview] = useState<{samples: typeof allSamples; key: string; input: string; source?: CalibrationRow}>();
  const reviewKey = JSON.stringify([startMetal, effective, metalNumbers]);
  const input = review?.samples === allSamples && review.key === reviewKey ? review.input : "";
  const integrity = layerIntegrity(effective, metalNumbers, technologyNode, input);
  const [dialogReview, setDialogReview] = useState<typeof review>();
  const [loadReview, setLoadReview] = useState<{samples: typeof allSamples; key: string}>();
  const loadingReview = loadReview?.samples === allSamples && loadReview.key === reviewKey;
  const dialogOpen = loadingReview || (!!input && !!review && dialogReview === review);
  const [notice, setNotice] = useState<{input: string; error?: string; loaded?: boolean}>();
  const editReview = (input: string, source = input && review?.samples === allSamples && review.key === reviewKey ? review.source : undefined) => {
    setNotice(undefined);
    setReview({samples: allSamples, key: reviewKey, input, source});
  };
  const reviewEditor = useRef<HTMLTextAreaElement>(null);
  const confirmReview = () => {
    if (!technologyNode || integrity.scopeIssue === "techCal.nodeMismatch") {
      reviewEditor.current?.focus();
      setNotice({input, error: t("techCal.nodeMismatch")});
      return;
    }
    setNotice(undefined);
    setDialogReview(review);
  };
  const hasMeasurements = metalEvidence.some(Boolean);
  const boundaryLabels = new Map<number, string>();
  const legacyNumbers = new Map<string, number>();
  boundaries.forEach(({pass, index: i}, index) => {
    // Older profiles without contrast measurements only have gray boundaries.
    if (!hasMeasurements) legacyNumbers.set(profileTransitionSampleKey(savedSamples[i]), startMetal - index);
    const number = hasMeasurements ? metalNumbers[i] : startMetal - index;
    boundaryLabels.set(pass, number === undefined ? layers[i] : `M ${number}`);
  });
  const metalNumberForSample = (sample: ProfileSample | undefined) => {
    if (!sample) return undefined;
    const key = profileTransitionSampleKey(sample);
    return metalNumbers[sampleIndex.get(key) ?? -1] ?? (!hasMeasurements ? legacyNumbers.get(key) : undefined);
  };
  const layerLabel = (layer: string, metalNumber?: number, expanded = false) => {
    switch (layer) {
      case LayerType.Oxide: return t("processing.customPatterns.profileLayerOxide");
      case LayerType.DummyM: return expanded ? t("processing.customPatterns.profileLayerDummyMTitle")
        : t("processing.customPatterns.profileLayerDummyM");
      case LayerType.Via: return expanded ? t("processing.customPatterns.profileLayerViaTitle")
        : t("processing.customPatterns.profileLayerVia");
      case LayerType.Metal: {
        const name = t("processing.customPatterns.profileLayerMetal");
        return metalNumber === undefined ? name : `${name} (M ${metalNumber})`;
      }
      default: return layer;
    }
  };
  const materialSelect = (sample: ProfileSample | undefined, rowName: string) => {
    const setOverrides = savedSeries ? setSavedMaterials : setLiveMaterials;
    const {closest, savedChoice, value} = materialChoice(sample);
    const metalNumber = metalNumberForSample(sample);
    return <select className="select profile-gray__material" value={value} disabled={pending || !sample}
      aria-label={`${t("processing.customPatterns.profileLayerType")} ${rowName}`}
      title={layerLabel(value, metalNumber, true) || undefined}
      onChange={event => {
        if (!sample) return;
        const key = profileTransitionSampleKey(sample);
        const nextValue = event.currentTarget.value;
        setOverrides(current => {
          const next = {...current};
          if (nextValue === savedChoice) delete next[key];
          else next[key] = nextValue;
          return next;
        });
      }}>
      <option value="">{closest ? t("processing.customPatterns.profileClosestMaterial") : "—"}</option>
      {layerTypes.map(layer => <option key={layer} value={layer} title={layerLabel(layer, metalNumber, true)}>
        {layerLabel(layer, metalNumber)}
      </option>)}
    </select>;
  };
  const liveMetalEvidence = useMemo(() => savedSeries ? profileMetalEvidenceSeries(liveSamples, metalRatio) : [],
    [savedSeries, liveSamples, metalRatio]);
  const metalAt = (index: number) => {
    const metal = metalEvidence[index] ?? null;
    const previous = metal?.onset ? allSamples[metal.previousMeasuredIndex ?? -1] : undefined;
    return {metal, metalBefore: previous ? {
      name: sampleName(previous), contrast: profileMetalContrast(previous, metalRatio), depth: depthNM(previous),
    } : null};
  };
  const plotRow = (sample: ProfileSample, index: number) => {
    const candidate = "pass" in sample ? candidatesByPass.get(sample.pass) : undefined;
    const previous = allSamples[index - 1];
    return {
      ...sample,
      ...metalAt(index),
      transition: "image" in sample ? profileTransitionEvidence(allSamples, index) : candidate?.transition ?? null,
      previousGrayLevel: candidate?.previousGrayLevel ?? previous?.grayLevel ?? null,
      previousContrastJump: candidate?.previousContrastJump ?? previous?.contrastJump ?? null,
      previousDepthNM: candidate?.previousDepthNM ?? depthNM(previous),
      depth: depthNM(sample),
    };
  };
  const plottedRows = samples.map((sample, i) => plotRow(sample, start + i));
  const lastPlottedSample = samples[samples.length - 1];
  // Include exits as well as entries, even without an adaptive gray jump.
  const layerChanged = (index: number) => index > 0 && layers[index] !== layers[index - 1];
  const layerOnsetRows = replay ? [] : allSamples.flatMap((sample, index) => {
    if (!("pass" in sample) || candidatesByPass.has(sample.pass)) return [];
    const evidence = metalAt(index);
    if (!evidence.metal?.onset && !layerChanged(index)) return [];
    const previous = allSamples[index - 1];
    return [{pass: sample.pass, grayLevel: sample.grayLevel, contrastJump: sample.contrastJump, depth: sample.estimatedDepthNM,
      previousGrayLevel: previous?.grayLevel ?? null, previousContrastJump: previous?.contrastJump ?? null,
      previousDepthNM: previous && "pass" in previous ? previous.estimatedDepthNM : null, ...evidence}];
  });
  const transitionRows = replay ? allSamples.map(plotRow).filter((row, i) => row.transition || row.metal?.onset || layerChanged(i)) :
    [...(candidates?.map(row => {
        const index = sampleIndex.get(profileTransitionSampleKey(row)) ?? -1;
        return {...row, ...metalAt(index), previousDepthNM: depthNM(allSamples[index - 1]), depth: depthNM(allSamples[index])};
      }) ?? []),
      ...layerOnsetRows].sort((a, b) => a.pass - b.pass);
  const transitionOptions = savedSeries ? transitionRows.flatMap(row => {
    const key = profileTransitionSampleKey(row);
    const index = sampleIndex.get(key);
    if (index === undefined) return [];
    return (["before", "raw", "after"] as const).map(phase => {
      // Match the measurements in the table. After uses the current sample.
      const i = phase === "before" ? index - 1 : index;
      const sample = savedSamples[i];
      const measurement = phase === "before" ? t("processing.customPatterns.profileBefore")
        : phase === "raw" ? t("processing.customPatterns.profileRaw") : t("processing.customPatterns.profileAfter");
      const layer = sample ? layerLabel(materialChoice(sample).value, metalNumberForSample(sample)) : "";
      const frame = frameForIndex(i);
      const available = i >= firstFrameIndex && !!sample;
      const pass = sample ? ("pass" in sample ? sample.pass : sample.replayIndex + 1) : undefined;
      return {key, phase, sampleIndex: i, value: `${key}:${phase}`, frame, pass, available,
        label: `${sampleId(row)} · ${measurement} · ${layer || "—"} · ${available ? t("processing.customPatterns.profileFrame", {frame}) : "—"}`};
    });
  }) : [];
  const activeRow = rowPreview && transitionOptions.find(option =>
    rowPreview.phase === "saved"
      ? option.available && profileTransitionSampleKey(savedSamples[option.sampleIndex]) === rowPreview.key
      : option.key === rowPreview.key && option.phase === rowPreview.phase);
  // The picker can point to a measurement before a transition, independently of the filmstrip.
  const targetSampleIndex = activeRow?.available ? activeRow.sampleIndex : selectedBoundary?.index;
  const boundarySample = targetSampleIndex === undefined ? undefined : savedSamples[targetSampleIndex];
  const nextBoundary = targetSampleIndex === undefined ? undefined :
    boundaries.find(boundary => boundary.index > targetSampleIndex);
  const layerEnd = savedSamples[nextBoundary?.index ?? savedSamples.length - 1];
  const hasSelectedBoundary = boundarySample !== undefined;
  const recessEnabled = hasSelectedBoundary && recessRequested;
  const selectedBoundaryKey = boundarySample ? profileTransitionSampleKey(boundarySample) : undefined;
  const savedRecess = savedSeries?.recess;
  const recessValueChanged = savedSeries !== null && (
    recessPercent !== (savedRecess?.percent ?? 35) || recessEnabled !== (savedRecess?.enabled === true));
  const savingRecess = savedSeries !== null && hasSelectedBoundary && (
    recessValueChanged ||
    (!!savedRecess && selectedBoundaryKey !== savedRecess.target));
  const savingLayerProfileZoom = savedSeries !== null && JSON.stringify(layerProfileZoom) !== JSON.stringify(savedSeries.layerProfileZoom ?? {});
  const canSave = hasScope && !pending && !busy && (!profileCreation || guardBindable(liveSeries?.detection)) &&
    (hasLiveSamples || savingMaterials || (!profileCreation && (savingRecess || savingLayerProfileZoom)));
  const passOf = (sample: ProfileSample) => "pass" in sample ? sample.pass : sample.replayIndex;
  // In simulated PNG profiles one frame represents one pass. A different current
  // recipe must not rescale the recorded spacing between two target passes.
  const recessStep = simulatedProfile && replay ? null : recipeStep;
  const boundaryDepth = depthNM(boundarySample);
  const layerEndDepth = depthNM(layerEnd);
  const passSpan = boundarySample && layerEnd ? passOf(layerEnd) - passOf(boundarySample) : 0;
  const hasUsableDepthSpan = boundaryDepth !== null && layerEndDepth !== null && layerEndDepth > boundaryDepth;
  const recordedPasses = boundarySample && layerEnd ? recessEquivalentPasses(100,
    hasUsableDepthSpan ? boundaryDepth : null, hasUsableDepthSpan ? layerEndDepth : null,
    hasUsableDepthSpan ? recessStep : null, passSpan) : null;
  const trackedBoundaryPass = !profileCreation && millingMode && activeRow?.available && Number.isSafeInteger(activeRow.pass) && activeRow.pass! > 0
    ? activeRow.pass : boundaries[targetIndex ?? -1]?.pass;
  useEffect(() => {
    setCursorPass(!profileCreation && millingMode && progress && progress.boundary === trackedBoundaryPass ? progress.pass : null);
  }, [profileCreation, millingMode, progress?.boundary, progress?.pass, trackedBoundaryPass]);
  // Start reads this report for the gray layer profile gate (see profileExposureGateDecision).
  const gateStatus: ProfileGateStatus = !hasScope ? "unavailable" : loadingInitialPlot ? "loading"
    : savedAvailable === true ? "available" : savedAvailable === false ? "unavailable" : message?.error ? "error" : "loading";
  const processing = useAppSelector(s => s.processing);
  const field = useAppSelector(s => s.scan.roi);
  const simulation = useAppSelector(s => s.status.defaults?.is_production === false);
  const entry = useMemo(() => {
    if (!profile?.roi || !recessEnabled) return null;
    try {
      const entries = prepareExposureSequence({...processing, instances: {
        [patternKey]: {...profile, enabled: true}
      }}, field, simulation, adcHalfPeriod);
      return entries.length === 1 ? entries[0] : null;
    } catch { return null; } // Incomplete recipe or lens calibration.
  }, [processing, profile, patternKey, field, simulation, adcHalfPeriod, recessEnabled]);
  const exposure = entry?.node.exposure;
  const dwell = entry?.request.lattice?.dwell;
  const hardware = useAppSelector(s => scansUseHardware(s.status.defaults?.is_production, s.status.sessionSimulation));
  // Hardware previews need calibrated live depths. Never infer a physical layer from PNG frame counts.
  const startNM = boundaryDepth;
  const endNM = layerEndDepth;
  const materialRate = exposure?.removalRate;
  const fullPasses = !hardware ? recordedPasses :
    !replay && startNM !== null && endNM !== null && endNM > startNM && exposure && materialRate && materialRate > 0
      ? (endNM - startNM) / (1000 * materialRate * exposure.plan.dosePerPass) : null;
  const schedule = fullPasses !== null && exposure && dwell !== undefined
    ? recessPreview(recessPercent, fullPasses, dwell, exposure.plan.dosePerPass) : null;
  const equivalent = schedule?.equivalent ?? (fullPasses === null ? null : fullPasses * recessPercent / 100);
  const recessPasses = !recessEnabled || recessPercent === 0 ? 0 : schedule?.passes ??
    (equivalent === null ? null : Math.ceil(equivalent));
  const recordedDose = boundarySample && layerEnd && "pass" in boundarySample && "pass" in layerEnd &&
      boundarySample.cumulativeDose != null && layerEnd.cumulativeDose != null
    ? Math.max(0, layerEnd.cumulativeDose - boundarySample.cumulativeDose) * recessPercent / 100 : null;
  const recessDose = schedule?.dose ?? (recessPasses === 0 ? 0 : exposure && equivalent !== null
    ? equivalent * exposure.plan.dosePerPass : recordedDose);
  const recessEquivalent = recessEnabled && recessPercent > 0 ? equivalent ?? undefined : undefined;
  const adjustment = exposure && schedule && dwell !== undefined && schedule.finalDwell !== null
    ? `${exposure.beamCurrentPA} pA · ${exposure.dwellUS / 1000} → ${Number((exposure.dwellUS * (schedule.finalDwell + 1) / (dwell + 1) / 1000).toPrecision(6))} ms` : "";
  const transitionStopPass = !profileCreation && millingMode && savedAvailable === true && activeRow?.available && Number.isSafeInteger(activeRow.pass) && activeRow.pass! > 0
    ? activeRow.pass : undefined;
  const targetPass = transitionStopPass ?? selectedBoundary?.pass;
  const recessAddition = !recessEnabled || recessPercent === 0 ? 0 : recessPasses;
  const stopPass = targetPass !== undefined && recessAddition !== null
    ? targetPass + recessAddition : undefined;
  const grayFiltered = useMemo(() => savedSamples.some(sample => sample.grayFilter !== undefined), [savedSamples]);
  const transitionSignature = transitionRows.map(profileTransitionSampleKey).join(" ");
  useEffect(() => {
    dispatch(profileGatePublished({key: scopeKey, gate: {status: gateStatus, detection:savedSeries?.detection, grayFiltered, stopPass, millingTargetPass: transitionStopPass,
      recessEnabled,
      recessEquivalent,
      boundaryPass: targetPass,
      transitions: transitionSignature ? transitionSignature.split(" ") as ProfileTransitionSampleKey[] : []}}));
  }, [dispatch, scopeKey, gateStatus, savedSeries?.detection, grayFiltered, transitionSignature, stopPass, recessEnabled, recessEquivalent, targetPass, transitionStopPass]);
  useEffect(() => () => { dispatch(profileGatePublished({key: scopeKey, gate: null})); }, [dispatch, scopeKey]);
  // Highlight the Source row when the run reaches its transition.
  const reachedSignature = cursorIndex !== null || highlight?.tracking ? transitionRows.flatMap(row => {
    const key = profileTransitionSampleKey(row);
    const index = sampleIndex.get(key) ?? -1;
    if (cursorIndex !== null) return index >= 0 && index <= cursorIndex ? [key] : [];
    if (!trackedTransitions.has(key)) return [];
    const reached = savedSeries ? profilePointReached(liveSamples, allSamples[index], index) : index >= 0;
    return reached ? [key] : [];
  }).join(" ") : "";
  const highlighted = useMemo(() => new Set(reachedSignature ? reachedSignature.split(" ") : []), [reachedSignature]);
  // Preview selection is independent of the milling target and run progress.
  const previewTransition = showPreviewCursor && transitionRows.length
    ? profileTransitionSampleKey(transitionRows.filter(row =>
        (sampleIndex.get(profileTransitionSampleKey(row)) ?? Infinity) <= previewIndex).at(-1) ?? transitionRows[0])
    : undefined;
  const currentTransition = (showPreviewCursor && activeRow ? activeRow.key : undefined) ?? previewTransition ?? reachedSignature.split(" ").at(-1);
  useEffect(() => {
    const wrap = tableWrap.current;
    const row = wrap?.querySelector<HTMLElement>('[aria-current="step"]');
    if (!wrap || !row) return;
    const top = wrap.getBoundingClientRect().top;
    const rect = row.getBoundingClientRect();
    const header = wrap.querySelector("thead")?.offsetHeight ?? 0;
    if (rect.top < top + header || rect.bottom > top + wrap.clientHeight)
      wrap.scrollTop += rect.top - top - (wrap.clientHeight + header - rect.height) / 2;
  }, [currentTransition, activeRow?.phase]);
  const number = (value: number | null) => value === null ? "—" :
    fmt(Math.abs(value) < 0.05 ? 0 : value, {maximumFractionDigits: 1});
  const formatDepth = (value: number | null) => value === null ? "—" : fmt(value, {maximumFractionDigits: 3});
  const depthInterval = (first: number, second: number) => ({
    start: formatDepth(Math.min(first, second)), end: formatDepth(Math.max(first, second)),
  });
  const metalRatioNumber = (metal: ProfileMetalContrast) => fmt(metal.ratio, {maximumFractionDigits: 2});
  const metalRatioNote = (metal: ProfileMetalContrast) => t("processing.customPatterns.profileMetalRatio", {
    ratio: metalRatioNumber(metal),
  });
  const latestMetal = plottedRows.filter(row => row.metal?.onset).at(-1);
  const markerLabel = (transition: ProfileTransitionKind) => {
    switch (transition) {
      case "regional": return t("processing.customPatterns.profileRegionalBoundary");
      case "persistent": return t("processing.customPatterns.profilePersistentJump");
      default: return t("processing.customPatterns.profileTransition");
    }
  };
  const latestMetalSpan = latestMetal?.metalBefore
    ? `${latestMetal.metalBefore.name} → ${sampleName(latestMetal)}` : null;
  const hasMetal = plottedRows.some(row => row.metal?.metalLike)
    || (savedSeries !== null && liveMetalEvidence.slice(livePlotStart, livePlotEnd).some(item => item?.metalLike));
  const savedPlotStart = savedWindowEnd - savedPlotSamples.length;
  const [mode, setMode] = useState("corrected");
  const [scale, setScale] = useState("auto");
  const [fine, setFine] = useState(true);
  const normalized = mode === "z";
  const corrected = mode === "corrected";
  const colors = ["#bac6d6", "#46b1ff", "#ffd43f", "#ff5d63"];
  const changeLabel = t("processing.customPatterns.profileRawJump");
  const [low, high] = useMemo(() => {
    let min = Infinity, max = -Infinity;
    for (const rows of [savedSamples, liveSamples]) {
      for (const {grayLevel} of rows) {
        if (grayLevel == null || !Number.isFinite(grayLevel)) continue;
        min = Math.min(min, grayLevel);
        max = Math.max(max, grayLevel);
      }
    }
    if (scale === "full" || min > max) return [0, 255];
    if (scale === "percent") return [min, max];
    const pad = (max - min) * 0.1 || 1;
    return [Math.max(0, min - pad), Math.min(255, max + pad)];
  }, [savedSamples, liveSamples, scale]);

  // Only preceding differences contribute to the baseline, including across page boundaries.
  function changes(rows: readonly ProfileSample[], offset: number, count: number) {
    function difference(i: number) {
      const a = rows[i - 1]?.grayLevel, b = rows[i]?.grayLevel;
      return a == null || b == null || !Number.isFinite(b - a) ? null : b - a;
    }
    function median(values: number[]) {
      values.sort((a, b) => a - b);
      const mid = Math.floor(values.length / 2);
      return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
    }
    return Array.from({length: count}, (_, index) => {
      const i = offset + index;
      if (corrected) return rows[i].contrastJump;
      const raw = difference(i);
      if (!normalized || raw === null) return raw;
      const history: number[] = [];
      for (let j = i - 1; j >= Math.max(1, i - 9); j--) {
        const previous = difference(j);
        if (previous === null) break;
        history.push(previous);
      }
      if (history.length < 3) return null;
      const center = median(history);
      const mad = median(history.map(value => Math.abs(value - center)));
      return (raw - center) / Math.max(1, 1.4826 * mad);
    });
  }


  const saved = changes(savedSamples, savedPlotStart, savedPlotSamples.length);
  const live = changes(liveSamples, livePlotStart, livePlotSamples.length);

  function renderPlot(plotWidth: number) {
    const canSlide = !busy && !profileCreation && canPreview && frameCount > 1;
    const canPan = !busy && allSamples.length > PLOT_WINDOW;
    const plotStart = Math.min(42, plotWidth / 4);
    // Leave room for the 18px cursor hit area and the final bar.
    const plotEnd = plotWidth - 9;
    const fitLabel = (cx: number, halfWidth: number) => Math.min(cx, plotWidth - halfWidth - 2);
    const range = normalized ? 8 : Math.max(1, ...[...saved, ...live].map(v => Math.abs(v ?? 0)),
      ...samples.map(s => corrected ? s.referenceThreshold ?? 0 : 0));
    const levelY = (v: number) => high === low ? 58 : 104 - 92 * (v - low) / (high - low);
    const plotX = (index: number, count: number) => count <= 1 ? (plotStart + plotEnd) / 2 :
      plotStart + (plotEnd - plotStart) * index / (count - 1);
    const x = (index: number) => plotX(index, samples.length);
    // Stretch the current run's visible window over the same width as the saved reference.
    const liveX = (index: number) => plotX(index, livePlotSamples.length);
    const y = (v: number) => {
      const a = Math.min(Math.abs(v), range);
      const fraction = normalized && fine ? (a <= 0.5 ? a : 0.5 + (a - 0.5) / 15) : a / range;
      return 166 - Math.sign(v) * 46 * fraction;
    };
    const positiveBarRange = Math.max(1, ...[...saved, ...live].map(value =>
      value != null && value > 0 ? Math.abs(y(value) - 166) : 0));
    const negativeBarRange = Math.max(1, ...[...saved, ...live].map(value =>
      value != null && value < 0 ? Math.abs(y(value) - 166) : 0));
    const plotAxisTop = 12;
    const plotAxisBottom = 212;
    const ratioFor = (sample: ProfileSample) => profileMetalContrast(sample, metalRatio)?.ratio;
    const showRatios = normalized && [...savedPlotSamples, ...livePlotSamples].some(row => ratioFor(row) != null);
    const ratioHeight = showRatios ? (savedSeries && hasLiveSamples ? 43 : 28) : 0;
    function ratioRow(rows: readonly ProfileSample[], top: number, color: string) {
      const stride = Math.max(1, Math.ceil(30 * (rows.length - 1) / (plotEnd - plotStart)));
      return <g className="profile-gray__ratios" fill={color} fontSize={10} textAnchor="middle">
        {rows.map((row, i) => {
          const ratio = ratioFor(row);
          if (ratio == null || i % stride) return null;
          return <text key={i} x={fitLabel(plotX(i, rows.length), 14)} y={top}>{ratio.toFixed(2)}</text>;
        })}
      </g>;
    }
    const signed = (v: number) => (v > 0 ? "+" : "") + (normalized ? v.toFixed(2) + "σ" : number(v));
    function bars(data: (number | null)[], isSaved: boolean) {
      const both = savedSeries && hasLiveSamples;
      const step = (plotEnd - plotStart) / Math.max(1, saved.length - 1, live.length - 1);
      const width = Math.min(16, step * 0.76) / (both ? 2 : 1);
      const shift = both ? (isSaved ? -1 : 1) * width / 2 : 0;
      const rows = isSaved ? savedPlotSamples : livePlotSamples;
      const pointX = (index: number) => plotX(index, data.length) + shift;
      const profile = normalized ? data.map((value, i) => {
        if (value == null) return "";
        return `${data[i - 1] == null ? "M" : "L"}${pointX(i)} ${y(value)}`;
      }).join(" ").trim() : "";
      return <g className="profile-gray__change">
        {data.map((value, index) => {
          if (value == null) return null;
          const magnitude = Math.abs(value);
          const color = normalized ? colors[magnitude > 5 ? 3 : magnitude >= 3 ? 2 : magnitude >= 2 ? 1 : 0]
            : isSaved ? "#ff6969" : "#49baff";
          const cx = pointX(index);
          const cy = y(value);
          const signedOffset = Math.abs(cy - 166);
          const scaledBarY = value > 0
            ? 166 - signedOffset * (166 - plotAxisTop) / positiveBarRange
            : value < 0 ? 166 + signedOffset * (plotAxisBottom - 166) / negativeBarRange : 166;
          const halvePinkBar = !normalized && isSaved;
          const barY = normalized ? cy : halvePinkBar
            ? 166 + (scaledBarY - 166) * 0.5 : scaledBarY;
          const markerY = normalized
            ? cy + (value > 0 ? (cy < 133 ? 11 : -4) : (cy > 199 ? -4 : 11))
            : barY + (value > 0 ? (barY < 133 ? 11 : -4) : (barY > 199 ? -4 : 11));
          return <g key={index}>
            <rect x={cx - width / 2} y={Math.min(barY, 166)} width={width}
              height={Math.max(1, Math.abs(barY - 166))} fill={color} fillOpacity={both && isSaved ? 0.75 : 1}>
              <title>{`${sampleName(rows[index])} · ${signed(value)}`}</title>
            </rect>
            {step >= (both ? 76 : 32) && magnitude >= (normalized ? 0 : range * 0.25) &&
              <text className="profile-gray__marker-values profile-gray__delta" style={{color}} textAnchor="middle" x={fitLabel(cx, 26)}
                y={markerY}>
                {normalized ? (value > 0 ? "+" : "") + value.toFixed(2) : signed(value)}</text>}
          </g>;
        })}
        {profile && <path className="profile-gray__z-profile" d={profile} fill="none"
          stroke={both && isSaved ? "#ff8282" : "var(--c-text)"}
          strokeWidth={2} strokeDasharray="6 3 0.5 3" strokeLinecap="round"
          strokeLinejoin="round" vectorEffect="non-scaling-stroke" pointerEvents="none" />}
      </g>;
    }
    const spacing = (plotEnd - plotStart) / Math.max(1, samples.length - 1);
    const angled = spacing < 84;
    const frameLabelX = (index: number) => fitLabel(x(index), 40);
    const frameLabelY = angled ? 251 : 230;
    const extraHeight = angled ? 60 : 0;
    const layerTicks = new Set<number>();
    for (const row of transitionRows) {
      const index = (sampleIndex.get(profileTransitionSampleKey(row)) ?? -1) - start;
      if (samples[index]) layerTicks.add(index);
    }
    // Give transition labels priority when a dense window cannot fit every label.
    const labels = new Set<number>();
    const frameTicks = samples.map((_, index) => index);
    for (const index of [...layerTicks, ...frameTicks]) {
      if (![...labels].some(other => Math.abs(frameLabelX(index) - frameLabelX(other)) < 24)) labels.add(index);
    }
    const trace = (read: (sample: ProfileSample) => number | null, position = y) => {
      let continuous = false;
      return samples.map((sample, index) => {
        const value = read(sample);
        const command = continuous ? "L" : "M";
        continuous = value !== null;
        return value === null ? "" : `${command}${x(index)} ${position(value)}`;
      }).join(" ");
    };
    const savedTrace = (read: (sample: ProfileSample) => number | null, position = y) => {
      let continuous = false;
      return savedPlotSamples.map((sample, index) => {
        const value = read(sample);
        const command = continuous ? "L" : "M";
        continuous = value !== null;
        return value === null ? "" : `${command}${plotX(index, savedPlotSamples.length)} ${position(value)}`;
      }).join(" ");
    };
    const liveTrace = (read: (sample: ProfileSample) => number | null, position = y) => {
      let continuous = false;
      return livePlotSamples.map((sample, index) => {
        const value = read(sample);
        const command = continuous ? "L" : "M";
        continuous = value !== null;
        return value === null ? "" : `${command}${liveX(index)} ${position(value)}`;
      }).join(" ");
    };
    const markerClass = (transition: ProfileTransitionKind) => transition === "regional"
      ? "profile-gray__marker profile-gray__marker--regional" : "profile-gray__marker";
    const evidenceLabel = ({confirmed, score}: ProfileTransitionEvidence) => t(confirmed
      ? "processing.customPatterns.profileConfirmedScore" : "processing.customPatterns.profileProvisionalScore",
      {score: number(score)});
    let lastMarkerLabelX = -Infinity;
    const transitionMarkers = plottedRows.map((row, index) => {
      const {transition, contrastJump} = row;
      if (!transition || contrastJump === null) return null;
      const pointX = x(index);
      const pointY = levelY(row.grayLevel ?? low);
      const showLabel = pointX - lastMarkerLabelX >= 56;
      if (showLabel) lastMarkerLabelX = pointX;
      return <g key={label(row)} className={`${markerClass(transition.kind)}${savedSeries ? " profile-gray__saved-marker" : ""}`}
        data-confirmed={transition.confirmed}>
        <title>{`${label(row)} · ${markerLabel(transition.kind)} · ${evidenceLabel(transition)}\n${t(
          "processing.customPatterns.profileMarkerMeasurements",
          {grayBefore: number(row.previousGrayLevel), grayAfter: number(row.grayLevel),
            jumpBefore: number(row.previousContrastJump), jumpAfter: number(row.contrastJump),
            depthBefore: formatDepth(row.previousDepthNM), depthAfter: formatDepth(row.depth)},
        )}`}</title>
        <path d={`M${pointX} ${plotAxisTop}V${plotAxisBottom}`} />
        <circle cx={pointX} cy={pointY} r={3} />
        {showLabel && <text className="profile-gray__marker-values" x={fitLabel(pointX, 32)} y={pointY < 27 ? pointY + 14 : pointY - 8}
          textAnchor="middle">{number(row.previousGrayLevel)} → {number(row.grayLevel)}</text>}
      </g>;
    });
    const liveMetalRows = savedSeries ? livePlotSamples.map((sample, index) => ({
      ...sample, metal: liveMetalEvidence[livePlotStart + index] ?? null,
    })) : [];
    type MetalRow = ProfileSample & {metal: ProfileMetalEvidence | null};
    const metalWindow = (rows: MetalRow[], pointX: (index: number) => number, firstIndex: number) =>
      rows.map((row, index) => {
        if (!row.metal?.onset || row.metal.previousMeasuredIndex === null) return null;
        const left = row.metal.previousMeasuredIndex < firstIndex ? plotStart : pointX(row.metal.previousMeasuredIndex - firstIndex);
        const right = pointX(index);
        if (right <= left) return null;
        return <g key={label(row)} className="profile-gray__metal-window">
          <rect x={left} y={plotAxisTop} width={right - left} height={plotAxisBottom - plotAxisTop} />
          <line x1={left} x2={right} y1={plotAxisTop} y2={plotAxisTop} />
        </g>;
      });
    const metalRail = (rows: MetalRow[], pointX: (index: number) => number, railY: number,
      annotation?: {sample: ProfileSample; text: string}) => {
      return rows.map((sample, index) => {
        const {metal, structure} = sample;
        if (!metal?.metalLike || !structure) return null;
        const cx = pointX(index);
        const textToRight = cx <= plotWidth / 2;
        return <g key={label(sample)} className="profile-gray__metal" data-confirmed={metal.confirmed}>
          <title>{`${sampleName(sample)} · ${t(metal.onset
            ? "processing.customPatterns.profileMetalLayer" : "processing.customPatterns.profileMetalLike")}\n${t(
            "processing.customPatterns.profileMetalMeasurements",
            {floor: number(structure.floor), peak: number(structure.peak), ratio: number(metal.ratio)})}${metal.stripeAxis ? " · " + t("processing.customPatterns.profileStripeAxis", {axis: metal.stripeAxis}) : ""}`}</title>
          {rows[index + 1]?.metal?.metalLike && !rows[index + 1]?.metal?.onset && <line className="profile-gray__metal-span"
            x1={cx} x2={pointX(index + 1)} y1={railY} y2={railY} />}
          {metal.onset ? <>
            <line className="profile-gray__metal-guide" x1={cx} x2={cx} y1={railY} y2={plotAxisBottom} />
            <path className="profile-gray__metal-diamond"
              d={`M${cx} ${railY - 5}l5 5l-5 5l-5 -5Z`} />
            {sample === annotation?.sample && <text className="profile-gray__metal-label"
              x={cx + (textToRight ? 8 : -8)} y={railY - 7} textAnchor={textToRight ? "start" : "end"}>{annotation.text}</text>}
          </> : <circle className="profile-gray__metal-point" cx={cx} cy={railY} r={2.5} />}
        </g>;
      });
    };
    // One band per layer run, with a square pattern for DummyM.
    const bandId = chartId.replace(/[^\w-]/g, "");
    const layerBands = () => {
      const count = samples.length;
      if (!count) return null;
      const half = (plotEnd - plotStart) / Math.max(1, count - 1) / 2;
      const known = new Set<string>(Object.values(LayerType));
      const values = samples.map(sample => {
        const value = materialChoice(sample).value;
        return known.has(value) ? value as LayerType : "";
      });
      return layerRuns(values).map(run => {
        if (!run.layer) return null;
        const left = Math.max(0, x(run.first) - half), right = Math.min(plotWidth, x(run.last) + half);
        const first = samples[run.first], last = samples[run.last];
        const metalNumber = run.layer === LayerType.Metal ? metalNumberForSample(first) : undefined;
        const parent = integrity.parents[start + run.first];
        const name = parent !== undefined ? `${layerLabel(run.layer, undefined, true)} → M${parent}?` :
          layerLabel(run.layer, metalNumber, true);
        const frames = run.first === run.last ? sampleId(first) : `${sampleId(first)}–${sampleId(last)}`;
        return <g key={`${run.layer}-${run.first}`} className={`profile-gray__layer-band profile-gray__layer-band--${run.layer.toLowerCase()}`}>
          <title>{`${name} · ${frames}`}</title>
          <rect className="profile-gray__layer-fill" x={left} y={plotAxisTop} width={right - left} height={plotAxisBottom - plotAxisTop}
            fill={run.layer === LayerType.DummyM ? `url(#${bandId}-dummy)` : undefined} />
        </g>;
      });
    };
    const frameDepth = depthNM(previewSample);
    const chipDepth = frameDepth === null ? "Dep:—" : `Dep:${formatDepth(frameDepth)}nm`;
    const chipWidth = Math.max(26, 12 + String(frame).length * 7, 10 + chipDepth.length * 5.5);
    const cursorX = plotCursorIndex === null ? 0 : x(plotCursorIndex - start);
    const chipOffset = fitLabel(cursorX, chipWidth / 2) - cursorX;
    const plotTop = hasMetal ? -20 : 0;
    const viewBoxTop = plotTop;
    const viewBoxBottom = Math.max(246 + ratioHeight + extraHeight,
      plotAxisBottom + ratioHeight + extraHeight + 34);
    const liveTransitionMarkers = livePlotSamples.flatMap((sample, index) => {
      const absoluteIndex = livePlotStart + index;
      const candidate = "pass" in sample ? liveCandidatesByPass.get(sample.pass) : undefined;
      const transition = "image" in sample
        ? profileTransitionEvidence(liveSamples, absoluteIndex) : candidate?.transition ?? null;
      if (!transition || sample.contrastJump === null) return [];
      const pointX = liveX(index);
      const pointY = levelY(sample.grayLevel ?? low);
      return [<g key={`live-${label(sample)}`} className={markerClass(transition.kind)}
        data-confirmed={transition.confirmed}>
        <title>{`${label(sample)} · ${markerLabel(transition.kind)} · ${evidenceLabel(transition)}`}</title>
        <path d={`M${pointX} ${plotAxisTop}V${plotAxisBottom}`} />
        <circle cx={pointX} cy={pointY} r={3.5} />
      </g>];
    });
    return (
      <svg viewBox={`0 ${viewBoxTop} ${plotWidth} ${viewBoxBottom - viewBoxTop}`}
        style={canPan ? {cursor: "grab", userSelect: "none"} : undefined}
        onPointerDown={event => {
          if (!canPan || event.pointerType !== "mouse" || event.button !== 0) return;
          const svg = event.currentTarget;
          const scale = svg.getScreenCTM()?.a;
          if (!scale) return;
          svg.setPointerCapture(event.pointerId);
          plotDrag.current = {id: event.pointerId, x: event.clientX, end,
            step: scale * (plotEnd - plotStart) / Math.max(1, samples.length - 1)};
          event.preventDefault();
        }}
        onPointerMove={event => {
          const drag = plotDrag.current;
          if (!canPan || !drag || drag.id !== event.pointerId || !(event.buttons & 1)) return;
          const delta = Math.round((event.clientX - drag.x) / drag.step);
          const next = Math.max(Math.min(PLOT_WINDOW, drag.end), drag.end - delta);
          setWindowEnd(next >= allSamples.length ? null : next);
        }}
        onLostPointerCapture={() => { plotDrag.current = null; }}
        role={canSlide ? "group" : "img"} aria-label={t("processing.customPatterns.profileGrayAxes")}>
        <defs>
          <pattern id={`${bandId}-dummy`} width="8" height="8" patternUnits="userSpaceOnUse">
            <rect className="profile-gray__dummy-square" x="1.5" y="1.5" width="5" height="5" />
            <path className="profile-gray__dummy-hatch" d="M1.5 6.5L6.5 1.5" />
          </pattern>
        </defs>
        {layerBands()}
        {metalWindow(plottedRows, x, start)}
        {metalWindow(liveMetalRows, liveX, livePlotStart)}
        <path className="profile-gray__grid"
          d={`M${plotStart} 12H${plotEnd}M${plotStart} 58H${plotEnd}M${plotStart} 104H${plotEnd}M${plotStart} 120H${plotEnd}M${plotStart} 166H${plotEnd}M${plotStart} 212H${plotEnd}M${plotStart} 12V212`} />
        <g className="profile-gray__ticks">
          <text x={plotStart - 4} y="123" textAnchor="end">{signed(range)}</text>
          <text x={plotStart - 4} y="169" textAnchor="end">0</text>
          <text x={plotStart - 4} y="215" textAnchor="end">{signed(-range)}</text>
          <g className="profile-gray__level-ticks">
            {[1, 0.5, 0].map(f => <text key={f} x={plotStart - 4} y={107 - 92 * f} textAnchor="end">
              {scale === "percent" ? `${100 * f}%` : number(low + f * (high - low))}
            </text>)}
          </g>
          <text x={(plotStart + plotEnd) / 2} y={241 + ratioHeight + extraHeight} textAnchor="middle">{t(replay
            ? "processing.customPatterns.profileFrameOrder" : "processing.customPatterns.profilePassOrder")}</text>
        </g>
        {showRatios && <>
          <text x={plotStart} y={224} fill="var(--c-text)" fontSize={10}>
            {t("processing.customPatterns.profilePeakFloor")} · {metalRatio.toFixed(2)}×
          </text>
          {savedSeries && ratioRow(savedPlotSamples, 237, "#ff8282")}
          {hasLiveSamples && ratioRow(livePlotSamples, savedSeries ? 252 : 237, "var(--c-success)")}
        </>}
        <g transform={`translate(0 ${ratioHeight})`} className="profile-gray__ticks profile-gray__frame-ticks">
          {frameTicks.map(index => {
            const sample = samples[index];
            const position = x(index);
            const transition = layerTicks.has(index);
            const material = materialChoice(sample).value;
            const metalNumber = !hasMeasurements || material === LayerType.Metal ? metalNumberForSample(sample) : undefined;
            const prefix = `${sampleId(sample)} (${layerLabel(material)}`;
            const sequence = metalNumber === undefined ? "" : `M ${metalNumber}`;
            const tick = sequence ? `${prefix} · ${sequence})` : `${prefix})`;
            return <g key={profileTransitionSampleKey(sample)} className={transition ? "profile-gray__layer-tick" : undefined}
              aria-label={tick}>
              <line x1={position} x2={position} y1={plotAxisBottom} y2={plotAxisBottom + (transition ? 7 : 4)} />
              {labels.has(index) && <text x={frameLabelX(index)} y={frameLabelY}
                transform={angled ? `rotate(-30 ${frameLabelX(index)} ${frameLabelY})` : undefined}
                textAnchor="middle">{sequence
                  ? <>{prefix} · <tspan className="profile-gray__metal-sequence">{sequence}</tspan>)</>
                  : tick}</text>}
            </g>;
          })}
        </g>
        <text x={plotStart} y={116} fill="var(--c-text)" fontSize={11} fontWeight={600}>
          {normalized ? t("processing.customPatterns.profileZScore") : corrected
            ? t("processing.customPatterns.profileCorrected") : changeLabel}
        </text>
        {savedSeries && bars(saved, true)}
        {hasLiveSamples && bars(live, false)}
        {normalized && fine && [-0.5, 0.5].map(v => <g key={v} className="profile-gray__ticks">
          <text x={plotStart - 4} y={y(v) + 3} textAnchor="end">{v}σ</text>
          <path className="profile-gray__grid" d={`M${plotStart} ${y(v)}H${plotEnd}`} />
        </g>)}
        {normalized && [-3, 3].map(v => <path key={v} className="profile-gray__limit"
          d={`M${plotStart} ${y(v)}H${plotEnd}`} />)}
        {corrected && [1, -1].map(sign => <path key={sign} className="profile-gray__limit"
          d={trace(sample => sample.referenceThreshold === null ? null : sign * sample.referenceThreshold)} />)}
        {savedSeries && <>
          <g className="profile-gray__watermark-layer" style={{zIndex: 0}}>
            <path className="profile-gray__saved-level-line" d={savedTrace(sample => sample.grayLevel, levelY)} />
            {transitionMarkers}
          </g>
        </>}
        {!savedSeries && transitionMarkers}
        {hasLiveSamples && <g className="profile-gray__live-layer" style={{zIndex: 2}}>
          <path className="profile-gray__level-line" d={savedSeries
            ? liveTrace(sample => sample.grayLevel, levelY)
            : trace(sample => sample.grayLevel, levelY)} />
          {savedSeries && liveTransitionMarkers}
        </g>}
        <g className={savedSeries && hasLiveSamples ? "profile-gray__metal-rail--saved" : undefined}>
          {metalRail(plottedRows, x, savedSeries && hasLiveSamples ? 9 : 3,
            latestMetal && latestMetalSpan ? {sample: latestMetal, text: latestMetalSpan} : undefined)}
        </g>
        {metalRail(liveMetalRows, liveX, -5)}
        {plotCursorIndex !== null && plotCursorIndex >= start && plotCursorIndex < end && (
          <g className="profile-gray__cursor" data-pass={showPreviewCursor ? undefined : cursorPass}
            data-frame={frame}
            {...canSlide && {
              role: "slider", tabIndex: 0, "aria-label": t("processing.customPatterns.profilePreviewFrame") + " · " + t("processing.customPatterns.profileSavedPlot"),
              "aria-valuemin": 1, "aria-valuemax": frameCount, "aria-valuenow": frame,
            }}
            onPointerDown={event => {
              if (!canSlide || event.button !== 0) return;
              event.stopPropagation();
              event.preventDefault();
              event.currentTarget.focus({preventScroll: true});
              event.currentTarget.setPointerCapture(event.pointerId);
              stopFrameDrag();
              frameDrag.current = {id: event.pointerId, end, clientX: event.clientX, direction: 0};
            }}
            onPointerMove={event => {
              const drag = frameDrag.current;
              if (!canSlide || !drag || drag.id !== event.pointerId) return;
              event.stopPropagation();
              const matrix = event.currentTarget.ownerSVGElement?.getScreenCTM();
              if (!matrix?.a) return;
              const fraction = ((event.clientX - matrix.e) / matrix.a - plotStart) / (plotEnd - plotStart);
              const direction = fraction <= 0.04 ? -1 : fraction >= 0.96 ? 1 : 0;
              // Pan one frame per two frame spacings dragged. Keep sub-frame motion
              // between events and discard overshoot when history hits either limit.
              if (savedSamples.length > PLOT_WINDOW) {
                const step = 2 * matrix.a * (plotEnd - plotStart) / (PLOT_WINDOW - 1);
                const delta = Math.round((event.clientX - drag.clientX) / step);
                const next = Math.min(savedSamples.length, Math.max(Math.min(PLOT_WINDOW, drag.end), drag.end + delta));
                drag.clientX = next === drag.end + delta ? drag.clientX + delta * step : event.clientX;
                if (next !== drag.end) {
                  drag.end = next;
                  setWindowEnd(next === savedSamples.length ? null : next);
                }
              }
              const left = Math.max(0, drag.end - PLOT_WINDOW);
              const position = savedSamples.length > PLOT_WINDOW && direction ? (direction < 0 ? 0 : 1) : fraction;
              const offset = Math.round(Math.max(0, Math.min(1, position)) * (drag.end - left - 1));
              browseFrame(frameForIndex(left + offset));
              if (drag.direction === direction) return;
              clearInterval(drag.timer);
              drag.direction = direction;
              if (!direction || savedSamples.length <= PLOT_WINDOW) return;
              // Keep scrolling while the pointer is stationary at either edge.
              drag.timer = setInterval(() => {
                if (direction < 0 ? drag.end <= PLOT_WINDOW : drag.end >= savedSamples.length) {
                  clearInterval(drag.timer);
                  return;
                }
                drag.end += direction;
                setWindowEnd(drag.end === savedSamples.length ? null : drag.end);
                browseFrame(frameForIndex(direction < 0 ? drag.end - PLOT_WINDOW : drag.end - 1));
              }, 50);
            }}
            onPointerUp={stopFrameDrag}
            onPointerCancel={stopFrameDrag}
            onLostPointerCapture={stopFrameDrag}
            onKeyDown={event => {
              if (!canSlide) return;
              const next = event.key === "ArrowLeft" ? frame - 1 : event.key === "ArrowRight" ? frame + 1 :
                event.key === "Home" ? 1 : event.key === "End" ? frameCount : null;
              if (next === null) return;
              event.preventDefault();
              event.stopPropagation();
              browseFrame(next);
            }}
            style={{transform: `translateX(${cursorX}px)`}}>
            {canSlide && <rect x={-9} y={3} width={18} height={plotAxisBottom - 3} fill="transparent" />}
            <line y1={plotAxisTop} y2={166} vectorEffect="non-scaling-stroke" />
            <line y1={166} y2={plotAxisBottom} vectorEffect="non-scaling-stroke" />
            <g className="profile-gray__frame-chip" transform={`translate(${chipOffset} 112)`}>
              <title>{`${t("processing.customPatterns.profileFrame", {frame})} · ${chipDepth}`}</title>
              <rect x={-chipWidth / 2} y={-14} width={chipWidth} height={28} rx={5}
                fill="none" stroke="lawngreen" vectorEffect="non-scaling-stroke" />
              <text x={0} y={-6} textAnchor="middle" dominantBaseline="central"
                fill="lawngreen" stroke="#102017" strokeWidth={2} paintOrder="stroke"
                fontSize={11} fontWeight={700}>{frame}</text>
              <text className="profile-gray__chip-depth" x={0} y={7} textAnchor="middle" dominantBaseline="central"
                fill="#dfff8f" stroke="#102017" strokeWidth={1.25} paintOrder="stroke"
                fontSize={8} fontWeight={700}>{chipDepth}</text>
            </g>
            <path d="M-4 7H4L0 13Z" />
            <circle cy={plotAxisBottom} r={3} />
          </g>
        )}
      </svg>
    );
  }
  async function saveProfile(confirmedOverride = false) {
    if (!canSave) return;
    if (!profileCreation && !(savingRecess || savingMaterials || savingLayerProfileZoom)) return;
    if (profileCreation && !confirmedOverride && liveSeries?.detection?.quality === "PARTIAL" && !window.confirm(t("processing.guard.confirm"))) return;
    if (profileCreation && savedSeries && !confirmedOverride) {
      setConfirmProfileOverride(true);
      return;
    }
    const saveStartedAt = performance.now();
    setSaving(true);
    dispatch(setProfileSaving(true));
    setProfileSaveStatus(null);
    setMessage(null);
    try {
      const editingSavedPlot = (profileCreation ? !hasLiveSamples && savingMaterials
        : savingRecess || savingMaterials || savingLayerProfileZoom) && savedSeries;
      const recess = !profileCreation && savingRecess && boundarySample ? {target: profileTransitionSampleKey(boundarySample),
        percent: recessPercent, passes: null, enabled: recessEnabled} : savedSeries?.recess;
      const document: ProfileDocument = editingSavedPlot
        ? {detection:savedSeries?.detection, samples: savedSamples.map(sample => sampleWithMaterialChoice(sample, savedMaterials)), patternKey: editingSavedPlot.patternKey,
          replayDepth: editingSavedPlot.replayDepth, controller: editingSavedPlot.controller, recess,
          layerProfileZoom: profileCreation ? editingSavedPlot.layerProfileZoom : layerProfileZoom}
        : {detection:liveSeries?.detection, samples: liveSamples.map(sample => sampleWithMaterialChoice(sample, liveMaterials)), patternKey, layerProfileZoom};
      if (!editingSavedPlot && liveReplay) {
        const liveStep = liveDepthStep ?? recipeDepthStep;
        document.replayDepth = {
          first: String(defaultFirstDepth),
          step: liveStep.trim() && Number.isFinite(Number(liveStep)) ? String(Number(liveStep)) : "",
        };
      }
      if (!confirmProfileSave(document, (missing, total) =>
        t("processing.customPatterns.profileMissingConfirm", {missing, total}))) return;
      const response = await fetch(endpoint, {
        method: "PUT", cache: "no-store",
        headers: {"Content-Type": "application/json", ...scanAuthHeaders()},
        body: JSON.stringify(document),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error || response.statusText);
      }
      const persisted = await loadSavedProfile({endpoint, headers: scanAuthHeaders()}, new AbortController().signal, {force: true});
      if (document.recess && !samePersistedValue(document.recess, persisted?.recess)) {
        throw new Error("The saved profile did not return the requested recess settings. Check the backend version and retry.");
      }
      if (!persisted || !samePersistedValue(document.layerProfileZoom ?? {}, persisted.layerProfileZoom ?? {})) {
        throw new Error("The database accepted the save but did not return the saved Layer profile zoom. Please retry.");
      }
      setSavedAvailable(true);
      setSavedLiveSeries(liveSeries ?? null);
      window.dispatchEvent(new CustomEvent(PROFILE_SAVED_EVENT, {detail: endpoint}));
      setSavedSeries(persisted);
      setSavedDepthStep(persisted.replayDepth?.step ?? null);
      setWindowEnd(null);
      setMessage({text: t("processing.customPatterns.profileSaved")});
      setProfileSaveStatus("success");
    } catch (error) {
      setMessage({text: t("processing.customPatterns.profileDbError", {
        error: error instanceof Error ? error.message : String(error),
      }), error: true});
      setProfileSaveStatus("failed");
    } finally {
      await new Promise(resolve => window.setTimeout(resolve, Math.max(0, 500 - (performance.now() - saveStartedAt))));
      setSaving(false);
      dispatch(setProfileSaving(false));
    }
  }
  const saveProfileRequest = useRef<() => void>(() => undefined);
  saveProfileRequest.current = () => { void saveProfile(); };
  useEffect(() => {
    const requestSave = (event: Event) => {
      if ((event as CustomEvent<string>).detail === patternKey) saveProfileRequest.current();
    };
    window.addEventListener(PROFILE_SAVE_REQUEST_EVENT, requestSave);
    return () => window.removeEventListener(PROFILE_SAVE_REQUEST_EVENT, requestSave);
  }, [patternKey]);
  const yamlReference = <>
    <h3>{t("processing.customPatterns.profileRulesYaml")}</h3>
    <p>{t("processing.customPatterns.profileRulesYamlNote")}</p>
    <pre className="profile-rules-yaml" tabIndex={0}>{LAYER_RULE_YAML}</pre>
  </>;
  const profileTitle = <span className="card__title">{t("processing.customPatterns.profileGrayAnalysis")}</span>;
  const recessSaveAction = <button type="button" className={`btn btn--primary profile-gray__controller-save-btn${saving ? " profile-gray__controller-save-btn--saving" : profileSaveStatus ? ` profile-gray__controller-save-btn--${profileSaveStatus}` : ""}`}
    disabled={!canSave || !savingRecess} onClick={() => void saveProfile()}>
    {saving ? <><LoadingSpinner inline size={18} ariaLabel={t("settings.admin.customPatterns.saving")} />{t("settings.admin.customPatterns.saving")}</>
      : <><Icon name="database" />{t("processing.customPatterns.profileSave")}</>}
  </button>;
  const showController = !profileCreation && (loadingInitialPlot || savedSeries !== null || savedAvailable === true);
  const hasPlot = samples.length > 0 || savedPlotSamples.length > 0;
  const showLayerProfileCard = profileCreation || showController || hasPlot || endpointAvailable;
  const layerProfileDetails = <>
    {profileCreation && guardEnabled && !hasPlot && <GuardPanel key={scopeKey} scope={scopeKey} query={String(query)} busy={busy} series={liveSeries} />}
    {endpointAvailable && <fieldset disabled={busy} className="profile-gray__actions profile-gray__controller profile-gray__endpoint">
      <legend>{t("processing.customPatterns.profileEndpoint")}</legend>
      <label className="checkbox profile-gray__endpoint-enable"><input type="checkbox" checked={simulationEndpoint.enabled} onChange={e => dispatch(setSimulationEndpoint({enabled: e.target.checked}))} /> {t("processing.customPatterns.profileVirtualSpecimen")}</label>
      {simulationEndpoint.enabled && <>
      <div className="profile-gray__endpoint-fields">
        <label><span>{t("processing.customPatterns.profileFixtureFrame")}</span><NumberStepperInput className="profile-gray__endpoint-spinner" ariaLabel={t("processing.customPatterns.profileFixtureFrame")}
          value={simulationEndpoint.targetFrame} min={2} max={11} step={1}
          onValueChange={value => dispatch(setSimulationEndpoint({targetFrame: Number(value)}))} /></label>
        <label><span>{t("processing.customPatterns.profilePassesFrame")}</span><NumberStepperInput className="profile-gray__endpoint-spinner" ariaLabel={t("processing.customPatterns.profilePassesFrame")}
          value={simulationEndpoint.passesPerFrame} min={1} max={100} step={1}
          onValueChange={value => dispatch(setSimulationEndpoint({passesPerFrame: Number(value)}))} /></label>
        <label><span>{t("processing.customPatterns.profileExtraPasses")}</span><NumberStepperInput className="profile-gray__endpoint-spinner" ariaLabel={t("processing.customPatterns.profileExtraPasses")}
          value={simulationEndpoint.extraPasses} min={0} max={100} step={1}
          onValueChange={value => dispatch(setSimulationEndpoint({extraPasses: Number(value)}))} /></label>
      </div>
      <small>{t("processing.customPatterns.profileEndpointHelp")}</small>
      </>}
    </fieldset>}
    {message && <p className="profile-gray__empty" role={message.error ? "alert" : "status"}>{message.text}</p>}
    {!hasScope && <small className="profile-gray__depth-note">{t("processing.customPatterns.profileSelectScope")}</small>}
    {(samples.length > 0 || savedPlotSamples.length > 0) &&
    <figure className="profile-gray">
    <figcaption hidden={Boolean(savedSeries) && livePlotSamples.length === 0}>
      {savedSeries && <span className="profile-gray__saved-label">{t("processing.customPatterns.profileSavedPlot")}</span>}
      {savedSeries && livePlotSamples.length > 0 &&
        <span className="profile-gray__live-label">{t("processing.customPatterns.profileLivePlot")}</span>}
      {latestMetal && <a className="profile-gray__metal-link" href={`#${transitionId(latestMetal)}`}>
        <span aria-hidden="true">◆</span> {t("processing.customPatterns.profileMetalLayer")} · {latestMetalSpan ?? sampleName(latestMetal)}
      </a>}
      <span className="profile-gray__last-sample">{label(samples[samples.length - 1])}</span>
      {lastPlottedSample?.grayFilter && <span role="status">
        {lastPlottedSample.grayFilter.mode === "open" ? t("processing.profileCreation.grayOpen") :
          <>{t(lastPlottedSample.grayFilter.mode === "skip" ? "roi.grayScale.confirm.mode.skip" : "roi.grayScale.confirm.mode.spot")} {lastPlottedSample.grayFilter.threshold}–255</>}
      </span>}
      {lastPlottedSample && "pass" in lastPlottedSample && lastPlottedSample.cumulativeDose != null &&
        <span>{t("processing.profileCreation.nominalDose")}: {lastPlottedSample.cumulativeDose.toLocaleString(undefined, {maximumSignificantDigits: 4})} nC/µm²</span>}
    </figcaption>
    <DeferredProfilePlot render={renderPlot} />
    {profileCreation && guardEnabled && <GuardPanel key={scopeKey} scope={scopeKey} query={String(query)} busy={busy} series={liveSeries} />}
    <div className="profile-gray__plot-controls">
      <select className="select profile-gray__scale-select" aria-label={t("processing.customPatterns.profileGrayLevel")}
        title={scale === "auto" ? t("processing.customPatterns.profileAutoScale") : scale === "percent" ? "0–100%" : "0–255"}
        value={scale} onChange={e => setScale(e.target.value)}>
        <option value="auto">{t("processing.customPatterns.profileAutoScale")}</option>
        <option value="percent">0–100%</option>
        <option value="full">0–255</option>
      </select>
      <select className="select profile-gray__mode-select" aria-label={t("processing.customPatterns.profileContrastJump")}
        title={mode === "z" ? t("processing.customPatterns.profileZScore") : mode === "corrected"
          ? t("processing.customPatterns.profileCorrected") : changeLabel}
        value={mode} onChange={e => setMode(e.target.value)}>
        <option value="z">{t("processing.customPatterns.profileZScore")}</option>
        <option value="raw">{changeLabel}</option>
        <option value="corrected">{t("processing.customPatterns.profileCorrected")}</option>
      </select>
      {replay && <div className="profile-gray__plot-depth" onBlur={() => {if (enteredDepthStep?.trim() === "") setDepthStep(null);}}>
        <div className="profile-gray__depth-caption">
          <span>{t("processing.customPatterns.profileFrameDepthStep")}</span>
          <HelpPopover title={t("processing.customPatterns.profileFrameDepthHelp")}
            ariaLabel={t("processing.customPatterns.profileFrameDepthHelp")}>
            <p>{t("processing.customPatterns.profileFrameDepthEstimate")}</p>
            <p>{t("processing.customPatterns.profileFrameDepthExposure")}</p>
            <p>{t("processing.customPatterns.profileFrameDepthSimulation")}</p>
            <p>{t("processing.customPatterns.profileDepthStepHelp")}</p>
            <p>{t("processing.customPatterns.profileReplayDepthNote")}</p>
          </HelpPopover>
        </div>
        <NumberStepperInput step={0.001} fractionDigits={3} value={depthStep}
          ariaLabel={t("processing.customPatterns.profileFrameDepthStep")}
          onValueChange={setDepthStep} />
      </div>}
      {normalized && <label className="checkbox">
        <input type="checkbox" checked={fine} onChange={event => setFine(event.target.checked)} />
        {t("processing.customPatterns.profileFineScale")}
      </label>}
    </div>
    {normalized && <small className="profile-gray__depth-note">
      {saved.every(v => v === null) && live.every(v => v === null)
        ? t("processing.customPatterns.profileWarmup") : t("processing.customPatterns.profileSigmaHelp")}
    </small>}
    <div className="profile-gray__legend">
      {savedSeries && <span className="profile-gray__saved-legend">━ {t("processing.customPatterns.profileSavedPlot")}</span>}
      <span className="profile-gray__level-legend">━ {savedSeries && livePlotSamples.length
        ? t("processing.customPatterns.profileLivePlot") : t("processing.customPatterns.profileGrayLevel")}</span>
      {normalized && ["<2σ", "2–<3σ", "3–5σ", ">5σ"].map((label, i) =>
        <span key={label}><span style={{color: colors[i]}}>▮</span> {label}</span>)}
      {savedSeries && hasLiveSamples && <span>◧ {t("processing.customPatterns.profileSavedPlot")} / {t("processing.customPatterns.profileLivePlot")}</span>}
      {corrected && <span>┄ {t("processing.customPatterns.profileAdaptiveLimit")}</span>}
      <span className="profile-gray__marker">┆ {t("processing.customPatterns.profileTransition")}</span>
      <span className="profile-gray__marker profile-gray__marker--regional"
        title={t("processing.customPatterns.profileRegionalBoundaryHelp")}>
        <span aria-hidden="true">○</span> {t("processing.customPatterns.profileRegionalBoundary")}</span>
      {samples.length > 0 && <>
        <span className="profile-gray__layer-legend profile-gray__layer-legend--oxide"><span aria-hidden="true">▮</span> {layerLabel(LayerType.Oxide)}</span>
        <span className="profile-gray__layer-legend profile-gray__layer-legend--dummym" title={layerLabel(LayerType.DummyM, undefined, true)}>▦ {layerLabel(LayerType.DummyM)}</span>
        <span className="profile-gray__layer-legend profile-gray__layer-legend--via" title={layerLabel(LayerType.Via, undefined, true)}>▮ {layerLabel(LayerType.Via)}</span>
        <span className="profile-gray__layer-legend profile-gray__layer-legend--metal"><span aria-hidden="true">▮</span> {layerLabel(LayerType.Metal)}</span>
      </>}
      {hasMetal && <>
        <span className="profile-gray__metal" title={t("processing.customPatterns.profileMetalLikeHelp")}>
          <span aria-hidden="true">━</span> {t("processing.customPatterns.profileMetalLike")}</span>
        <span className="profile-gray__metal">
          <span aria-hidden="true">◆</span> {t("processing.customPatterns.profileMetalLayer")}</span>
      </>}
    </div>
    {!!allSamples.length && <details className="profile-gray__help profile-integrity">
      <summary>{t("processing.customPatterns.profileIntegrity")} · <strong role="status">{integrity.status}</strong></summary>
      <p>{t("processing.customPatterns.profileIntegrityHelp")}</p>
      <ul>{Object.entries(integrity.checks).map(([name, status]) =>
        <li key={name}>{name} · <strong data-result={status}>{status}</strong></li>)}</ul>
      <div className="profile-integrity__actions">
        <button type="button" className="btn" disabled={!!input}
          onClick={() => editReview(JSON.stringify(integrity.template, null, 2))}>
          <Icon name="fileText" />{t("processing.customPatterns.profileTemplate")}</button>
        <button type="button" className="btn" disabled={!!input}
          onClick={() => editReview(JSON.stringify(integrity.example, null, 2))}>
          <Icon name="sheet" />{t("processing.customPatterns.profileExample")}</button>
        <div className="profile-integrity__controls">
          {!!input && <button type="button" className="btn" disabled={dialogOpen} onClick={() => editReview("")}>
            <Icon name="x" />{t("processing.customPatterns.profileClearJson")}</button>}
          <button type="button" className="btn btn--primary" aria-haspopup="dialog"
            disabled={dialogOpen || !integrity.canConfirm} onClick={confirmReview}>
            <Icon name="check" />{t("techCal.confirm")}
          </button>
        </div>
      </div>
      <button type="button" className="btn" aria-haspopup="dialog" disabled={!technologyNode || dialogOpen}
        onClick={() => setLoadReview({samples: allSamples, key: reviewKey})}>
        <Icon name="download" tone="accent" />{t("techCal.load")}
      </button>
      {dialogOpen && technologyNode && (loadingReview || integrity.scopeIssue !== "techCal.nodeMismatch") &&
        <CalibrationDialog input={input} node={technologyNode}
          initialCorner={integrity.scopeIssue === "techCal.preview" ? "" : integrity.corner.trim()}
          source={review?.source}
          load={loadingReview ? row => {
            const json = JSON.stringify(row.document, null, 2);
            setLoadReview(undefined);
            editReview(json, row);
            setNotice({input: json, loaded: true});
            reviewEditor.current?.scrollTo?.(0, 0);
          } : undefined}
          close={() => { setDialogReview(undefined); setLoadReview(undefined); }} saved={json => {
            setDialogReview(undefined);
            setReview({samples: allSamples, key: reviewKey, input: json});
            setNotice({input: json});
          }} />}
      {!!input.trim() && integrity.checks.JSON !== "FAIL" && <>
        {integrity.scopeIssue && <p role="status">{t(integrity.scopeIssue)}</p>}
        {integrity.scopeIssue !== "techCal.nodeMismatch" && <CornerField disabled={dialogOpen}
          value={integrity.scopeIssue === "techCal.preview" ? "" : integrity.corner}
          onChange={corner => editReview(JSON.stringify({...JSON.parse(input), corner}, null, 2))} />}
      </>}
      <textarea ref={reviewEditor} disabled={dialogOpen} rows={12} spellCheck={false} aria-label={t("processing.customPatterns.profileIntegrity") + " JSON"}
        aria-invalid={integrity.checks.JSON === "FAIL"} placeholder={t("processing.customPatterns.profileIntegrityPlaceholder")}
        value={input} onChange={event => editReview(event.currentTarget.value)} />
      {notice && notice.input === input && (notice.error
        ? <span role="alert" className="profile-integrity__error">{notice.error}</span>
        : <span role="status">{t(notice.loaded ? "techCal.loaded" : "techCal.saved")}</span>)}
      {integrity.checks.JSON === "FAIL" && <p role="alert" className="profile-integrity__error">
        {t("processing.customPatterns.profileJsonInvalid")}</p>}
    </details>}
    <div ref={tableWrap} className="profile-gray__table-wrap" role="region"
      aria-labelledby={`${chartId}-transition-caption`} tabIndex={0}>
      <table className="profile-gray__table">
        <caption id={`${chartId}-transition-caption`}>{t("processing.customPatterns.profileTable")}</caption>
        <thead><tr>
          {TRANSITION_COLUMNS.map(column => {
            const heading = t(`processing.customPatterns.profile${column}`);
            return <th key={column} scope="col" title={heading}><span>{heading}</span></th>;
          })}
        </tr></thead>
        {transitionRows.length === 0 && <tbody><tr>
          <td colSpan={TRANSITION_COLUMNS.length}>{t("processing.customPatterns.profileNoCandidates")}</td>
        </tr></tbody>}
        {transitionRows.map(row => {
          const onset = row.metal?.onset ? row.metal : null;
          const key = profileTransitionSampleKey(row);
          const index = sampleIndex.get(key) ?? -1;
          const currentSample = allSamples[index];
          const previousSample = allSamples[index - 1];
          const phase = showPreviewCursor && activeRow ? activeRow.phase : "raw";
          const focus = (part: string) => key === currentTransition && phase === part ? "step" as const : undefined;
          return <tbody key={label(row)} id={onset ? transitionId(row) : undefined}
            className={onset ? "profile-gray__metal-transition" : undefined}>
            <tr aria-current={focus("before")}>
              <th scope="rowgroup" rowSpan={3}>{sampleId(row)}</th>
              <th scope="row">{t("processing.customPatterns.profileBefore")}</th>
              <td>{materialSelect(previousSample, `${sampleName(row)} ${t("processing.customPatterns.profileBefore")}`)}</td>
              <td>{number(row.previousGrayLevel)}</td>
              <td>{number(row.previousContrastJump)}</td>
              <td>{formatDepth(row.previousDepthNM)}</td>
            </tr>
            <tr aria-current={focus("raw")}
              className={`profile-gray__source-row${highlighted.has(key) ? " profile-gray__row--highlight" : ""}`}>
              <th scope="row" title={label(row)}>{t("processing.customPatterns.profileSource")}</th>
              <td>{materialSelect(currentSample, `${sampleName(row)} ${t("processing.customPatterns.profileSource")}`)}</td>
              <td>{number(row.grayLevel)}</td>
              <td>{number(row.contrastJump)}</td>
              <td>{formatDepth(row.depth)}</td>
            </tr>
            <tr aria-current={focus("after")}>
              <th scope="row">{t("processing.customPatterns.profileAfter")}
                {!onset && row.metal?.metalLike && <small className="profile-gray__metal-note">{metalRatioNote(row.metal)}</small>}
              </th>
              <td>{materialSelect(currentSample, `${sampleName(row)} ${t("processing.customPatterns.profileAfter")}`)}</td>
              <td>{number(row.grayLevel)}</td>
              <td>{number(row.contrastJump)}</td>
              <td>{formatDepth(row.depth)}</td>
            </tr>
          </tbody>;
        })}
      </table>
    </div>
    {savingMaterials && <div className="profile-gray__layer-edit-actions">
      <button type="button" className="btn" disabled={pending} onClick={() => {
        setSavedMaterials({});
        setMessage(null);
        setProfileSaveStatus(null);
      }}><Icon name="x" />{t("processing.customPatterns.profileCancelLayerChanges")}</button>
      <button type="button" className="btn btn--primary" disabled={!canSave} onClick={() => void saveProfile()}>
        {saving ? <><LoadingSpinner inline size={18} ariaLabel={t("settings.admin.customPatterns.saving")} />{t("settings.admin.customPatterns.saving")}</>
          : <><Icon name="database" />{t("recipes.update")}</>}
      </button>
    </div>}
    {samples.some(sample => sample.alignmentUnavailable) && <p className="profile-gray__transition" role="status">
      {t("processing.customPatterns.profileAlignmentGap")}
    </p>}
    <details className="profile-gray__help">
      <summary><Icon name="help" tone="accent" /> {t("processing.customPatterns.profileDetails")}</summary>
      <ul>
        <li>{t("processing.customPatterns.profileDetailsAlignment")}</li>
        <li>{t("processing.customPatterns.profileDetailsEvidence")}</li>
        <li>{t("processing.customPatterns.profileDetailsMetal")}</li>
        <li>{t("processing.customPatterns.profileIntegrityHelp")}</li>
        <li>{t("processing.customPatterns.profileDetailsDepth")}</li>
        <li>{t("processing.customPatterns.profileDetailsTechnicalNode")}</li>
      </ul>
      <p>{t("processing.customPatterns.profileDetailsSources")}</p>
      <ul>
        <li><a href="https://www.ee.iitb.ac.in/student/~manikandan/share/J%20Plummer%20VLSI/CH6.pdf" target="_blank" rel="noreferrer">
          Plummer et al., <i>Silicon VLSI Technology</i>, chapter 6 (native and chemical oxide thickness)
        </a></li>
        <li><a href="https://tud.qucosa.de/api/qucosa%3A22160/attachment/ATT-0/#page=39" target="_blank" rel="noreferrer">
          Native silicon oxide study, section 4.1 (about 2 nm under ambient conditions)
        </a></li>
        <li><a href="https://www.eetimes.com/intel-tsmc-tout-process-technology-advances-at-iedm/" target="_blank" rel="noreferrer">
          Intel 45 nm gate dielectric report (1.0 nm equivalent oxide thickness)
        </a></li>
      </ul>
    </details>
    {replay && <details className="profile-gray__replay-depth"
      open={samples.some(sample => "image" in sample && sample.recordedDepthNM == null)}>
      <summary>{t("processing.customPatterns.profileSetReplayDepth")}</summary>
      <div className="profile-gray__depth-fields">
        <div className="profile-gray__first-depth">
          <span>{t("processing.customPatterns.profileFirstFrameDepth")}{" "}
            <output aria-label={t("processing.customPatterns.profileFirstFrameDepth")}>{formatDepth(depthNM(allSamples[0]))}</output>
          </span>
        </div>
      </div>
      {usingRecipe && <small className="profile-gray__depth-note">
        {t("processing.customPatterns.profileRecipeDepthNote")}
      </small>}
    </details>}
    {!replay && <small className="profile-gray__depth-note">{t("processing.customPatterns.profileLiveDepthNote")}</small>}
    </figure>}
  </>;
  return <>
    {confirmProfileOverride && <div className="equipment-edit-backdrop" role="presentation" onMouseDown={event => {
      if (event.target === event.currentTarget) setConfirmProfileOverride(false);
    }}>
      <div className="modal profile-data-delete-dialog" role="alertdialog" aria-modal="true"
        aria-labelledby={`${chartId}-profile-override-title`}>
        <div className="modal__header">
          <div className="modal__title" id={`${chartId}-profile-override-title`}>
            {t("processing.customPatterns.profileOverrideTitle")}
          </div>
        </div>
        <div className="modal__body">{t("processing.customPatterns.profileOverrideConfirm")}</div>
        <div className="modal__footer profile-data-delete-dialog__footer">
          <button type="button" className="btn profile-data-delete-dialog__cancel"
            onClick={() => setConfirmProfileOverride(false)}>
            <Icon name="x" /> {t("settings.admin.customPatterns.cancel")}
          </button>
          <button type="button" className="btn btn--primary"
            onClick={() => { setConfirmProfileOverride(false); void saveProfile(true); }}>
            <Icon name="database" /> {t("recipes.update")}
          </button>
        </div>
      </div>
    </div>}
    {messagesHost && createPortal(transitionRows.map(row => {
      const onset = row.metal?.onset ? row.metal : null;
      if (!onset) return null;
      const before = row.metalBefore;
      const nearest = nearestMetalByRatio(onset.ratio, materials);
      return <section key={profileTransitionSampleKey(row)} className="exposure-lattice-message" role="status">
        <strong><a className="profile-gray__metal-link" href={`#${transitionId(row)}`}
          onClick={() => setLayerProfileCollapsed(false)}>
          {t("processing.customPatterns.profileMetalLayer")} · {before
            ? `${before.name} → ${sampleName(row)}` : sampleName(row)}
        </a></strong>
        {before?.contrast && <span>{t("processing.customPatterns.profileMetalRatioChange", {
          before: metalRatioNumber(before.contrast), after: metalRatioNumber(onset),
        })}</span>}
        {before?.depth != null && row.depth !== null && <span>{t("processing.customPatterns.profileDepthInterval",
          depthInterval(before.depth, row.depth))}</span>}
        {nearest && <span>{t("processing.customPatterns.profileMetalMatch", {material: nearest.caption || nearest.name})}</span>}
      </section>;
    }), messagesHost)}
    {showLayerProfileCard ? <fieldset className="profile-gray__layer-profile">
      <legend>
        {profileTitle}
        {loadingInitialPlot && <LoadingSpinner size={20} inline className="profile-gray__loading"
          ariaLabel={t("processing.customPatterns.profileLoading")} />}
        {profileCreation && <label className="checkbox vacuum-switch app-switch pattern-card__enable pattern-profile-panel__recognition-enable">
          <input type="checkbox" role="switch" aria-label={t("processing.guard.enableReview")}
            checked={guardEnabled} disabled={busy}
            onChange={event => dispatch(setProfileGuardEnabled(event.target.checked))} />
          <span className="vacuum-switch__track"><span className="vacuum-switch__thumb" /></span>
          <span>{t("processing.guard.enableReview")}</span>
        </label>}
        <button type="button" className="card__collapse-btn profile-gray__layer-profile-toggle"
          aria-expanded={!layerProfileCollapsed}
          aria-label={t(layerProfileCollapsed ? "controls.expand" : "controls.collapse")}
          title={t(layerProfileCollapsed ? "controls.expand" : "controls.collapse")}
          onClick={() => setLayerProfileCollapsed(value => !value)}>
          <Icon name="chevronDown" />
        </button>
      </legend>
      <div className="profile-gray__layer-profile-body" hidden={layerProfileCollapsed}>
        {showController && <div className="profile-gray__actions profile-gray__controller">
      {!canPreview && boundaries.length === 0 && !transitionOptions.length ? <small role="status">{t(savedSeries ? "processing.customPatterns.profileNoCandidates" : "processing.customPatterns.profileNoSaved")}</small> : <>
        <div className="profile-gray__target-row">
          <div className="profile-gray__target">
            <label htmlFor={`${chartId}-boundary`}>{t("processing.customPatterns.profileTargetBoundary")}</label>
            <div className="profile-gray__boundary-controls">
              <select id={`${chartId}-boundary`} className="select" aria-label={t("processing.customPatterns.profileTargetBoundary")} disabled={busy}
                value={activeRow ? activeRow.value : targetIndex ?? ""}
                onChange={event => {
                  const choice = event.target.value;
                  const option = transitionOptions.find(item => item.value === choice);
                  if (option) {
                    if (!option.available) return;
                    setProfileSaveStatus(null);
                    setTargetIndex(null);
                    selectedPass.current = null;
                    setRowPreview({key: option.key, phase: option.phase});
                    browseFrame(option.frame);
                    return;
                  }
                  setRowPreview(null);
                  setProfileSaveStatus(null);
                  if (!choice) setRecessEnabled(false);
                  setTargetIndex(choice === "" ? null : Number(choice));
                  const boundary = choice === "" ? undefined : boundaries[Number(choice)];
                  setPreviewFrame(null);
                  setBrowsingFrames(true);
                  const pass = boundary?.pass;
                  selectedPass.current = pass === undefined ? null : {scope: endpoint, pass};
                  if (choice !== "" && activeReviewOwner) dispatch(closeProfileImageReview(activeReviewOwner));
                }}>
                <option value="">{t("processing.customPatterns.profileSelectBoundary")}</option>
                {boundaries.map((boundary, index) => <option key={boundary.pass} value={index}>
                  {`${boundaryLabels.get(boundary.pass) ?? `M ${startMetal - index}`} · ${t("processing.customPatterns.profileFrame", {frame: frameForIndex(boundary.index)})}`}
                </option>)}
                {transitionOptions.length > 0 && <optgroup label={t(!profileCreation && millingMode
                  ? "processing.customPatterns.profileRowMillingTarget" : "processing.customPatterns.profileRowPreview")}>
                  {transitionOptions.map(option => <option key={option.value} value={option.value}
                    disabled={!option.available || (!profileCreation && millingMode && (!Number.isSafeInteger(option.pass) || option.pass! <= 0))}>{option.label}</option>)}
                </optgroup>}
              </select>
              <HelpPopover title={t("processing.customPatterns.profileRulesTitle")}
                ariaLabel={t("processing.customPatterns.profileRulesTitle")}>
                <h3>{t("processing.customPatterns.profileTargetBoundary")}</h3>
                <p>{t("processing.customPatterns.profileRulesBoundary")}</p>
                <h3>{t("processing.customPatterns.profileRulesCriteriaTitle")}</h3>
                <ul>{t("processing.customPatterns.profileRulesCriteria").split("\n").map(line => <li key={line}>{line}</li>)}</ul>
                <h3>{t("processing.customPatterns.profileLayerType")}</h3>
                <p>{t("processing.customPatterns.profileRulesLayers")}</p>
                <h3>{t("processing.customPatterns.profileIntegrity")}</h3>
                <p>{t("processing.customPatterns.profileRulesChecks")}</p>
                <h3>{t("processing.customPatterns.profileRulesJsonTitle")}</h3>
                <p>{t("processing.customPatterns.profileRulesJsonNote")}</p>
                <pre className="profile-rules-json" tabIndex={0}><code>{JSON.stringify(integrity.example, null, 2)}</code></pre>
                <p><a className="profile-rules-reference" href="https://align-analoglayout.github.io/ALIGN-public/notes/adding_pdk.html" target="_blank" rel="noopener noreferrer">
                  {t("processing.customPatterns.profileRulesReference")}
                </a></p>
                <p>{t("processing.customPatterns.profileRulesReferenceNote")}</p>
                {yamlReference}
              </HelpPopover>
            </div>
          </div>
        <span className="profile-gray__frame-loading" aria-hidden={!showFrameSpinner}
          style={{visibility: showFrameSpinner ? "visible" : "hidden"}}>
          <LoadingSpinner inline size={20} ariaLabel="Loading frame" />
        </span>
        <label className="profile-gray__preview-frame">
          <span>{t("processing.customPatterns.profilePreviewFrame")} / {frameCount}</span>
          <NumberStepperInput className="profile-gray__endpoint-spinner" inputMode="numeric"
            ariaLabel={t("processing.customPatterns.profilePreviewFrame")} value={frame}
            min={1} max={frameCount} step={1} resetOnBlur disabled={!canPreview || !frameCount}
            onValueChange={value => {
              const next = Number(value);
              if (!Number.isSafeInteger(next) || next < 1 || next > frameCount) return;
              browseFrame(next);
            }} />
        </label>
        </div>
        {!profileCreation && millingMode && hardware && grayFiltered && !filterEnabled && <small role="status">
          {t("processing.profileCreation.grayTarget")}
        </small>}
        {!profileCreation && millingMode && !(hardware && grayFiltered && !filterEnabled) && stopPass !== undefined && <small role="status" className="profile-gray__stop">
          {t(completed && cursorPass === stopPass
            ? "processing.customPatterns.profileStoppedAt" : "processing.customPatterns.profileStopAt",
            {pass: stopPass, boundary: targetPass ?? stopPass,
              recess: recessAddition ?? 0})}
        </small>}
        {activeRow && <small role="status">{t(!profileCreation && millingMode
          ? "processing.customPatterns.profileRowMillingTarget" : "processing.customPatterns.profileRowPreview")}</small>}
        {canPreview && <LayerControl key={selectedBoundary?.pass ?? "preview"}
          filmstrip={{samples: savedSamples, first: firstFrameIndex, selected: frame,
            onSelect: browseFrame, captures, query: query.toString(),
            labelForFrame: frameIndex => "Frame " + frameIndex + " · " + formatDepth(depthNM(savedSamples[firstFrameIndex + frameIndex - 1])) + " nm"}}
          imageExpanded={savedImageExpanded} imageCardId={`${chartId}-saved-image`}
          onToggleImage={() => setSavedImageExpanded(value => !value)}
          image={captureImage} captureStatus={captureStatus} onFrameActivity={setFrameActive}
          zoom={zoomKey ? layerProfileZoom[zoomKey] ?? 1 : 1}
          onZoomChange={zoom => {
            setProfileSaveStatus(null);
            if (zoomKey) setLayerProfileZoom(current => ({...current, [zoomKey]: zoom}));
          }}
          scaleExtentUM={captureBounds ? Math.abs(captureBounds.x_end - captureBounds.x_start) : profileImageScaleUM}
          busy={busy} percent={recessPercent} passes={recessPasses}
          onPercentChange={value => {setProfileSaveStatus(null); setRecessPercent(value);}}
          enabled={recessEnabled} hardware={hardware} effective={schedule?.effective ?? null}
          dose={recessDose} adjustment={adjustment}
          onEnabledChange={value => {setProfileSaveStatus(null); setRecessEnabled(value);}}
          onReset={() => {setProfileSaveStatus(null); setRecessPercent(savedRecess?.percent ?? 35); setRecessEnabled(savedRecess?.enabled === true);}}
          hasValueChanges={recessValueChanged}
          showRecessControls={hasSelectedBoundary}
          saveAction={savingRecess || recessValueChanged ? recessSaveAction : undefined}
        />}
      </>}
        </div>}
        {layerProfileDetails}
      </div>
    </fieldset> : layerProfileDetails}
  </>;
}
