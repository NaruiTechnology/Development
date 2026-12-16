import { createContext, memo, startTransition, useContext, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore,
  type ReactNode } from "react";
import { createPortal } from "react-dom";
import { grayEndpointStep, prepareProfilePlayback, type GrayEndpointProgress } from "../lib/profileEndpoint";
import { profileTestEnabled } from "../lib/profileTestSetting";
import { apiUrl } from "../lib/backendUrl";
import { selectedEquipmentId, selectedEquipmentRegion } from "../lib/adminActivity";
import { scanAuthHeaders } from "../lib/authIdentity";
import { PROFILE_PATTERN_KEY } from "../lib/processingPatterns";
import { loadSavedProfile } from "../lib/savedProfileLoader";
import { useTranslation } from "../i18n";
import { nominalDepthPerPassNM } from "../lib/patternExposure";
import type { ProfileNotchDrawing } from "../lib/profileSeries";
import { firstOxideLayerDefaultNM } from "../lib/technicalNodeDefaults";
import { LayerType, profileLayerTypes, savedLayerType } from "../lib/layerType";
import { DEFAULT_METAL_RATIO, profileMetalContrast, profileMetalEvidenceSeries, profileRegionalTransition, profileStepResponse,
  profileTransitionEvidence, type ProfileMetalContrast, type ProfileMetalEvidence, type ProfileSample, type ProfileTransitionEvidence,
  type ProfileTransitionKind } from "../lib/profileGray";
import { nearestMetalByRatio, weakestMetalRatio } from "../lib/materialGrayLookup";
import { profilePointReached, profileSeriesKey, profileTechnologyNode, subscribeProfileEquipment, type ProfileGateStatus } from "../lib/profileScope";
import { useAppDispatch, useAppSelector } from "../store";
import { buildProfileSeries, closeProfileImageReview, exposureBusy, profileGatePublished, profileTransitionSampleKey,
  setSimulationEndpoint, type ProfileDocument, type ProfileTransitionSampleKey } from "../store/exposureSlice";
import { Icon } from "./Icon";
import { HelpPopover } from "./HelpPopover";
import { LoadingSpinner } from "./LoadingSpinner";
import { NumberStepperInput } from "./NumberStepperField";
import { LayerControl } from "./LayerControl";
import { fullCanvasImageExtent } from "../lib/imageScale";
import { selectGlobalPixelSize } from "../store/selectors";

const PLOT_WINDOW = 120;
const NO_SAMPLES: ProfileSample[] = [];
const PROFILE_SAVED_EVENT = "ionbeam:profile-saved";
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
  const liveViewZoom = useAppSelector(s => s.exposure.viewZoom);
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
  const profileCreation = useAppSelector(s => s.exposure.profileCreation);
  const isProfileCard = useAppSelector(s => patternKey === PROFILE_PATTERN_KEY ||
    s.processing.instances[patternKey]?.typeKey === PROFILE_PATTERN_KEY);
  const showProfileDetails = isProfileCard || profileCreation;
  const endpointAvailable = useAppSelector(s => s.status.defaults?.is_production === false &&
    profileTestEnabled(s.settings.draft ?? s.settings.source, s.status.defaults?.is_production) &&
    s.exposure.mode === "milling" && s.exposure.profileCreation);
  const busy = useAppSelector(s => exposureBusy(s.exposure.phase));
  const adcHalfPeriod = useAppSelector(s => Number(s.status.defaults?.adc?.adcHalfPeriod ?? 3));
  const [savedSeries, setSavedSeries] = useState<ReturnType<typeof buildProfileSeries> | null>(null);
  const lastSavedSeries = useRef<ReturnType<typeof buildProfileSeries> | null>(null);
  const manualPlotRead = useRef<AbortController | null>(null);
  const [savedAvailable, setSavedAvailable] = useState<boolean | null>(null);
  const [liveMaterials, setLiveMaterials] = useState<Record<string, string>>({});
  const [savedMaterials, setSavedMaterials] = useState<Record<string, string>>({});
  const [playTarget, setPlayTarget] = useState<number | null>(null);
  const [layerProfileCollapsed, setLayerProfileCollapsed] = useState(true);
  const [notchDrawings, setNotchDrawings] = useState<Record<string, ProfileNotchDrawing>>({});
  const [layerProfileZoom, setLayerProfileZoom] = useState<Record<string, number>>({});
  const [playTolerance, setPlayTolerance] = useState(35);
  const [playExtraPasses, setPlayExtraPasses] = useState(0);
  const [playDoseGuard, setPlayDoseGuard] = useState("");
  const [controllerEdited, setControllerEdited] = useState(false);
  const [playIndex, setPlayIndex] = useState(0);
  const query = new URLSearchParams({equipmentId: String(equipmentId), region, technologyNode: technologyNode ?? ""});
  const endpoint = apiUrl(`/api/processing/profile-history?${query}`);
  const selectedPass = useRef<{scope: string; pass: number} | null>(null);
  const [playing, setPlaying] = useState(false);
  const playback = useMemo(() => {
    if (!savedSeries) return {kind: "error", error: "Load a saved profile to configure and play the controller."} as const;
    try {
      return {kind: "ready", data: prepareProfilePlayback(savedSeries, patternKey)} as const;
    } catch (error) {
      return {kind: "error", error: error instanceof Error ? error.message : String(error)} as const;
    }
  }, [savedSeries, patternKey]);
  useEffect(() => {
    setPlaying(false); setPlayIndex(0); setControllerEdited(!!savedSeries && !savedSeries.controller);
    setPlayTolerance((savedSeries?.controller?.tolerance ?? .35) * 100);
    setPlayExtraPasses(savedSeries?.controller?.extraPasses ?? 0);
    setPlayDoseGuard(savedSeries?.controller?.doseGuard == null ? "" : String(savedSeries.controller.doseGuard));
    const target = Object.keys(savedSeries?.notches ?? {})[0] ?? savedSeries?.controller?.target
      ?? Object.keys(savedSeries?.layerProfileZoom ?? {})[0];
    const sampleIndex = savedSeries && target ? savedSeries.samples.findIndex(sample => profileTransitionSampleKey(sample) === target) : -1;
    const sample = savedSeries?.samples[sampleIndex];
    const pass = sample && ("pass" in sample ? sample.pass : sampleIndex);
    const boundaries = playback.kind === "ready" ? playback.data.reference.boundaries : [];
    const kept = selectedPass.current?.scope === endpoint
      ? boundaries.findIndex(boundary => boundary.pass === selectedPass.current?.pass) : -1;
    const index = kept >= 0 ? kept : boundaries.findIndex(boundary => boundary.pass === pass);
    // Older saved profiles may have no controller target or Layer profile
    // drawing yet. Keep the selector and LayerControl on the first boundary
    // instead of leaving the saved profile apparently unloaded.
    setPlayTarget(index >= 0 ? index : boundaries.length > 0 ? 0 : null);
  }, [savedSeries, playback]);
  useEffect(() => {
    if (!playing || playback.kind !== "ready") return;
    const length = playback.data.samples.length;
    const timer = window.setInterval(() => setPlayIndex(current => Math.min(current + 1, length)), 600);
    return () => window.clearInterval(timer);
  }, [playing, playback]);
  const playbackResult = useMemo(() => {
    if (playback.kind !== "ready" || playTarget === null) return null;
    let state: GrayEndpointProgress = {next: 0, lastEventPass: -1, result: "tracking"};
    const target = Math.min(playTarget, playback.data.reference.boundaries.length - 1);
    for (let count = 1; count <= playIndex && state.result === "tracking"; count++)
      state = grayEndpointStep(playback.data.reference, target, playTolerance / 100, state, playback.data.samples.slice(0, count), playExtraPasses, playDoseGuard.trim() ? Number(playDoseGuard) : null);
    return state;
  }, [playback, playIndex, playTarget, playTolerance, playExtraPasses, playDoseGuard]);
  useEffect(() => {
    if (playing && (playbackResult?.result !== "tracking" || (playback.kind === "ready" && playIndex >= playback.data.samples.length)))
      setPlaying(false);
  }, [playing, playback, playIndex, playbackResult]);
  const liveSamples = liveSeries?.samples ?? NO_SAMPLES;
  const firstLiveSample = liveSamples[0];
  const savedSamples = savedSeries?.samples ?? NO_SAMPLES;
  const hasLiveSamples = liveSamples.length > 0;
  const hasProfileData = hasLiveSamples || savedSamples.length > 0 || savedAvailable === true;
  useEffect(() => {
    setLayerProfileCollapsed(!hasProfileData);
  }, [hasProfileData]);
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
  const [windowEnd, setWindowEnd] = useState<number | null>(null);
  const hasScope = equipmentId !== null && region !== "" && technologyNode !== null;
  const [loadingInitialPlot, setLoadingInitialPlot] = useState(hasScope);
  const [profileRequest, setProfileRequest] = useState<"load" | "save" | null>(null);
  const [profileSaveStatus, setProfileSaveStatus] = useState<"success" | "failed" | null>(null);
  const loadingPlot = loadingInitialPlot || profileRequest === "load";
  const saving = profileRequest === "save";
  const pending = loadingPlot || saving;
  const canReload = hasScope && !pending && savedAvailable === true;
  const [message, setMessage] = useState<{text: string; error?: true} | null>(null);
  useEffect(() => () => manualPlotRead.current?.abort(), []);
  useEffect(() => {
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
        lastSavedSeries.current = saved;
        setSavedAvailable(!!saved?.samples.length);
        setSavedSeries(lastSavedSeries.current);
        setSavedDepthStep(saved?.replayDepth?.step ?? null);
      } catch (error) {
        if (!controller.signal.aborted) setMessage({text: t("processing.customPatterns.profileDbError", {
          error: error instanceof Error ? error.message : String(error),
        }), error: true});
      } finally {
        if (!controller.signal.aborted) setLoadingInitialPlot(false);
      }
    };
    const checkSavedAvailability = async () => {
      try {
        const response = await fetch(`${endpoint}&available=1`, {
          cache: "no-store", headers: scanAuthHeaders(), signal: AbortSignal.timeout(30_000),
        });
        if (!response.ok) return;
        const available = (await response.json()).available === true;
        if (!available) lastSavedSeries.current = null;
        setSavedAvailable(available);
      } catch {
        // A failed availability check does not invalidate the last successful load.
      }
    };
    const markSaved = (event: Event) => {
      if ((event as CustomEvent<string>).detail === endpoint) setSavedAvailable(true);
    };
    void loadInitialPlot();
    window.addEventListener("focus", checkSavedAvailability);
    window.addEventListener(PROFILE_SAVED_EVENT, markSaved);
    return () => {
      window.removeEventListener("focus", checkSavedAvailability);
      window.removeEventListener(PROFILE_SAVED_EVENT, markSaved);
      activeRequest?.abort();
    };
  }, [endpoint, hasScope, t]);
  useEffect(() => {
    if (allSamples.length === 0) setWindowEnd(null);
  }, [allSamples.length]);
  useEffect(() => {
    setSavedMaterials({});
  }, [savedSeries]);
  useEffect(() => {
    setNotchDrawings(savedSeries?.notches ?? {});
  }, [savedSeries]);
  useEffect(() => {
    setLayerProfileZoom(savedSeries?.layerProfileZoom ?? {});
  }, [savedSeries]);
  useEffect(() => {
    setLiveMaterials({});
  }, [firstLiveSample]);
  const end = Math.min(windowEnd ?? allSamples.length, allSamples.length);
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
  const recipeStep = (replay || liveReplay) && profile && lensLookup ?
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
    if ("pass" in sample) return sample.estimatedDepthNM ?? null;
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
  const selectedBoundary = playback.kind === "ready" && playTarget !== null
    ? playback.data.reference.boundaries[playTarget] : undefined;
  const hasSelectedBoundary = selectedBoundary !== undefined;
  const savingController = savedSeries !== null && controllerEdited && hasSelectedBoundary;
  const savingNotches = savedSeries !== null && JSON.stringify(notchDrawings) !== JSON.stringify(savedSeries.notches ?? {});
  const savingLayerProfileZoom = savedSeries !== null && JSON.stringify(layerProfileZoom) !== JSON.stringify(savedSeries.layerProfileZoom ?? {});
  const guardValid = !playDoseGuard.trim() || (Number.isFinite(Number(playDoseGuard)) && Number(playDoseGuard) > 0);
  const canSave = hasScope && !pending && !busy && !playing && (!savingController || guardValid) &&
    (savingController || savingMaterials || savingNotches || savingLayerProfileZoom || hasLiveSamples);
  const metalRatio = weakestMetalRatio(materials) ?? DEFAULT_METAL_RATIO;
  type Snapshot = NonNullable<ProfileSample["snapshot"]>;
  type RuntimeCapture = {id: string; pass: number; pattern_key: string; snapshot: Snapshot};
  const [runtimeCaptures, setRuntimeCaptures] = useState<RuntimeCapture[]>([]);
  const [loadedCapture, setLoadedCapture] = useState<{key: string; image: string | null; status: string} | null>(null);
  const [captureListError, setCaptureListError] = useState("");
  useEffect(() => {
    if (!hasSelectedBoundary || !hasScope) return;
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
  }, [hasSelectedBoundary, hasScope, equipmentId, region, technologyNode, patternKey]);
  const linkChoices = useMemo(() => {
    const choices: Array<{key: string; label: string; trusted: boolean; snapshot?: Snapshot; replayImage?: string; embeddedImage?: string}> = [];
    const append = (items: readonly ProfileSample[], source: string) => {
      items.forEach(sample => {
        const name = "pass" in sample ? `Pass ${sample.pass}` : `Frame ${sample.replayIndex + 1}`;
        if (sample.snapshot?.image) choices.push({key: `${source}:${profileTransitionSampleKey(sample)}`,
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
  const boundarySample = selectedBoundary && savedSeries ? savedSeries.samples.find((sample, index) =>
    ("pass" in sample ? sample.pass : index) === selectedBoundary.pass) : undefined;
  const boundaryKey = boundarySample ? `Saved profile:${profileTransitionSampleKey(boundarySample)}` : null;
  const linkedCapture = linkChoices.find(choice => choice.key === boundaryKey && choice.trusted);
  const drawingKey = boundarySample ? profileTransitionSampleKey(boundarySample) : null;
  const captureKey = linkedCapture?.key;
  const captureLabel = linkedCapture?.label;
  const snapshot = linkedCapture?.snapshot;
  const replayImage = linkedCapture?.replayImage;
  const embeddedImage = linkedCapture?.embeddedImage;
  const captureImage = loadedCapture?.key === captureKey ? loadedCapture?.image ?? null : null;
  const captureStatus = captureKey
    ? loadedCapture?.key === captureKey ? loadedCapture.status : "Loading profile image…"
    : linkChoices.length ? "No verified image is available for this layer."
      : captureListError || "No capture is available for this profile. Earlier live profiles did not save images.";
  useEffect(() => {
    if (!hasSelectedBoundary || !captureKey) {
      setLoadedCapture(null);
      return;
    }
    const controller = new AbortController();
    const load = async () => {
      let image = snapshot?.image ?? embeddedImage;
      if (!image && replayImage) {
        const response = await fetch(apiUrl(`/api/processing/profile-images/${encodeURIComponent(replayImage)}`),
          {headers: scanAuthHeaders(), cache: "no-store", signal: controller.signal});
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const blob = await response.blob();
        image = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Could not read image."));
          reader.onerror = () => reject(reader.error ?? new Error("Could not read image."));
          reader.readAsDataURL(blob);
        });
      }
      if (!image?.startsWith("data:image/png;base64,")) throw new Error("The profile image is not a PNG.");
      if (!controller.signal.aborted) {
        setLoadedCapture({key: captureKey, image,
          status: snapshot?.bounds ? `${captureLabel} loaded.` : `${captureLabel} loaded without recorded coordinates.`});
      }
    };
    void load().catch(error => {
      if (controller.signal.aborted) return;
      setLoadedCapture({key: captureKey, image: null,
        status: `Could not open profile image: ${error instanceof Error ? error.message : String(error)}`});
    });
    return () => controller.abort();
  }, [hasSelectedBoundary, captureKey, captureLabel, snapshot, replayImage, embeddedImage]);
  const metalEvidence = useMemo(() => profileMetalEvidenceSeries(allSamples, metalRatio), [allSamples, metalRatio]);
  const layers = useMemo(() => profileLayerTypes(metalEvidence), [metalEvidence]);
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
  const materialSelect = (sample: ProfileSample | undefined, rowName: string) => {
    const setOverrides = savedSeries ? setSavedMaterials : setLiveMaterials;
    const {closest, savedChoice, value} = materialChoice(sample);
    return <select className="select profile-gray__material" value={value} disabled={pending || !sample}
      aria-label={`${t("processing.customPatterns.profileLayerType")} ${rowName}`}
      title={value || undefined}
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
      {layerTypes.map(layer => <option key={layer} value={layer}>{layer}</option>)}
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
  const plottedRows = samples.map((sample, plotIndex) => {
    const index = start + plotIndex;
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
  });
  const lastPlottedSample = samples[samples.length - 1];
  const markerIndices = plottedRows.flatMap((row, index) => row.transition ? [index] : []);
  // A metal layer is listed even when no gray jump crossed the adaptive limit at that frame.
  const entersMetal = (index: number) => layers[index] === LayerType.Metal && layers[index - 1] === LayerType.DummyM;
  const metalOnsetRows = replay ? [] : allSamples.flatMap((sample, index) => {
    if (!("pass" in sample) || candidatesByPass.has(sample.pass)) return [];
    const evidence = metalAt(index);
    if (!evidence.metal?.onset && !entersMetal(index)) return [];
    const previous = allSamples[index - 1];
    return [{pass: sample.pass, grayLevel: sample.grayLevel, contrastJump: sample.contrastJump, depth: sample.estimatedDepthNM,
      previousGrayLevel: previous?.grayLevel ?? null, previousContrastJump: previous?.contrastJump ?? null,
      previousDepthNM: previous && "pass" in previous ? previous.estimatedDepthNM : null, ...evidence}];
  });
  const transitionRows = replay ? plottedRows.filter((row, i) => row.transition || row.metal?.onset || entersMetal(start + i)) :
    [...(candidates?.map(row => ({...row, depth: row.estimatedDepthNM, ...metalAt(sampleIndex.get(profileTransitionSampleKey(row)) ?? -1)})) ?? []),
      ...metalOnsetRows].sort((a, b) => a.pass - b.pass);
  // Start reads this report for the gray layer profile gate (see profileExposureGateDecision).
  const gateStatus: ProfileGateStatus = !hasScope ? "unavailable" : loadingInitialPlot ? "loading"
    : savedAvailable === true ? "available" : savedAvailable === false ? "unavailable" : message?.error ? "error" : "loading";
  const transitionSignature = transitionRows.map(profileTransitionSampleKey).join(" ");
  useEffect(() => {
    dispatch(profileGatePublished({key: scopeKey, gate: {status: gateStatus,
      transitions: transitionSignature ? transitionSignature.split(" ") as ProfileTransitionSampleKey[] : []}}));
  }, [dispatch, scopeKey, gateStatus, transitionSignature]);
  useEffect(() => () => { dispatch(profileGatePublished({key: scopeKey, gate: null})); }, [dispatch, scopeKey]);
  // Highlight the Source row when the run reaches its transition.
  const reachedSignature = highlight?.tracking ? transitionRows.flatMap(row => {
    const key = profileTransitionSampleKey(row);
    if (!trackedTransitions.has(key)) return [];
    const index = sampleIndex.get(key) ?? -1;
    const reached = savedSeries ? profilePointReached(liveSamples, allSamples[index], index) : index >= 0;
    return reached ? [key] : [];
  }).join(" ") : "";
  const highlighted = useMemo(() => new Set(reachedSignature ? reachedSignature.split(" ") : []), [reachedSignature]);
  const reachedCount = highlighted.size;
  useEffect(() => {
    if (!reachedCount) return;
    const rows = tableWrap.current?.querySelectorAll(".profile-gray__row--highlight");
    rows?.[rows.length - 1]?.scrollIntoView({block: "nearest"});
  }, [reachedCount]);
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
  const lastTransition = markerIndices.at(-1);
  const latest = lastTransition === undefined ? undefined : plottedRows[lastTransition];
  const beforeDepth = latest?.previousDepthNM ?? null;
  const afterDepth = latest?.depth ?? null;
  const regional = lastTransition !== undefined && latest?.transition?.kind === "regional"
    ? profileRegionalTransition(allSamples, start + lastTransition) : null;
  const step = regional || lastTransition === undefined ? null : profileStepResponse(allSamples, start + lastTransition);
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
    || (savedSeries !== null && livePlotSamples.some(sample => profileMetalContrast(sample, metalRatio)?.metalLike));
  function renderPlot(plotWidth: number) {
    const plotStart = Math.min(42, plotWidth / 4);
    const plotEnd = plotWidth - plotStart;
    const range = Math.max(1, ...samples.map(sample =>
      Math.max(Math.abs(sample.contrastJump ?? 0), sample.referenceThreshold ?? 0)),
    ...savedPlotSamples.map(sample => Math.max(Math.abs(sample.contrastJump ?? 0), sample.referenceThreshold ?? 0)),
    ...livePlotSamples.map(sample => Math.max(Math.abs(sample.contrastJump ?? 0), sample.referenceThreshold ?? 0)));
    const plotX = (index: number, count: number) => count <= 1 ? plotWidth / 2 :
      plotStart + (plotEnd - plotStart) * index / (count - 1);
    const x = (index: number) => plotX(index, samples.length);
    // Stretch the current run's visible window over the same width as the saved reference.
    const liveX = (index: number) => plotX(index, livePlotSamples.length);
    const y = (counts: number) => 58 - 46 * counts / range;
    const spacing = (plotEnd - plotStart) / Math.max(1, samples.length - 1);
    const angled = spacing < 84;
    const extraHeight = angled ? 80 : 0;
    const layerTicks = new Set<number>();
    for (const row of transitionRows) {
      const index = (sampleIndex.get(profileTransitionSampleKey(row)) ?? -1) - start;
      if (samples[index]) layerTicks.add(index);
    }
    // Give transition labels priority when a dense window cannot fit every label.
    const labels = new Set<number>();
    const frameTicks = samples.map((_, index) => index);
    for (const index of [...layerTicks, ...frameTicks]) {
      if (![...labels].some(other => Math.abs(x(index) - x(other)) < 15)) labels.add(index);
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
      const pointY = y(contrastJump);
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
        <path d={`M${pointX} 12V104`} />
        <circle cx={pointX} cy={pointY} r={3} />
        {showLabel && <text className="profile-gray__marker-values" x={pointX} y={pointY < 27 ? pointY + 14 : pointY - 8}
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
          <rect x={left} y={12} width={right - left} height={92} />
          <line x1={left} x2={right} y1={12} y2={12} />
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
            {floor: number(structure.floor), peak: number(structure.peak), ratio: number(metal.ratio)})}`}</title>
          {rows[index + 1]?.metal?.metalLike && <line className="profile-gray__metal-span"
            x1={cx} x2={pointX(index + 1)} y1={railY} y2={railY} />}
          {metal.onset ? <>
            <line className="profile-gray__metal-guide" x1={cx} x2={cx} y1={railY} y2={104} />
            <path className="profile-gray__metal-diamond"
              d={`M${cx} ${railY - 5}l5 5l-5 5l-5 -5Z`} />
            {sample === annotation?.sample && <text className="profile-gray__metal-label"
              x={cx + (textToRight ? 8 : -8)} y={railY - 7} textAnchor={textToRight ? "start" : "end"}>{annotation.text}</text>}
          </> : <circle className="profile-gray__metal-point" cx={cx} cy={railY} r={2.5} />}
        </g>;
      });
    };
    const plotTop = hasMetal ? -20 : 0;
    const liveTransitionMarkers = livePlotSamples.flatMap((sample, index) => {
      const absoluteIndex = livePlotStart + index;
      const candidate = "pass" in sample ? liveCandidatesByPass.get(sample.pass) : undefined;
      const transition = "image" in sample
        ? profileTransitionEvidence(liveSamples, absoluteIndex) : candidate?.transition ?? null;
      if (!transition || sample.contrastJump === null) return [];
      const pointX = liveX(index);
      const pointY = y(sample.contrastJump);
      return [<g key={`live-${label(sample)}`} className={markerClass(transition.kind)}
        data-confirmed={transition.confirmed}>
        <title>{`${label(sample)} · ${markerLabel(transition.kind)} · ${evidenceLabel(transition)}`}</title>
        <path d={`M${pointX} 12V104`} />
        <circle cx={pointX} cy={pointY} r={3.5} />
      </g>];
    });
    return (
      <svg viewBox={`0 ${plotTop} ${plotWidth} ${138 + extraHeight - plotTop}`}
        role="img" aria-label={t("processing.customPatterns.profileGrayAxes")}>
        {metalWindow(plottedRows, x, start)}
        {metalWindow(liveMetalRows, liveX, livePlotStart)}
        <path className="profile-gray__grid"
          d={`M${plotStart} 12H${plotEnd}M${plotStart} 58H${plotEnd}M${plotStart} 104H${plotEnd}M${plotStart} 12V104`} />
        <g className="profile-gray__ticks">
          <text x={plotStart - 4} y="15" textAnchor="end">{number(range)}</text>
          <text x={plotStart - 4} y="61" textAnchor="end">0</text>
          <text x={plotStart - 4} y="107" textAnchor="end">{number(-range)}</text>
          <g className="profile-gray__level-ticks">
            <text x={plotEnd + 4} y="15">255</text>
            <text x={plotEnd + 4} y="107">0</text>
          </g>
          <text x={plotWidth / 2} y={133 + extraHeight} textAnchor="middle">{t(replay
            ? "processing.customPatterns.profileFrameOrder" : "processing.customPatterns.profilePassOrder")}</text>
        </g>
        <g className="profile-gray__ticks profile-gray__frame-ticks">
          {frameTicks.map(index => {
            const sample = samples[index];
            const position = x(index);
            const transition = layerTicks.has(index);
            const tick = `${sampleId(sample)} (${materialChoice(sample).value})`;
            return <g key={profileTransitionSampleKey(sample)} className={transition ? "profile-gray__layer-tick" : undefined}
              aria-label={tick}>
              <line x1={position} x2={position} y1={104} y2={transition ? 111 : 108} />
              {labels.has(index) && <text x={position} y={angled ? 115 : 122}
                transform={angled ? `rotate(-70 ${position} 115)` : undefined}
                textAnchor={angled ? "end" : "middle"}>{tick}</text>}
            </g>;
          })}
        </g>
        <path className="profile-gray__limit" d={trace(sample => sample.referenceThreshold)} />
        <path className="profile-gray__limit" d={trace(sample =>
          sample.referenceThreshold === null ? null : -sample.referenceThreshold)} />
        {savedSeries && <>
          <path className="profile-gray__saved-line" d={savedTrace(sample => sample.contrastJump)} />
          <g className="profile-gray__watermark-layer" style={{zIndex: 0}}>
            <path className="profile-gray__saved-level-line" d={savedTrace(sample => sample.grayLevel, gray => 104 - 92 * gray / 255)} />
            {transitionMarkers}
          </g>
        </>}
        {!savedSeries && transitionMarkers}
        {hasLiveSamples && <g className="profile-gray__live-layer" style={{zIndex: 2}}>
          <path className="profile-gray__level-line" d={savedSeries
            ? liveTrace(sample => sample.grayLevel, gray => 104 - 92 * gray / 255)
            : trace(sample => sample.grayLevel, gray => 104 - 92 * gray / 255)} />
          <path className="profile-gray__line" d={savedSeries
            ? liveTrace(sample => sample.contrastJump) : trace(sample => sample.contrastJump)} />
          {savedSeries && liveTransitionMarkers}
        </g>}
        <g className={savedSeries && hasLiveSamples ? "profile-gray__metal-rail--saved" : undefined}>
          {metalRail(plottedRows, x, savedSeries && hasLiveSamples ? 9 : 3,
            latestMetal && latestMetalSpan ? {sample: latestMetal, text: latestMetalSpan} : undefined)}
        </g>
        {metalRail(liveMetalRows, liveX, -5)}
      </svg>
    );
  }
  async function databaseProfile(save: boolean) {
    if (!hasScope || pending) return;
    if (save ? !canSave : !canReload) return;
    const saveStartedAt = performance.now();
    setProfileRequest(save ? "save" : "load");
    if (save) setProfileSaveStatus(null);
    setMessage(null);
    const controller = save ? null : new AbortController();
    try {
      if (controller) {
        manualPlotRead.current = controller;
        const cached = lastSavedSeries.current;
        if (cached) {
          setSavedSeries(cached);
          setSavedDepthStep(cached.replayDepth?.step ?? null);
          setWindowEnd(null);
        }
        const saved = await loadSavedProfile({endpoint, headers: scanAuthHeaders()}, controller.signal, {force: true});
        if (controller.signal.aborted) return;
        lastSavedSeries.current = saved;
        setSavedAvailable(!!saved?.samples.length);
        setSavedSeries(lastSavedSeries.current);
        setSavedDepthStep(saved?.replayDepth?.step ?? null);
        setWindowEnd(null);
        setMessage({text: t(saved ? "processing.customPatterns.profileLoaded" : "processing.customPatterns.profileNoSaved")});
        return;
      }
      const editingSavedPlot = (savingController || savingMaterials || savingNotches || savingLayerProfileZoom) && savedSeries;
      if (savingController && !boundarySample) throw new Error("The selected controller target is no longer available.");
      const controllerConfig = savingController && boundarySample ? {target: profileTransitionSampleKey(boundarySample),
        tolerance: playTolerance / 100, extraPasses: playExtraPasses, doseGuard: playDoseGuard.trim() ? Number(playDoseGuard) : null} : savedSeries?.controller;
      const document: ProfileDocument = editingSavedPlot
        ? {samples: savedSamples.map(sample => sampleWithMaterialChoice(sample, savedMaterials)), patternKey: editingSavedPlot.patternKey,
          replayDepth: editingSavedPlot.replayDepth, controller: controllerConfig, notches: notchDrawings, layerProfileZoom}
        : {samples: liveSamples.map(sample => sampleWithMaterialChoice(sample, liveMaterials)), patternKey, notches: notchDrawings, layerProfileZoom};
      if (!editingSavedPlot && liveReplay) {
        const liveStep = liveDepthStep ?? recipeDepthStep;
        document.replayDepth = {
          first: String(defaultFirstDepth),
          step: liveStep.trim() && Number.isFinite(Number(liveStep)) ? String(Number(liveStep)) : "",
        };
      }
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
      if (!persisted || !samePersistedValue(document.notches ?? {}, persisted.notches ?? {}) ||
          !samePersistedValue(document.layerProfileZoom ?? {}, persisted.layerProfileZoom ?? {})) {
        throw new Error("The database accepted the save but did not return the saved Layer profile drawing. Please retry.");
      }
      setSavedAvailable(true);
      setControllerEdited(false);
      window.dispatchEvent(new CustomEvent(PROFILE_SAVED_EVENT, {detail: endpoint}));
      lastSavedSeries.current = persisted;
      setSavedSeries(persisted);
      setSavedDepthStep(persisted.replayDepth?.step ?? null);
      setWindowEnd(null);
      setMessage({text: t("processing.customPatterns.profileSaved")});
      if (save) setProfileSaveStatus("success");
    } catch (error) {
      if (!controller?.signal.aborted) setMessage({text: t("processing.customPatterns.profileDbError", {
        error: error instanceof Error ? error.message : String(error),
      }), error: true});
      if (save) setProfileSaveStatus("failed");
    } finally {
      if (controller) manualPlotRead.current = null;
      if (save) await new Promise(resolve => window.setTimeout(resolve, Math.max(0, 500 - (performance.now() - saveStartedAt))));
      setProfileRequest(null);
    }
  }
  return <>
    {messagesHost && showProfileDetails && createPortal(transitionRows.map(row => {
      const onset = row.metal?.onset ? row.metal : null;
      if (!onset) return null;
      const before = row.metalBefore;
      const nearest = nearestMetalByRatio(onset.ratio, materials);
      return <section key={profileTransitionSampleKey(row)} className="exposure-lattice-message" role="status">
        <strong><a className="profile-gray__metal-link" href={`#${transitionId(row)}`}>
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
    <fieldset className="profile-gray__layer-profile">
      <legend>
        <span className="card__title">{t("processing.customPatterns.profileGrayAnalysis")}</span>
        <HelpPopover title={t("processing.customPatterns.profileGrayAnalysis")} ariaLabel="Layer profile edge-selection help">
          <p>Choose another edge is enabled only when at least two edge candidates are detected inside the notch rectangle. Click it to enter edge-picking mode, then click a highlighted yellow candidate inside the rectangle to select a different edge without redrawing the rectangle. The currently selected edge is excluded from the alternatives.</p>
        </HelpPopover>
        {loadingPlot && <LoadingSpinner size={20} inline className="profile-gray__loading"
          ariaLabel={t("processing.customPatterns.profileLoading")} />}
        <button type="button" className="card__collapse-btn profile-gray__layer-profile-toggle"
          aria-expanded={!layerProfileCollapsed}
          aria-label={t(layerProfileCollapsed ? "controls.expand" : "controls.collapse")}
          title={t(layerProfileCollapsed ? "controls.expand" : "controls.collapse")}
          onClick={() => setLayerProfileCollapsed(value => !value)}>
          <Icon name="chevronDown" />
        </button>
      </legend>
      <div className="profile-gray__layer-profile-body" hidden={layerProfileCollapsed}>
      <div className="profile-gray__actions profile-gray__controller">
      {playback.kind === "error" ? <small role="status">{playback.error}</small> : <>
        <div className="profile-gray__target-row">
        <label className="profile-gray__target"><span>{t("processing.customPatterns.profileTargetBoundary")}</span> <select className="select" aria-label={t("processing.customPatterns.profileTargetBoundary")} disabled={playing || busy}
          value={playTarget ?? ""}
          onChange={event => {
            const choice = event.target.value;
            setProfileSaveStatus(null);
            setPlayTarget(choice === "" ? null : Number(choice));
            const pass = choice === "" ? undefined : playback.data.reference.boundaries[Number(choice)]?.pass;
            selectedPass.current = pass === undefined ? null : {scope: endpoint, pass};
            setPlayIndex(0); setControllerEdited(true);
            if (choice !== "" && activeReviewOwner) dispatch(closeProfileImageReview(activeReviewOwner));
          }}>
          <option value="">{t("processing.customPatterns.profileSelectBoundary")}</option>
          {playback.data.reference.boundaries.map((boundary, index) => <option key={boundary.pass} value={index}>
            {t("processing.customPatterns.profileBoundaryOption", {boundary: index + 1, pass: boundary.pass, dose: boundary.dose.toPrecision(4)})}
          </option>)}
        </select></label>
        </div>
        {selectedBoundary && <LayerControl key={selectedBoundary.pass}
          image={captureImage} captureStatus={captureStatus} captureKey={captureKey ?? ""}
          notchDrawing={drawingKey ? notchDrawings[drawingKey] ?? null : null}
          zoom={drawingKey ? layerProfileZoom[drawingKey] ?? 1 : 1}
          onZoomChange={zoom => {
            setProfileSaveStatus(null);
            if (drawingKey) setLayerProfileZoom(current => ({...current, [drawingKey]: zoom}));
          }}
          exposure={profile && lensLookup ? {patternKey, viewZoom: liveViewZoom, parameters: profile.parameters, lookup: lensLookup, adcHalfPeriod,
            bounds: snapshot?.bounds ?? null, scaleExtentUM: profileImageScaleUM} : null}
          onNotchDrawingChange={drawing => {
            setProfileSaveStatus(null);
            if (drawingKey) setNotchDrawings(current => {
            const key = drawingKey;
            if (!drawing) {
              const next = {...current};
              delete next[key];
              return next;
            }
            return {...current, [key]: drawing};
            });
          }}
          busy={busy} playing={playing} tolerance={playTolerance} extraPasses={playExtraPasses}
          doseGuard={playDoseGuard} guardValid={guardValid} edited={controllerEdited} saved={!!savedSeries?.controller}
          playIndex={playIndex} sampleCount={playback.data.samples.length}
          playbackResult={playbackResult} syntheticDose={playback.data.syntheticDose}
          samePattern={savedSeries?.patternKey === patternKey}
          onToleranceChange={value => { setProfileSaveStatus(null); setPlayTolerance(value); setPlayIndex(0); setControllerEdited(true); }}
          onExtraPassesChange={value => { setProfileSaveStatus(null); setPlayExtraPasses(value); setPlayIndex(0); setControllerEdited(true); }}
          onDoseGuardChange={value => { setProfileSaveStatus(null); setPlayDoseGuard(value); setPlayIndex(0); setControllerEdited(true); }}
          onTogglePlayback={() => {
            if (playing) setPlaying(false);
            else {
              if (playIndex >= playback.data.samples.length || playbackResult?.result !== "tracking") setPlayIndex(0);
              setPlaying(true);
            }
          }}
          onReset={() => { setPlaying(false); setPlayIndex(0); }}
        />}
      </>}
      </div>
      <footer className="profile-gray__actions profile-gray__footer">
        <button type="button" className={`btn btn--primary profile-gray__controller-save-btn${saving ? " profile-gray__controller-save-btn--saving" : profileSaveStatus ? ` profile-gray__controller-save-btn--${profileSaveStatus}` : ""}`}
          disabled={!canSave} onClick={() => databaseProfile(true)}>
          {saving ? <><LoadingSpinner inline size={18} ariaLabel={t("settings.admin.customPatterns.saving")} />{t("settings.admin.customPatterns.saving")}</>
            : <><Icon name="database" />{t("processing.customPatterns.profileSave")}</>}
        </button>
        <button type="button" className="btn btn--primary profile-gray__reload" disabled={!canReload}
          onClick={() => databaseProfile(false)}>
          <Icon name="refresh" />{t("processing.customPatterns.profileReload")}
        </button>
      </footer>
      </div>
    </fieldset>
    {endpointAvailable && <fieldset disabled={busy} className="profile-gray__actions profile-gray__controller profile-gray__endpoint">
      <legend>{t("processing.customPatterns.profileEndpoint")}</legend>
      <label className="checkbox profile-gray__endpoint-enable"><input type="checkbox" checked={simulationEndpoint.enabled} onChange={e => dispatch(setSimulationEndpoint({enabled: e.target.checked}))} /> {t("processing.customPatterns.profileVirtualSpecimen")}</label>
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
    </fieldset>}
    {message && <p className="profile-gray__empty" role={message.error ? "alert" : "status"}>{message.text}</p>}
    {(showProfileDetails || !savedSeries) && <>
    {!hasScope && <small className="profile-gray__depth-note">{t("processing.customPatterns.profileSelectScope")}</small>}
    {(samples.length > 0 || savedPlotSamples.length > 0) &&
    <figure className="profile-gray">
    <figcaption>
      {savedSeries && <span className="profile-gray__saved-label">{t("processing.customPatterns.profileSavedPlot")}</span>}
      {savedSeries && livePlotSamples.length > 0 &&
        <span className="profile-gray__live-label">{t("processing.customPatterns.profileLivePlot")}</span>}
      {latestMetal && <a className="profile-gray__metal-link" href={`#${transitionId(latestMetal)}`}>
        <span aria-hidden="true">◆</span> {t("processing.customPatterns.profileMetalLayer")} · {latestMetalSpan ?? sampleName(latestMetal)}
      </a>}
      <span className="profile-gray__last-sample">{label(samples[samples.length - 1])}</span>
      {lastPlottedSample && "pass" in lastPlottedSample && lastPlottedSample.cumulativeDose != null &&
        <span>{t("processing.profileCreation.nominalDose")}: {lastPlottedSample.cumulativeDose.toLocaleString(undefined, {maximumSignificantDigits: 4})} nC/µm²</span>}
    </figcaption>
    <DeferredProfilePlot render={renderPlot} />
    {allSamples.length > PLOT_WINDOW && <div className="profile-gray__actions">
      <button type="button" className="btn" disabled={start === 0}
        onClick={() => setWindowEnd(start)}>{t("processing.customPatterns.profileEarlier")}</button>
      <button type="button" className="btn" disabled={end >= allSamples.length}
        onClick={() => setWindowEnd(end + PLOT_WINDOW >= allSamples.length ? null : end + PLOT_WINDOW)}>
        {t("processing.customPatterns.profileLater")}
      </button>
    </div>}
    <div className="profile-gray__legend">
      {savedSeries && <span className="profile-gray__saved-legend">━ {t("processing.customPatterns.profileSavedPlot")}</span>}
      <span className="profile-gray__level-legend">━ {savedSeries && livePlotSamples.length
        ? t("processing.customPatterns.profileLivePlot") : t("processing.customPatterns.profileGrayLevel")}</span>
      <span>{savedSeries && livePlotSamples.length ? "━ " : ""}{t("processing.customPatterns.profileContrastJump")}</span>
      <span>┄ {t("processing.customPatterns.profileAdaptiveLimit")}</span>
      <span className="profile-gray__marker">┆ {t("processing.customPatterns.profileTransition")}</span>
      <span className="profile-gray__marker profile-gray__marker--regional"
        title={t("processing.customPatterns.profileRegionalBoundaryHelp")}>
        <span aria-hidden="true">○</span> {t("processing.customPatterns.profileRegionalBoundary")}</span>
      {hasMetal && <>
        <span className="profile-gray__metal" title={t("processing.customPatterns.profileMetalLikeHelp")}>
          <span aria-hidden="true">━</span> {t("processing.customPatterns.profileMetalLike")}</span>
        <span className="profile-gray__metal">
          <span aria-hidden="true">◆</span> {t("processing.customPatterns.profileMetalLayer")}</span>
      </>}
    </div>
    {showProfileDetails && <><div ref={tableWrap} className="profile-gray__table-wrap" role="region"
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
          return <tbody key={label(row)} id={onset ? transitionId(row) : undefined}
            className={onset ? "profile-gray__metal-transition" : undefined}>
            <tr>
              <th scope="rowgroup" rowSpan={3}>{sampleId(row)}</th>
              <th scope="row">{t("processing.customPatterns.profileBefore")}</th>
              <td>{materialSelect(previousSample, `${sampleName(row)} ${t("processing.customPatterns.profileBefore")}`)}</td>
              <td>{number(row.previousGrayLevel)}</td>
              <td>{number(row.previousContrastJump)}</td>
              <td>{formatDepth(row.previousDepthNM)}</td>
            </tr>
            <tr className={`profile-gray__source-row${highlighted.has(key) ? " profile-gray__row--highlight" : ""}`}>
              <th scope="row" title={label(row)}>{t("processing.customPatterns.profileSource")}</th>
              <td>{materialSelect(currentSample, `${sampleName(row)} ${t("processing.customPatterns.profileSource")}`)}</td>
              <td>{number(row.grayLevel)}</td>
              <td>{number(row.contrastJump)}</td>
              <td>{formatDepth(row.depth)}</td>
            </tr>
            <tr>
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
    {latest && <p className="profile-gray__transition">
      <strong>{label(latest)}</strong>
      {beforeDepth !== null && afterDepth !== null && <span>{t("processing.customPatterns.profileDepthInterval",
        depthInterval(beforeDepth, afterDepth))}</span>}
      {latest.transition?.kind === "persistent" && <span>{markerLabel("persistent")}</span>}
      {regional && <span>{t("processing.customPatterns.profileRegionalStep",
        {value: number(regional.step), tiles: regional.tiles})}</span>}
      {step !== null && <span>{t("processing.customPatterns.profileFourFrameStep", {value: number(step)})}</span>}
    </p>}</>}
    {samples.some(sample => sample.alignmentUnavailable) && <p className="profile-gray__transition" role="status">
      {t("processing.customPatterns.profileAlignmentGap")}
    </p>}
    <details className="profile-gray__help">
      <summary><Icon name="help" tone="accent" /> {t("processing.customPatterns.profileDetails")}</summary>
      <ul>
        <li>{t("processing.customPatterns.profileDetailsAlignment")}</li>
        <li>{t("processing.customPatterns.profileDetailsEvidence")}</li>
        <li>{t("processing.customPatterns.profileDetailsMetal")}</li>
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
        <label onBlur={() => {if (enteredDepthStep?.trim() === "") setDepthStep(null);}}>
          {t("processing.customPatterns.profileFrameDepthStep")}
          <NumberStepperInput step={0.001} fractionDigits={3} value={depthStep}
            ariaLabel={t("processing.customPatterns.profileFrameDepthStep")}
            onValueChange={setDepthStep} />
        </label>
      </div>
      <small>{t("processing.customPatterns.profileDepthStepHelp")}</small>
      {usingRecipe && <small className="profile-gray__depth-note">
        {t("processing.customPatterns.profileRecipeDepthNote")}
      </small>}
    </details>}
    <small className="profile-gray__depth-note">{t(replay
      ? "processing.customPatterns.profileReplayDepthNote" : "processing.customPatterns.profileLiveDepthNote")}</small>
    </figure>}
    </>}
  </>;
}
