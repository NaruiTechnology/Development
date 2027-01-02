import {advise, guarded, type Advice} from "../lib/millingShadow";
import {cachedProfileSamples} from "../lib/savedProfileLoader";
import {profileBoundaries as shadowBoundaries} from "../lib/profileEndpoint";
import {recordShadow} from "../store/exposureSlice";
import {createProfileGuard, guardSettings} from "../lib/profileGuard";
import {guardUpdated, guardPaused} from "../store/exposureSlice";
import { MillingSpotChanges } from "../lib/millingChange";
import { millingHistoryStorage } from "../lib/millingHistoryStore";
import { millingFeedbackLookup, millingPreviewResolution, millingPreviewGeometry, type MillingFeedbackLookup } from "../lib/millingLiveView";
import { useEffect, useRef } from "react";
import { useAppDispatch, useAppSelector, useAppStore, useAppWorkspace } from "../store";
import { claimWorkspaceRun } from "./useScanWorkspace";
import { useTranslation } from "../i18n";
import { apiUrl } from "../lib/backendUrl";
import { scanAuthHeaders } from "../lib/authIdentity";
import { selectedEquipmentId, selectedEquipmentRegion } from "../lib/adminActivity";
import { ProfileComparison, profileMetalContrast, profileSnapshotCandidateIndices, DEFAULT_METAL_RATIO, replayProfileImages, loadVirtualProfileSpecimen, type ProfileSample } from "../lib/profileGray";
import {requestLiveViewCapture, requestLiveViewRaster, type LiveViewCapture} from "../lib/liveViewCapture";
import {createProfileMissCounter, encodeProfileRaster, profileUuid, ProfileRunAbort,
  type ProfileMissReason} from "../lib/profileFrames";
import { weakestMetalRatio } from "../lib/materialGrayLookup";
import { simulationEndpointStep, type SimulationEndpointState } from "../lib/profileEndpoint";
import { profileTestEnabled } from "../lib/profileTestSetting";
import { createMillingGrayFilter, createGrayLevelFilm, grayFilterSupported, profileBlankLookup, type ProfileFilterDecision } from "../lib/grayLevelFilter";
import { createProfileAnalyzer } from "../lib/profileAnalyzer";
import { profileSimulation, profileCreationActive, profileExposureGateApplies, profileExposureGateDecision, profileReplayPatternKey, profileSeriesKey, profileTechnologyNode,
  shouldCreateProfile, simulationProfileStopPass, profileMillingStopPass } from "../lib/profileScope";
import { patternBounds } from "../lib/processingPatterns";
import { DAC_MAX, worldSelectionToDacROI } from "../lib/roiDac";
import { ExposureStream, exposureJson } from "../lib/exposureStream";
import {loadSavedProfile} from "../lib/savedProfileLoader";
import {recessSchedule} from "../lib/profileEndpoint";
import { prepareExposureSequence, exposureRounds, exposureSegments, maxLatticeSpotsPerRequest, MAX_LATTICE_SPOTS_PER_REQUEST } from "../lib/exposureSequence";
import { selectPattern } from "../store/processingSlice";
import { exposurePreparing, exposurePrepared, exposureStepStarted, exposureStepCompleted,
  exposureSamplesReceived, exposurePassStarted, exposureSegmentTimed, exposurePassCompleted, exposureStepSkipped, exposureStopping, exposureFinished, exposureViewChanged, exposureViewExpectedSamples,
  exposureViewSamplesReceived, exposurePaused, exposureResumed, millingProgressStarted, millingProgressUpdated, millingCorrectionApplied,
  reviewProfilePass, profileFilterPreviewed, profileHighlightSet, profileProgressStarted, profileRunFailed, profileRunStarted, profileSampleRecorded, profileSnapshotAttached, simulationEndpointStatus, setProfileExpanded, type MillingProgress } from "../store/exposureSlice";
import type { LatticeRequest, RasterRequest, ServerDefaults, VectorRequest } from "../types/api";
import { decodeScanSamples, scaleScanSample } from "../lib/scanSamples";
import { millingRequestWithSourceImage, rasterRequestWithBitmapSelection } from "../lib/bitmapVector";
import { prepareScanAssets } from "../lib/scanAssets";
import { estimateRevC3ScanTiming } from "../lib/scanTiming";
import { scansUseHardware } from "../lib/takeoverTiming";
import { exposureViewScanRegions, squareExposureViewRegions } from "../lib/processingScanRegions";
import { previewConfigDefaults } from "../store/statusSlice";
import { effectiveScanRegions } from "../lib/scanRegions";
import { encodeRegistrationFrame, latticeFitsWithOffset, millingDriftUM, millingOffset,
  millingRegistrationBounds, millingRegistrationOptions, millingRegistrationSelection,
  placeRegistrationSamples, profileCaptureRoi, registrationMask, registrationPitch, registrationRadius, registrationRaster } from "../lib/millingRegistration";
import { appendExposureViewFrame, clearExposureViewFrames, resetMillingFrame, appendMillingSamples, beginMillingPass, completeMillingPass, restoreMillingHistory, markMillingHistorySaved,
  type MillingFrame, type MillingHistory } from "../store/imageSlice";

/** A persisted reference is comparable only with the same pattern lattice and world mapping. */
function millingReference(key:string,request:VectorRequest,field:unknown):string {
  const l=request.lattice;
  return JSON.stringify(["milling-preview-v2",key,l?.shape,l?.pitch_x,l?.pitch_y,l?.axis,l?.dwell,field]);
}
const FULL_DAC_ROI = { x_start: 0, x_end: 16383, y_start: 0, y_end: 16383 };
const PROFILE_CAPTURE_MAX_RESOLUTION = 256;
const PROFILE_CAPTURE_MAX_DWELL = 1;

/** Opening the Profile card loads the saved plot from the database; allow time for a large plot. */
const PROFILE_GATE_WAIT_MS = 30_000;
const PROFILE_GATE_POLL_MS = 100;
/** Two maximum-size cell-range segments, the previous worst case (8 bytes per spot, about 64 MiB). */
const FEEDBACK_LOOKUP_CACHE_SPOTS = 2 * 4_194_304;

/** Match Scan + ROI Parallel: one raster request carries each region in parallel_rois. */
function combineRasterRegions(requests: RasterRequest[]): RasterRequest {
  // The raster API requires at least two entries in parallel_rois. A single
  // pattern ROI uses the regular Scan + ROI request shape instead.
  if (requests.length === 1) return requests[0];
  const bitmaps = requests.map(request => request.simulation_bitmap);
  return {
    ...requests[0],
    roi: null,
    parallel_rois: requests.map(request => request.roi ?? FULL_DAC_ROI),
    simulation_bitmap: null,
    parallel_simulation_bitmaps: bitmaps.every(Boolean)
      ? bitmaps as NonNullable<RasterRequest["simulation_bitmap"]>[]
      : null,
  };
}

/** Exposure owns the beam session. View borrows it for one frame between passes. */
export function useExposureRun() {
  const { t } = useTranslation();
  const dispatch = useAppDispatch(), store = useAppStore(), workspace = useAppWorkspace();
  const state = useAppSelector(s => s.exposure);
  const historyLoad=useRef<Promise<void>|null>(null);
  function hydrateHistory():Promise<void> {
    return historyLoad.current??=(async()=>{
      const saved=await millingHistoryStorage(workspace);if(saved)dispatch(restoreMillingHistory(saved));
    })();
  }
  useEffect(()=>{void hydrateHistory();},[workspace]);
  const spotChanges = useRef(new MillingSpotChanges());
  const feedbackLookupCache = useRef(new Map<string, MillingFeedbackLookup>());
  const historyWrites = useRef<{active: Promise<void> | null; next: MillingHistory | null}>({active: null, next: null});
  const diagnosticRun = useRef({id: "", segment: 0});
  const simulationOnly = useRef(false);
  const patternBeamRun = useRef<string>();
  const running = useRef(false), cancelled = useRef(false);
  const socket = useRef<ExposureStream | null>(null), auth = useRef<AbortController | null>(null);
  const viewSocket = useRef<ExposureStream | null>(null);
  const resumeAfterView = useRef(false);
  const handledViewRequestId = useRef(state.viewRequestId);
  const pendingStop = useRef<Promise<void> | null>(null), stopError = useRef<string | null>(null);

  const viewPending = useRef(false);
  const viewResumeLocked = useRef(false);
  const resumeWaiter = useRef<(() => void) | null>(null);

  function getFeedbackLookup(lattice: NonNullable<VectorRequest["lattice"]>, frame: MillingFrame) {
    const key = JSON.stringify([lattice.shape, lattice.pitch_x, lattice.pitch_y, lattice.axis, lattice.dwell,
      lattice.passes, lattice.cell_start, lattice.cell_end, frame.projection, frame.bounds, frame.resolution]);
    const cache = feedbackLookupCache.current;
    const cached = cache.get(key);
    if (cached) {
      // Refresh recency: segments repeat in the same order every pass.
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    if (!frame.projection) throw new Error("Exposure feedback has no lattice projection");
    const lookup = millingFeedbackLookup(lattice, frame.projection, frame.bounds, frame.resolution);
    // Bound memory by spot count rather than entry count. A pass split into more than two
    // cell-range segments used to clear the cache on every segment and recompute every spot
    // position on the UI thread for every pass.
    let cachedSpots = lookup.coordinates.length;
    for (const entry of cache.values()) cachedSpots += entry.coordinates.length;
    for (const [oldest, entry] of cache) {
      if (cachedSpots <= FEEDBACK_LOOKUP_CACHE_SPOTS) break;
      cache.delete(oldest);
      cachedSpots -= entry.coordinates.length;
    }
    cache.set(key, lookup);
    return lookup;
  }
  /** One IndexedDB write in flight; later passes replace the queued snapshot instead of piling up clones. */
  function persistMillingHistory(history: MillingHistory) {
    const queue = historyWrites.current;
    queue.next = history;
    if (queue.active) return;
    queue.active = (async () => {
      try {
        for (let next = queue.next; next; next = queue.next) {
          queue.next = null;
          const saved = await millingHistoryStorage(workspace, next);
          dispatch(markMillingHistorySaved({referenceKey: next.referenceKey, saved: Boolean(saved)}));
        }
      } finally { queue.active = null; }
    })();
  }

  useEffect(() => {
    if (state.viewRequestId === handledViewRequestId.current) return;
    handledViewRequestId.current = state.viewRequestId;
    void view();
  }, [state.viewRequestId]);

  /** Hold the beam session between steps until Resume (or Stop) is pressed. */
  function waitForResume(stepId: string): Promise<void> {
    return new Promise(resolve => {
      if (cancelled.current) { resolve(); return; }
      resumeWaiter.current = () => { resumeWaiter.current = null; resolve(); };
      dispatch(exposurePaused(stepId));
    });
  }
  function resume() {
    if (store.getState().exposure.guardPause || store.getState().exposure.reviewPass !== undefined || viewResumeLocked.current || store.getState().exposure.phase !== "paused") return;
    dispatch(exposureResumed());
    resumeWaiter.current?.();
  }

  async function releasePatternBeam() {
    const run = patternBeamRun.current;
    if (!run) return;
    try {
      const response = await fetch(apiUrl("/api/scan/beam/release?run=" + encodeURIComponent(run)), {
        method: "POST", headers: scanAuthHeaders(), signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      patternBeamRun.current = undefined;
    } catch (error) {
      throw new Error("Ion beam release failed: " + (error instanceof Error ? error.message : String(error)));
    }
  }

  async function runRequest(request: VectorRequest | RasterRequest, viewFrames?: Array<{pixels: Uint16Array; cursor: number}>, exposureStepId?: string,
    stream?: ExposureStream, onViewChunk?: () => void, feedbackLookup?: MillingFeedbackLookup): Promise<void> {
    if (cancelled.current) throw new Error("Exposure stopped");
    const activeSocket = stream ?? (socket.current ??= new ExposureStream(store.getState().status.defaults?.exposure_session_stream === true,
      () => resumeWaiter.current?.(), Number(store.getState().status.defaults?.adc?.adcHalfPeriod ?? 3)));
    const snapshot = store.getState();
    const liveNode = snapshot.exposure.progress.find(n => n.id === exposureStepId);
    const liveKey = snapshot.exposure.mode === "milling" && liveNode?.exposure ? exposureStepId! : null;
    const liveFrame = snapshot.image.millingFrame?.key === liveKey ? snapshot.image.millingFrame : null;
    const liveBounds = liveFrame?.bounds;
    const liveResolution = liveFrame?.resolution ?? 640;
    if (liveKey && (!liveFrame?.projection || !feedbackLookup)) throw new Error("Exposure feedback has no lattice geometry snapshot");
    if (liveKey) spotChanges.current.beginPass(liveKey, snapshot.image.millingFrame?.pass ?? 1);
    let pendingChanges: number[] = [];
    let pendingPixels: number[] = [];
    let pendingSamples = 0;
    let feedbackCursor = 0;
    const isBlank = "pattern" in request ? profileBlankLookup(request) : null;
    let sampleTimer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(sampleTimer); sampleTimer = undefined;
      if (pendingSamples && exposureStepId) dispatch(exposureSamplesReceived({id: exposureStepId, count: pendingSamples}));
      if (liveKey && pendingPixels.length) dispatch(appendMillingSamples({key:liveKey, samples:pendingPixels, changes:pendingChanges}));
      pendingPixels = []; pendingChanges = [];
      pendingSamples = 0;
    };
    try {
      const frameRequest = patternBeamRun.current
        ? {...request, profile_beam_run: patternBeamRun.current} : request;
      const streamedRequest = liveKey ? {...frameRequest,
        ...(!scansUseHardware(snapshot.status.defaults?.is_production, snapshot.status.sessionSimulation) ? {
          simulation: {...request.simulation, enabled: true, mode: "image",
            milling_pass_index: snapshot.image.millingFrame?.pass ?? 1, milling_gray_delta_adc: 1},
        } : {}),
        diagnostic_context: {
        run_id: diagnosticRun.current.id, step_id: liveKey,
        pass_index: snapshot.image.millingFrame?.pass ?? 0,
        segment_index: ++diagnosticRun.current.segment,
        }} : frameRequest;
      await activeSocket.run(simulationOnly.current ? {...streamedRequest, simulation_only: true} : streamedRequest, buffer => {
        if (viewFrames?.length) {
          const pixels = decodeScanSamples(buffer, request.output_mode);
          const regionCount = viewFrames.length;
          for (const pixel of pixels) {
            const regionIndex = viewFrames[viewFrames[0].cursor % regionCount];
            const localIndex = Math.floor(viewFrames[0].cursor / regionCount);
            if (!regionIndex || localIndex >= regionIndex.pixels.length)
              throw new Error("Invalid parallel View sample count");
            regionIndex.pixels[localIndex] = pixel;
            viewFrames[0].cursor++;
          }
          if (onViewChunk) {
            dispatch(exposureViewSamplesReceived(pixels.length));
            onViewChunk();
          }
        } else {
          const values=decodeScanSamples(buffer, request.output_mode);
          if (feedbackLookup && liveBounds) {
            for (const value of values) {
              if (feedbackCursor >= feedbackLookup.coordinates.length)
                throw new Error("Exposure feedback exceeds its lattice positions");
              const coordinate = feedbackLookup.coordinates[feedbackCursor];
              if (isBlank?.(coordinate)) {
                spotChanges.current.skipCoordinate();
                feedbackCursor++;
                continue;
              }
              pendingChanges.push(spotChanges.current.observeCoordinate(coordinate, value));
              pendingPixels.push(feedbackLookup.pixels[feedbackCursor], value);
              feedbackCursor++;
            }
          }
          pendingSamples += values.length;
          sampleTimer ??= setTimeout(flush, 50);
        }
      });
      if (viewFrames?.length && viewFrames[0].cursor !== viewFrames[0].pixels.length * viewFrames.length)
        throw new Error("Parallel View ended with an incomplete frame");
      if (feedbackLookup && feedbackCursor !== feedbackLookup.coordinates.length)
        throw new Error("Exposure feedback ended before all lattice spots were received");
    } finally { flush(); }
  }

  async function checkAccount() {
    const controller = new AbortController();
    auth.current = controller;
    const account = await exposureJson(apiUrl("/api/admin/iobeam/auth/current-account"),
      {cache: "no-store", headers: scanAuthHeaders(), signal: controller.signal});
    if (!account?.ok) throw new Error(account?.error ?? "Account check failed.");
    if (account.session_expired) throw new Error(t("auth.sessionExpired"));
    if (!account.registered || !account.user?.is_active)
      throw new Error("Sign in with an active scan account to start exposure.");
    const role = Number(account.user.role);
    if (!Number.isFinite(role) || role < 1)
      throw new Error("Your account does not have permission to expose pattern lattices.");
    return controller.signal;
  }

  async function view() {
    const current = store.getState().exposure;
    if (current.guardPause || (cancelled.current && running.current) || viewPending.current || current.viewPhase === "scanning") return;
    if (running.current) {
      if (current.phase === "paused") {
        // The loop is waiting for Resume, so the beam is free for one frame.
        viewPending.current = true;
        dispatch(exposureViewChanged({phase: "queued"}));
        try { await runQueuedView(); }
        catch { resumeWaiter.current?.(); }
        return;
      }
      if (current.phase !== "running") return;
      viewPending.current = true;
      resumeAfterView.current = true;
      dispatch(exposureViewChanged({phase: "queued"}));
      return;
    }
    const release = claimWorkspaceRun(workspace, "exposure");
    if (!release) return;
    spotChanges.current.reset();
    diagnosticRun.current = {id: `milling-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`, segment: 0};
    running.current = true; cancelled.current = false; pendingStop.current = null; stopError.current = null;
    viewPending.current = true; resumeAfterView.current = false;
    dispatch(exposureViewChanged({phase: "queued"}));
    try {
      await checkAccount();
      await runQueuedView();
    } catch (error) {
      if (!cancelled.current) dispatch(exposureViewChanged({phase: "error",
        error: error instanceof Error ? error.message : String(error)}));
    } finally {
      await pendingStop.current;
      if (cancelled.current) dispatch(exposureViewChanged({phase: stopError.current ? "error" : "stopped",
        error: stopError.current ?? undefined}));
      socket.current?.close(); socket.current = null;
      auth.current = null; running.current = false; viewPending.current = false; resumeAfterView.current = false; release();
    }
  }

  async function runQueuedView(pauseForReview = false, reviewStepId?: string) {
    if (!viewPending.current || cancelled.current) return;
    viewPending.current = false;
    const pauseAfter = resumeAfterView.current;
    const exposurePhase = store.getState().exposure.phase;
    const alreadyPaused = exposurePhase === "paused";
    const holdResumeForView = pauseAfter || alreadyPaused ||
      (running.current && exposurePhase === "running");
    let viewCompleted = false;
    if (holdResumeForView) viewResumeLocked.current = true;
    try {
      const snapshot = store.getState();
      const activeNode = snapshot.exposure.progress.find(node => node.status === "current");
      if (pauseAfter && snapshot.exposure.phase === "running" && activeNode)
        dispatch(exposurePaused(activeNode.id));
      dispatch(exposureViewChanged({phase: "scanning"}));
      dispatch(clearExposureViewFrames());
      const settings = snapshot.scan.raster;
      const resolution = settings.resolution;
      const simulated = !scansUseHardware(snapshot.status.defaults?.is_production, snapshot.status.sessionSimulation);
      const regions = exposureViewScanRegions(snapshot.processing.specs, snapshot.processing.instances, snapshot.scan.roi);
      if (!regions.regions.length) throw new Error("Draw at least one enabled pattern ROI before requesting View.");
      // Display a square window sized from the pattern ROI and zoom. Scan its
      // centered zoom crop, then enlarge those samples across the display window.
      const displayBounds = squareExposureViewRegions(regions.regions,
        snapshot.exposure.viewZoom, snapshot.scan.roi);
      const scanBounds = effectiveScanRegions(displayBounds, snapshot.exposure.viewZoom, snapshot.scan.roi)
        .filter((bounds): bounds is NonNullable<typeof bounds> => bounds !== null);
      if (!scanBounds.length) throw new Error("The selected pattern ROIs do not intersect the scan field.");
      dispatch(exposureViewExpectedSamples(resolution * resolution * scanBounds.length));
      const request: RasterRequest = {
        resolution, dwell: settings.dwell,
        latency_bytes: simulated ? Math.max(settings.latency_bytes, 65536 * Math.max(1, settings.dwell)) : settings.latency_bytes,
        frame_blank: settings.frame_blank, cookie: settings.cookie,
        adc_valid: settings.adc_valid, do_validate: false, output_mode: "SixteenBit",
        continuous: false, roi: null, parallel_rois: null, preview: true, exposure_view: true,
        ...(snapshot.status.sessionSimulation ? {simulation: snapshot.status.sessionSimulation} : {}),
      };
      const regionRequests = await Promise.all(scanBounds.map(bounds => rasterRequestWithBitmapSelection(request,
        {...snapshot.scan.roi, selection: bounds, scan_zoom: 1},
        {isProduction: snapshot.status.defaults?.is_production !== false,
          allowBitmapSimulation: simulated})));
      if (cancelled.current) return;
      const parallelRequest = combineRasterRegions(regionRequests);
      const frames = scanBounds.map(() => ({pixels: new Uint16Array(resolution * resolution), cursor: 0}));
      // Production exposure sessions multiplex raster View frames on the
      // session that owns the beam. Standalone raster streams are used only
      // when the backend has no persistent exposure session.
      const exposureSession = socket.current?.persistent ? socket.current : null;
      const viewStream = exposureSession ?? new ExposureStream(false, undefined,
        Number(snapshot.status.defaults?.adc?.adcHalfPeriod ?? 3));
      if (!exposureSession) viewSocket.current = viewStream;
      try {
        const prepared = await prepareScanAssets(parallelRequest,
          {signal: auth.current?.signal, timeoutMs: 15_000});
        if (cancelled.current) return;
        await runRequest(prepared, frames, undefined, viewStream, () => {
          frames.forEach((frame, index) => dispatch(appendExposureViewFrame({
            key: regions.keys[index] ?? `roi-${index + 1}`,
            bounds: displayBounds[index], resolution, pixels: frame.pixels.slice(),
          })));
        });
      } finally {
        if (!exposureSession) {
          viewStream.close();
          if (viewSocket.current === viewStream) viewSocket.current = null;
        }
      }
      if (cancelled.current) return;
      frames.forEach((frame, index) => dispatch(appendExposureViewFrame({
        key: regions.keys[index] ?? `roi-${index + 1}`, bounds: displayBounds[index],
        resolution, pixels: frame.pixels,
      })));
      // Wait only after the raster stream has sent done and all View frames
      // have been committed. Keep the View phase active so Resume stays locked
      // and the exposure canvas cannot return before the full hold elapses.
      if (!pauseForReview && holdResumeForView && store.getState().exposure.viewPauseSeconds > 0 && !cancelled.current)
        await new Promise<void>(resolve => window.setTimeout(
          resolve, store.getState().exposure.viewPauseSeconds * 1_000));
      viewCompleted = true;
    } catch (error) {
      if (!cancelled.current) dispatch(exposureViewChanged({phase: "error",
        error: error instanceof Error ? error.message : String(error)}));
      if (socket.current?.failed) throw error;
    } finally {
      if (pauseAfter) {
        resumeAfterView.current = false;
      }
      if (pauseAfter) {
        if (!cancelled.current && store.getState().exposure.phase === "paused") {
          dispatch(exposureResumed());
          resumeWaiter.current?.();
        }
      }
      viewResumeLocked.current = false;
      if (viewCompleted) dispatch(exposureViewChanged({phase: "completed"}));
    }
    if (pauseForReview && viewCompleted && !cancelled.current)
      await waitForResume(reviewStepId ?? "view");
  }

  async function start({ registerMilling = false } = {}) {
    if (running.current) return;
    const snapshot = store.getState();
    const repeatCount = Number.isSafeInteger(snapshot.exposure.repeat)
      ? Math.min(1000, Math.max(1, snapshot.exposure.repeat)) : 1;
    const milling = snapshot.exposure.mode === "milling";
    const advancedMilling = milling && registerMilling;
    // Switched off: mill at the drawn coordinates, without reference capture or matching.
    const driftCompensation = advancedMilling && snapshot.exposure.millingImageRecognition;
    const simulationConfigured = snapshot.status.defaults?.is_production === false;
    const activePattern = snapshot.processing.activeKey;
    const selected = activePattern && snapshot.processing.instances[activePattern]?.enabled
      ? activePattern
      : snapshot.processing.specs.find(spec => snapshot.processing.instances[spec.key]?.enabled && snapshot.processing.instances[spec.key]?.roi)?.key ?? null;
    // The test pattern replays PNGs independently of live milling capture.
    const simulationStopPass = simulationProfileStopPass(snapshot, selected);
    const productionMillingStopPass = profileMillingStopPass(snapshot, selected);
    const stopPass = simulationStopPass ?? productionMillingStopPass;
    const selectedSpec = snapshot.processing.specs.find(spec => spec.key === selected);
    const createProfile = shouldCreateProfile(milling, snapshot.exposure.profileCreation, selectedSpec?.model);
    const replayPattern = profileReplayPatternKey(snapshot, advancedMilling);
    const profilePattern = replayPattern ?? (createProfile ? selected : null);
    const profileKey = profilePattern
      ? profileSeriesKey(profilePattern, profileTechnologyNode(snapshot.processing.instances[profilePattern])) : null;
    const profileEquipment = selectedEquipmentId(), profileRegion = selectedEquipmentRegion();
    const profileNode = profilePattern ? profileTechnologyNode(snapshot.processing.instances[profilePattern]) : null;
    // Gray layer profile gate (IsProduction === false only): with Create profile on and a saved profile
    // for the selected Tech node, Start tracks detected layer transitions.
    // Replay runs on the Profile card it draws into; live exposure on the selected pattern.
    const gatePattern = replayPattern ?? selected;
    const gateNode = gatePattern ? profileTechnologyNode(snapshot.processing.instances[gatePattern]) : null;
    const guardEnabled = snapshot.exposure.profileGuardEnabled;
    const gateKey = guardEnabled && gatePattern && profileExposureGateApplies({
      isProduction: snapshot.status.defaults?.is_production, profileSwitchOn: snapshot.exposure.profileCreation,
      model: snapshot.processing.specs.find(spec => spec.key === gatePattern)?.model, technologyNode: gateNode,
    }) ? profileSeriesKey(gatePattern, gateNode) : null;
    const recoverLiveView = snapshot.exposure.phase === "error";
    const release = claimWorkspaceRun(workspace, "exposure");
    if (!release) return;
    // PATTERNS owns one beam session across all passes, captures and views.
    // A PNG replay has no scan stream. Standalone View never enters start().
    patternBeamRun.current = replayPattern ? undefined : profileUuid();
    running.current = true; cancelled.current = false; pendingStop.current = null; stopError.current = null;
    viewPending.current = false; resumeAfterView.current = false;
    simulationOnly.current = simulationStopPass !== undefined;
    dispatch(exposurePreparing());
    if (profileKey) dispatch(setProfileExpanded(profilePattern));
    if (driftCompensation && !replayPattern) dispatch(millingProgressStarted());
    dispatch(clearExposureViewFrames());
    let profileAnalyzer: ReturnType<typeof createProfileAnalyzer> = null;
    let profileAnalysisQueue = Promise.resolve();
    let profileSnapshotError: string | null = null;
    let profileStarted = false;
    const fixtureRecent: Array<{sample: ProfileSample; metalOnset: boolean}> = [];
    const persistedFixtureFrames = new Set<string>();
    const metalRatio = weakestMetalRatio(snapshot.processing.materials) ?? DEFAULT_METAL_RATIO;
    let runId = "";
    let guard:ReturnType<typeof createProfileGuard> | undefined;
    let capturedPixels:Uint16Array | undefined;
    const beginGuard = () => {
      if (!profileKey) return;
      runId = profileUuid();
      if (!guardEnabled) return;
      const prior = store.getState().exposure.profileGates[profileKey]?.detection;
      guard = createProfileGuard(guardSettings(profileKey), metalRatio, prior);
      dispatch(guardUpdated({key:profileKey,report:guard.snapshot()}));
    };
    async function checkGuard(done:boolean, signal:AbortSignal) {
      if (!guard || !profileKey || cancelled.current) return;
      const sample = store.getState().exposure.profileSeries[profileKey]?.samples.at(-1);
      if (!sample) throw new Error("Profile measurement missing.");
      const report = guard.observe(sample,capturedPixels);
      let thumbnail:string|undefined;
      if (capturedPixels) {
        const n = Math.sqrt(capturedPixels.length);
        let bytes = "";
        for (let y=0;y<48;y++) for (let x=0;x<48;x++)
          bytes += String.fromCharCode(scaleScanSample(capturedPixels[Math.floor(y*n/48)*n + Math.floor(x*n/48)]));
        thumbnail = btoa(bytes);
      }
      capturedPixels = undefined;
      dispatch(guardUpdated({key:profileKey, report, thumbnail}));
      if (report.reason) throw new Error(t("processing.guard.image"));
      if (done || !report.config.enabled || report.since < report.limit) return;
      // End the current beam session before offering Continue. Stop during
      // review leaves it released. PNG replay never owns a beam session.
      const resumeBeam = Boolean(patternBeamRun.current);
      await releasePatternBeam();
      signal.throwIfAborted();
      dispatch(guardPaused(profileKey));
      await new Promise<void>(resolve => {
        const check = () => {
          if (!signal.aborted && store.getState().exposure.guardPause === profileKey) return;
          unsubscribe(); signal.removeEventListener("abort",check); resolve();
        };
        const unsubscribe = store.subscribe(check);
        signal.addEventListener("abort",check,{once:true});
        check();
      });
      signal.throwIfAborted();
      const state = store.getState().exposure;
      if (state.phase !== "running") throw new Error("Profile review interrupted.");
      dispatch(guardUpdated({key:profileKey, report:guard.extend(state.guardChoice)}));
      if (resumeBeam) patternBeamRun.current = profileUuid();
    }
    let previousFixtureMetal: boolean | null = null;
    const adaptive = profileCreationActive(snapshot) && snapshot.exposure.profileGrayFilter && profilePattern === selected;
    let filter = adaptive && createProfile && !replayPattern
      ? createMillingGrayFilter(metalRatio) : null;
    let prior: {pass:number; direction:number}[] = [];
    let lastAdvice: Advice | undefined;
    const film = createGrayLevelFilm(metalRatio);
    function appendFilmFrame(source: Parameters<typeof film>[0], pass: number) {
      const preview = film(source, pass);
      if (preview) dispatch(profileFilterPreviewed(preview));
    }
    let previousMode: "skip" | "sputt" | "open" = "open";
    async function review(decision: ProfileFilterDecision, pass: number, signal: AbortSignal) {
      const mode = decision.action.mode;
      const transition = mode !== "open" || previousMode !== "open";
      previousMode = mode;
      if (!transition || !store.getState().exposure.profileTraining || !profileSimulation(store.getState())) return;
      signal.throwIfAborted();
      const resumeBeam = Boolean(patternBeamRun.current);
      await releasePatternBeam();
      signal.throwIfAborted();
      dispatch(reviewProfilePass(pass));
      await new Promise<void>(resolve => {
        const check = () => {
          const state = store.getState();
          if (!signal.aborted && state.exposure.reviewPass === pass && profileSimulation(state)) return;
          unsubscribe();
          signal.removeEventListener("abort", check);
          resolve();
        };
        const unsubscribe = store.subscribe(check);
        signal.addEventListener("abort", check, {once: true});
        check();
      });
      signal.throwIfAborted();
      if (!profileSimulation(store.getState())) throw new Error(t("processing.customPatterns.profileModeChanged"));
      if (resumeBeam) patternBeamRun.current = profileUuid();
      dispatch(exposureResumed());
    }
    const recordFixtureSample = (sample: ProfileSample) => {
      if (!profileKey || !profilePattern) return;
      dispatch(profileSampleRecorded({key: profileKey, sample}));
      const metal = profileMetalContrast(sample, metalRatio);
      const metalOnset = metal?.metalLike === true && previousFixtureMetal === false;
      if (metal) previousFixtureMetal = metal.metalLike;
      fixtureRecent.push({sample, metalOnset});
      if (fixtureRecent.length > 5) fixtureRecent.shift();
      for (const index of profileSnapshotCandidateIndices(fixtureRecent.map(item => item.sample), fixtureRecent.map(item => item.metalOnset))) {
        const frame = fixtureRecent[index].sample;
        const position = "replayIndex" in frame ? frame.replayIndex : frame.pass;
        const key = `${"replayIndex" in frame ? "frame" : "pass"}:${position}`;
        if (persistedFixtureFrames.has(key)) continue;
        persistedFixtureFrames.add(key);
        const fixture = "replayIndex" in frame
          ? {name: frame.image, data: frame.imageData, width: frame.imageWidth, height: frame.imageHeight} : frame.fixtureImage;
        if (!fixture?.data || !fixture.width || !fixture.height) {
          profileSnapshotError = `Fixture image was unavailable for ${key}.`;
          continue;
        }
        const capture = {id: crypto.randomUUID(), source: "fixture" as const, fixtureName: fixture.name,
          image: fixture.data, width: fixture.width, height: fixture.height, bounds: null};
        profileAnalysisQueue = profileAnalysisQueue.then(async () => {
          try {
            const response = await fetch(apiUrl("/api/processing/profile-history/snapshots"), {
              method: "POST", headers: {"Content-Type": "application/json", ...scanAuthHeaders()}, signal: AbortSignal.timeout(15_000),
              body: JSON.stringify({id: capture.id, equipmentId: profileEquipment, region: profileRegion,
                technologyNode: profileNode, patternKey: profilePattern, pass: position, snapshot: capture}),
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            if ("replayIndex" in frame) dispatch(profileSnapshotAttached({key: profileKey, replayIndex: frame.replayIndex, snapshot: capture}));
            else dispatch(profileSnapshotAttached({key: profileKey, pass: frame.pass, snapshot: capture}));
          } catch (error) { profileSnapshotError = error instanceof Error ? error.message : String(error); }
        });
      }
    };
    let profileCaptureTotalMs = 0, profileCaptureCount = 0;
    let failure: string | null = null;
    // PNG replay and exposure without profile capture bypass the virtual specimen.
    const endpointConfig = createProfile && !replayPattern ? snapshot.exposure.simulationEndpoint
      : {...snapshot.exposure.simulationEndpoint, enabled: false};
    let endpointState: SimulationEndpointState = {confirmedPass: null, result: "tracking"};
    let virtualSpecimen: Awaited<ReturnType<typeof loadVirtualProfileSpecimen>> | null = null;
    if (endpointConfig.enabled) dispatch(simulationEndpointStatus("Preparing simulation endpoint…"));
    try {
      // A saved layer profile belongs to the Tech node, even when another pattern recorded it.
      // Reuse the scoped card report or resolve the binding directly when the card is closed.
      if (!createProfile && !replayPattern && selected) {
        const hardwareMilling = milling && scansUseHardware(snapshot.status.defaults?.is_production, snapshot.status.sessionSimulation);
        const key = profileSeriesKey(selected, gateNode, profileRegion, profileEquipment);
        const gate = snapshot.exposure.profileGates[key];
        const scope = new URLSearchParams({equipmentId:String(profileEquipment), region:profileRegion ?? "", technologyNode:gateNode ?? ""});
        let referenceSamples = cachedProfileSamples(apiUrl("/api/processing/profile-history?" + scope));
        let bound = gate?.status === "available";
        let requested = snapshot.exposure.recessLocks[key] || gate?.recessEnabled;
        if (!bound && (snapshot.exposure.profileGrayFilter || (hardwareMilling && !requested)) &&
            profileEquipment && profileRegion && gateNode) {
          const query = new URLSearchParams({equipmentId: String(profileEquipment), region: profileRegion, technologyNode: gateNode});
          const saved = await loadSavedProfile({endpoint: apiUrl("/api/processing/profile-history?" + query),
            headers: scanAuthHeaders()}, AbortSignal.timeout(10000), {force: true});
          if (cancelled.current) return;
          bound = !!saved?.samples.length;
          referenceSamples = saved?.samples ?? [];
          requested ||= saved?.recess?.enabled && (!saved.patternKey || saved.patternKey === selected);
        }
        prior = shadowBoundaries(referenceSamples).map(b => ({pass:b.pass,
          direction:Math.sign(referenceSamples[b.index].contrastJump ?? 0)}));
        if (hardwareMilling && requested) throw new Error(t("processing.customPatterns.recessLocked"));
        if (bound && snapshot.exposure.profileGrayFilter) filter = createMillingGrayFilter(metalRatio);
        if (!filter && gate?.grayFiltered && productionMillingStopPass !== undefined)
          throw new Error(t("processing.profileCreation.grayTarget"));
      }
      if ((createProfile || replayPattern) && (!profileEquipment || !profileRegion || !profileNode))
        throw new Error("Select equipment, region, and a technology node before creating a profile.");
      if (gatePattern && gateKey) {
        // The Profile card owns the table rows and the saved-profile lookup; open it and wait for its report.
        dispatch(setProfileExpanded(gatePattern));
        const deadline = Date.now() + PROFILE_GATE_WAIT_MS;
        const gateState = () => store.getState().exposure.profileGates[gateKey];
        while (!cancelled.current && Date.now() < deadline && (gateState()?.status ?? "loading") === "loading")
          await new Promise(resolve => window.setTimeout(resolve, PROFILE_GATE_POLL_MS));
        if (cancelled.current) return;
        const decision = profileExposureGateDecision(gateState());
        if (decision.kind === "bail") throw new Error(t("processing.customPatterns.profileGateUnverified"));
        if (decision.kind === "highlight") dispatch(profileHighlightSet({key: gateKey, transitions: decision.transitions}));
      }
      let capabilities: ServerDefaults | undefined;
      const signal = await checkAccount();
      if (cancelled.current) return;
      // A cached simulation mode must never authorize a profile stop against
      // a reconfigured instrument. Local config fallback cannot verify a live service.
      if (stopPass !== undefined) {
        const live = await exposureJson(apiUrl("/api/defaults"), {cache: "no-store", headers: scanAuthHeaders(), signal});
        if (cancelled.current) return;
        if (simulationStopPass !== undefined) {
          if (live?.is_production !== false || live.simulation_only_guard !== true || live.defaults_source === "local-config" || live.service_error ||
              scansUseHardware(live.is_production, snapshot.status.sessionSimulation))
            throw new Error(t("processing.customPatterns.profileModeChanged"));
        } else if (live?.is_production !== true || live.defaults_source === "local-config" || live.service_error ||
            snapshot.status.defaults?.is_production !== true || !scansUseHardware(live.is_production, snapshot.status.sessionSimulation)) {
          throw new Error(t("processing.customPatterns.profileModeChanged"));
        }
      }
      if (filter && endpointConfig.enabled)
        throw new Error(t("processing.profileCreation.grayRequiresLive"));
      if (advancedMilling || filter) {
        capabilities = await exposureJson(apiUrl("/api/defaults"), {cache: "no-store",
          headers: scanAuthHeaders(), signal}) as ServerDefaults;
        if (cancelled.current) return;
        if (filter && !grayFilterSupported(capabilities, snapshot.status.defaults?.is_production))
          throw new Error(t("processing.profileCreation.grayUnsupported"));
        if (filter && !scansUseHardware(capabilities.is_production, snapshot.status.sessionSimulation))
          simulationOnly.current = true;
        if ((capabilities.is_production === false) !== simulationConfigured) {
          dispatch(previewConfigDefaults({is_production: capabilities.is_production}));
          throw new Error(t("processing.customPatterns.profileModeChanged"));
        }
        if (replayPattern && profileKey) {
          dispatch(profileRunStarted({key: profileKey, patternKey: replayPattern}));
          dispatch(exposurePrepared([]));
          const replayFilter = adaptive ? createMillingGrayFilter(metalRatio) : null;
          beginGuard();
          await replayProfileImages(signal, async (sample, gray, width, height, final) => {
            recordFixtureSample(sample);
            await checkGuard(final, signal);
            if (!replayFilter || !("replayIndex" in sample)) return;
            // Replay has no lattice. Sample the image at normalized ROI coordinates for review only.
            const n = Math.min(256, Math.max(width, height));
            const pixels = new Uint16Array(n * n);
            for (let y = 0; y < n; y++) for (let x = 0; x < n; x++)
              pixels[y*n+x] = Math.round(gray[Math.floor(y*height/n)*width + Math.floor(x*width/n)] * 65532 / 255);
            replayFilter.observe({sample, pixels, resolution: n, roi: {x_start:0,y_start:0,x_end:16383,y_end:16383},
              strip: {left:0,right:1}, frame: null});
            const decision = replayFilter.take();
            const pass = sample.replayIndex + 1;
            if (!decision) throw new Error(t("processing.profileCreation.grayMissing", {pass}));
            appendFilmFrame({kind: "profile", preview: {...decision.preview, replay: sample.imageData, bounds: undefined}}, pass);
            await review(decision, pass, signal);
          }, repeatCount);
          await profileAnalysisQueue;
          if (profileSnapshotError) throw new Error(`Could not persist the fixture snapshot: ${profileSnapshotError}`);
          return;
        }
      }
      if (endpointConfig.enabled) {
        if (!simulationConfigured || scansUseHardware(snapshot.status.defaults?.is_production, snapshot.status.sessionSimulation) ||
            !profileTestEnabled(snapshot.settings.draft ?? snapshot.settings.source, snapshot.status.defaults?.is_production) ||
            !createProfile || !profileKey || replayPattern)
          throw new Error("Simulation endpoint requires simulation, Enable profile test, and a milling pattern with Create profile.");
        virtualSpecimen = await loadVirtualProfileSpecimen(signal);
        if (endpointConfig.targetFrame > virtualSpecimen.count) throw new Error("Target frame is outside the virtual specimen.");
        dispatch(simulationEndpointStatus("Simulation endpoint tracking gray boundary."));
      }
      const referenceSelection = snapshot.exposure.millingReferenceSelection;
      const field = snapshot.scan.roi;
      const limitUm = snapshot.exposure.millingDriftLimitUm;
      const selectedRoi = selected ? snapshot.processing.instances[selected]?.roi : null;
      const registrationBounds = driftCompensation && selectedRoi
        ? millingRegistrationBounds(selectedRoi, field, limitUm) : null;
      if (driftCompensation && !registrationBounds) throw new Error(t("processing.advanced.geometryError", {limit: limitUm}));
      let captureProfile: ((pass: number, estimatedDepthNM: number | null, correction?: [number, number], cumulativeDose?: number | null) => Promise<void>) | undefined;
      if (selectedRoi && selected && (profileKey || filter)) {
        const patternBoundsForCapture = registrationBounds ?? patternBounds(selectedRoi);
        const margin = (patternBoundsForCapture.x_end - patternBoundsForCapture.x_start) / 4;
        const bounds = {...patternBoundsForCapture,
          x_start: Math.max(Math.min(field.x_origin, field.x_end), patternBoundsForCapture.x_start - margin),
          x_end: Math.min(Math.max(field.x_origin, field.x_end), patternBoundsForCapture.x_end + margin)};
        const requested = worldSelectionToDacROI(bounds, field);
        const pattern = worldSelectionToDacROI(patternBoundsForCapture, field);
        const roi = profileCaptureRoi(requested, pattern, field, registrationBounds ? limitUm : 0);
        if (!roi) throw new Error(t("processing.advanced.geometryError", {limit: limitUm}));
        const span = Math.max(1, roi.x_end - roi.x_start);
        const strip = {left: (pattern.x_start - roi.x_start) / span, right: (pattern.x_end - roi.x_start) / span};
        const settings = snapshot.scan.raster;
        // Layer profiling compares regional medians, so a 256² image at short
        // dwell retains many samples per region while avoiding a full scan-rate
        // raster after every exposure pass. Milling and drift settings are unchanged.
        const resolution = Math.min(settings.resolution, PROFILE_CAPTURE_MAX_RESOLUTION);
        const profileDwell = Math.min(settings.dwell, PROFILE_CAPTURE_MAX_DWELL);
        const simulated = !scansUseHardware(snapshot.status.defaults?.is_production, snapshot.status.sessionSimulation);
        const base: RasterRequest = {
          resolution, dwell: profileDwell,
          latency_bytes: simulated ? Math.max(settings.latency_bytes, 65536 * Math.max(1, profileDwell)) : settings.latency_bytes,
          frame_blank: settings.frame_blank, cookie: settings.cookie, adc_valid: settings.adc_valid,
          do_validate: false, output_mode: "SixteenBit", continuous: false, preview: true, exposure_view: true, roi,
          ...(snapshot.status.sessionSimulation ? {simulation: snapshot.status.sessionSimulation} : {}),
        };
        const source = simulated ? await rasterRequestWithBitmapSelection(base, {...field, selection: null},
          {isProduction: false, allowBitmapSimulation: true}) : base;
        const raster = await prepareScanAssets(source, {signal: auth.current?.signal});
        dispatch(millingProgressUpdated({profileCaptureMs: estimateRevC3ScanTiming(resolution, profileDwell,
          Number(snapshot.status.defaults?.adc?.adcHalfPeriod ?? 3)).frameSeconds * 1000}));
        const comparison = new ProfileComparison(scaleScanSample);
        let previousMetal: boolean | null = null;
        const recent: Array<{sample: ProfileSample; capture: LiveViewCapture | null; metalOnset: boolean}> = [];
        const persistedPasses = new Set<number>();
        profileAnalyzer = createProfileAnalyzer();
        // IsProduction=true keeps every scheduled capture and stops the run when the dataset has holes.
        const production = snapshot.status.defaults?.is_production === true;

        const countMiss = createProfileMissCounter();
        const writeProfileData = async (dataset: "frames" | "snapshots", pass: number, body: Record<string, unknown>) => {
          const response = await fetch(apiUrl(`/api/processing/profile-history/${dataset}`), {
            method: "POST", headers: {"Content-Type": "application/json", ...scanAuthHeaders()},
            signal: AbortSignal.timeout(15_000),
            body: JSON.stringify({...body, equipmentId: profileEquipment, region: profileRegion,
              technologyNode: profileNode, patternKey: profilePattern, pass}),
          });
          if (!response.ok) {
            const reply = await response.json().catch(() => null);
            throw new Error(reply?.error ? `HTTP ${response.status}: ${reply.error}` : `HTTP ${response.status}`);
          }
        };
        const writeAbort = (pass: number, error: unknown) => {
          const detail = error instanceof Error ? error.message : String(error);
          return new ProfileRunAbort(t("processing.profileFailure.writeError", {pass, error: detail}),
            {kind: "write", runId, pass, detail});
        };
        /** Store the capture, plot it, then apply the consecutive-miss limit. Production only. */
        const keepCapture = async (sample: ProfileSample & {pass: number}, stored: {pixels: Uint16Array;
          bounds: typeof bounds; liveview: LiveViewCapture | null} | null,
          problem: {reason: ProfileMissReason; detail?: string} | null) => {
          if (!profileKey) return;
          let kept: ProfileSample = sample;
          try {
            if (stored) {
              const id = profileUuid();
              await writeProfileData("frames", sample.pass, {id, runId, width: resolution, height: resolution,
                raster: encodeProfileRaster(stored.pixels), bounds: stored.bounds, liveview: stored.liveview});
              kept = {...sample, frame: {id, runId}};
            }
          } catch (error) {
            throw writeAbort(sample.pass, error);
          } finally {
            dispatch(profileSampleRecorded({key: profileKey, sample: kept}));
          }
          const misses = countMiss(sample.pass, problem ??
            (sample.alignmentUnavailable || sample.grayLevel === null ? {reason: "noMeasurement"} : null));
          if (misses) throw new ProfileRunAbort(
            t("processing.profileFailure.missError", {count: misses.length, pass: sample.pass}),
            {kind: "misses", runId, misses});
        };
        captureProfile = async (pass, estimatedDepthNM, correction = [0, 0], cumulativeDose = null) => {
          // Consume a decision for exactly one pass. A missed capture must
          // never reuse a previous mask or fall back to an unfiltered pass.
          capturedPixels = undefined;
          filter?.discard();
          const [dx, dy] = correction;
          const shiftedRoi = {x_start: roi.x_start + dx, x_end: roi.x_end + dx,
            y_start: roi.y_start + dy, y_end: roi.y_end + dy};
          // Keep the sampling footprint and scale fixed in sample coordinates.
          if (shiftedRoi.x_start < 0 || shiftedRoi.x_end > DAC_MAX || shiftedRoi.y_start < 0 || shiftedRoi.y_end > DAC_MAX) {
            console.warn("[profile] Capture outside DAC range", {
              pass, correctionDac: [dx, dy], originalRoi: roi, shiftedRoi, dacMax: DAC_MAX,
            });
            if (!profileKey) throw new Error(t("processing.profileCreation.grayMissing", {pass}));
            const gap = profileAnalyzer ? profileAnalyzer.alignmentGap() : Promise.resolve(comparison.alignmentGap());
            profileAnalysisQueue = profileAnalysisQueue.then(async () => {
              const sample = {pass, estimatedDepthNM, cumulativeDose, ...await gap,
                ...(filter?.applied ? {grayFilter: filter.applied} : {})};
              recent.push({sample, capture: null, metalOnset: false});
              if (recent.length > 5) recent.shift();
              if (production) await keepCapture(sample, null, {reason: "outsideRange"});
              else dispatch(profileSampleRecorded({key: profileKey, sample}));
            });
            if (production || filter || guard) await profileAnalysisQueue;
            if (filter) throw new Error(t("processing.profileCreation.grayMissing", {pass}));
            return;
          }
          const liveFrame = store.getState().image.millingFrame;
          const liveCapture = profileKey && pass > 0 && liveFrame?.passComplete && liveFrame.key.startsWith(`${selected}:`)
            ? await requestLiveViewCapture(workspace, liveFrame.key, liveFrame.revision) : null;
          if (cancelled.current) return;
          const frame = {pixels: new Uint16Array(resolution ** 2), cursor: 0};
          dispatch(millingProgressUpdated({profileCaptureStartedAt: Date.now()}));
          if (advancedMilling) {
            dispatch(exposureViewChanged({phase: "scanning"}));
            dispatch(exposureViewExpectedSamples(frame.pixels.length));
          }
          const captureStarted = performance.now();
          try {
            await runRequest({...raster, roi: shiftedRoi}, [frame]);
          } catch (error) {
            // A dead exposure session cannot carry another pass, so that failure still ends the run.
            if (!cancelled.current && (!production || filter || socket.current?.failed)) guard?.imageFailure("capture");
            if (!profileKey || !production || cancelled.current || socket.current?.failed) throw error;
            const detail = error instanceof Error ? error.message : String(error);
            console.warn("[profile] Capture failed", {pass, detail});
            dispatch(millingProgressUpdated({profileCaptureStartedAt: undefined}));
            if (advancedMilling) dispatch(exposureViewChanged({phase: "completed"}));
            profileAnalysisQueue = profileAnalysisQueue.then(async () => {
              const gap = profileAnalyzer ? await profileAnalyzer.alignmentGap() : comparison.alignmentGap();
              const sample = {pass, estimatedDepthNM, cumulativeDose, ...gap,
                ...(filter?.applied ? {grayFilter: filter.applied} : {})};
              recent.push({sample, capture: null, metalOnset: false});
              if (recent.length > 5) recent.shift();
              await keepCapture(sample, null, {reason: "captureFailed", detail});
            });
            await profileAnalysisQueue;
            if (filter) throw new Error(t("processing.profileCreation.grayMissing", {pass}));
            return;
          }
          const captureMs = performance.now() - captureStarted;
          profileCaptureTotalMs += captureMs;
          profileCaptureCount++;
          dispatch(millingProgressUpdated({profileCaptureStartedAt: undefined,
            profileCaptureMs: profileCaptureTotalMs / profileCaptureCount}));
          if (cancelled.current) return;
          const [wx, wy] = correction[0] || correction[1] ? millingDriftUM(correction, field) : [0, 0];
          const capturedBounds = {x_start: bounds.x_start + wx, x_end: bounds.x_end + wx,
            y_start: bounds.y_start + wy, y_end: bounds.y_end + wy};
          if (advancedMilling) {
            dispatch(exposureViewSamplesReceived(frame.pixels.length));
            dispatch(appendExposureViewFrame({key: selected, pass, resolution, pixels: frame.pixels,
              bounds: capturedBounds}));
            dispatch(exposureViewChanged({phase: "completed"}));
          }
          if (guard) capturedPixels = frame.pixels;
          const record = profileAnalyzer
            ? profileAnalyzer.measure(frame.pixels, resolution, resolution, strip)
            : Promise.resolve(comparison.measure(frame.pixels, resolution, resolution, strip));
          // Handled when the queue reaches it.
          record.catch(() => {});
          profileAnalysisQueue = profileAnalysisQueue.then(async () => {
            let measurement: Awaited<typeof record>;
            let problem: {reason: ProfileMissReason; detail?: string} | null = null;
            try { measurement = await record; }
            catch (error) {
              if (!production) throw error;
              problem = {reason: "analysisFailed", detail: error instanceof Error ? error.message : String(error)};
              // A crashed worker never answers again; a new one also drops the stale comparison baseline.
              profileAnalyzer?.terminate();
              profileAnalyzer = createProfileAnalyzer();
              measurement = comparison.alignmentGap();
            }
            const sample = {pass, estimatedDepthNM, cumulativeDose, ...measurement,
              ...(filter?.applied ? {grayFilter: filter.applied} : {})};
            // Regular runs consume live measurements without changing the saved or draft profile.
            if (profileKey) {
              const metal = profileMetalContrast(sample, metalRatio);
              const onset = metal?.metalLike === true && previousMetal === false;
              if (metal) previousMetal = metal.metalLike;
              recent.push({sample, capture: liveCapture, metalOnset: onset});
              if (recent.length > 5) recent.shift();
              if (production) await keepCapture(sample, {pixels: frame.pixels, bounds: capturedBounds,
                liveview: liveCapture}, problem);
              else dispatch(profileSampleRecorded({key: profileKey, sample}));
            }
            if (filter && !createProfile) {
              lastAdvice = advise(prior, sample, pass, lastAdvice);
              dispatch(recordShadow(lastAdvice));
            }
            if (filter) {
              const completed = pass > 0 && liveFrame?.key.startsWith(selected + ":") ? liveFrame : null;
              if (!sample.structure || sample.alignmentUnavailable || sample.grayLevel === null) {
                guard?.imageFailure("measurement");
                throw new Error(t("processing.profileCreation.grayMissing", {pass}));
              }
              filter.observe({sample, pixels: frame.pixels, resolution, roi, strip, frame: completed,
                replay: liveCapture?.image});
            }
            if (!profileKey) return;
            const measurements = recent.map(item => item.sample);
            for (const index of profileSnapshotCandidateIndices(measurements, recent.map(item => item.metalOnset))) {
              const item = recent[index];
              if (!("pass" in item.sample) || persistedPasses.has(item.sample.pass)) continue;
              persistedPasses.add(item.sample.pass);
              if (!item.capture) {
                // Production already holds this pass's raster; LiveView is optional there.
                if (production) continue;
                profileSnapshotError = `LiveView was unavailable for transition pass ${item.sample.pass}.`;
                continue;
              }
              const capture = {id: crypto.randomUUID(), source: "liveview" as const, ...item.capture};
              try {
                await writeProfileData("snapshots", item.sample.pass, {id: capture.id, snapshot: capture});
                // Production samples reference stored frames, so no image goes into the profile JSON.
                if (!production) dispatch(profileSnapshotAttached({key: profileKey, pass: item.sample.pass, snapshot: capture}));
              } catch (error) {
                if (production) throw writeAbort(item.sample.pass, error);
                profileSnapshotError = error instanceof Error ? error.message : String(error);
              }
            }
          });
          if (production || filter || guard) await profileAnalysisQueue;
        };
      }
      if (cancelled.current) return;
      await hydrateHistory();
      if (!snapshot.status.defaults) throw new Error("Service defaults are unavailable.");
      const registrationResolution = millingRegistrationSelection(
        millingRegistrationOptions(snapshot.status.defaults), snapshot.exposure.millingRegistrationResolution);
      const cellRanges = capabilities ? capabilities.exposure_cell_ranges === true :
        snapshot.status.defaults.exposure_cell_ranges ?? (await exposureJson(apiUrl("/api/defaults"), {
          cache: "no-store", headers: scanAuthHeaders(), signal: auth.current?.signal,
        })).exposure_cell_ranges === true;
      if (cancelled.current) return;
      if (driftCompensation && capabilities) {
        const options = millingRegistrationOptions(capabilities);
        if (!options.length) throw new Error(t("processing.advanced.serviceError"));
        if (registrationResolution === undefined || !options.includes(registrationResolution))
          throw new Error(t("processing.advanced.resolutionUnavailable"));
      }
      const patterns = {...snapshot.processing, instances: Object.fromEntries(Object.entries(snapshot.processing.instances).map(([key,instance]) => [key,{...instance,enabled:key===selected && instance.enabled && instance.roi!==null}]))};
      const plannedEntries = prepareExposureSequence(patterns, snapshot.scan.roi, snapshot.status.defaults.is_production === false,
        Number(snapshot.status.defaults.adc?.adcHalfPeriod ?? 3));
      // A single repeatedly exposed footprint has one nominal cumulative
      // depth. Sequenced footprints can remove different amounts by position.
      const profileExposure = captureProfile && plannedEntries.length === 1 ? plannedEntries[0].node.exposure : undefined;
      // Unknown stack: no assumed Sr or technology-node depth. Record nominal exposure only.
      // Selective passes have no single delivered dose or uniform removal depth.
      const profileDosePerPass = filter ? null : profileExposure?.plan.dosePerPass ?? null;
      // A single-footprint profile can persist a nominal depth when the selected
      // material has a calibrated removal rate. Multi-step runs have no one
      // depth-per-pass value, so keep those samples explicitly unknown.
      const profileDepthPerPassNM = profileDosePerPass !== null &&
        profileExposure?.removalRate !== undefined && profileExposure.removalRate > 0
        ? profileDosePerPass * profileExposure.removalRate * 1000 : null;
      if (virtualSpecimen && (!profileExposure || profileDosePerPass === null || !Number.isFinite(profileDosePerPass) || profileDosePerPass <= 0))
        throw new Error("Simulation endpoint requires one footprint with a known positive dose per pass.");
      const millingConfig = new Map<string, {geometry: ReturnType<typeof millingPreviewGeometry>; referenceKey:string; aggregate:boolean; lattices:LatticeRequest[]; resolution:number}>();
      if (milling) {
        const field={x:snapshot.scan.roi.x_origin,xEnd:snapshot.scan.roi.x_end,y:snapshot.scan.roi.y_origin,yEnd:snapshot.scan.roi.y_end,
          geometry:snapshot.scan.roi.scanGeometry,simulation:!scansUseHardware(snapshot.status.defaults?.is_production,snapshot.status.sessionSimulation),
          adc:snapshot.status.defaults?.adc,equipment:snapshot.processing.recipeEquipmentId};
        for(const entry of plannedEntries) {
          if(!entry.node.exposure||!entry.request.lattice)continue;
          const siblings=plannedEntries.filter(candidate=>candidate.key===entry.key&&candidate.node.exposure?.model==="StairCutModel");
          const aggregate=entry.node.exposure.model==="StairCutModel";
          const lattices=aggregate?siblings.map(candidate=>candidate.request.lattice!):[entry.request.lattice];
          const resolution=Math.max(...lattices.map(millingPreviewResolution));
          const ownGeometry=millingPreviewGeometry(entry.request.lattice,snapshot.scan.roi);
          let geometry=ownGeometry;
          let referenceKey=millingReference(entry.key,entry.request,field);
          if(aggregate) {
            const allGeometries=siblings.map(candidate=>millingPreviewGeometry(candidate.request.lattice!,snapshot.scan.roi));
            const bounds={x_start:Math.min(...allGeometries.map(item=>item.bounds.x_start)),x_end:Math.max(...allGeometries.map(item=>item.bounds.x_end)),
              y_start:Math.min(...allGeometries.map(item=>item.bounds.y_start)),y_end:Math.max(...allGeometries.map(item=>item.bounds.y_end))};
            geometry={...ownGeometry,bounds};
            referenceKey=JSON.stringify(["milling-stair-preview-v1",entry.key,siblings.map(candidate=>{
              const lattice=candidate.request.lattice!;return [lattice.shape,lattice.pitch_x,lattice.pitch_y,lattice.axis,lattice.dwell];
            }),field]);
          }
          referenceKey=JSON.stringify(["exposure-lattice-preview-v3",referenceKey,resolution]);
          millingConfig.set(entry.node.id,{geometry,referenceKey,aggregate,lattices,resolution});
        }
      }
      const resetMillingForEntry=(entry:typeof plannedEntries[number],preserveDisplay:boolean)=>{
        const config=millingConfig.get(entry.node.id);if(!config||!entry.request.lattice)return;
        dispatch(resetMillingFrame({resolution:config.resolution,lattices:config.lattices,key:entry.node.id,...config.geometry,
          referenceKey:config.referenceKey,aggregate:config.aggregate,preserveDisplay,restoreDisplay:config.aggregate}));
      };
      if (milling && plannedEntries[0]?.node.exposure) resetMillingForEntry(plannedEntries[0],recoverLiveView);
      const maxRequestSpots = maxLatticeSpotsPerRequest(plannedEntries);
      if (maxRequestSpots > MAX_LATTICE_SPOTS_PER_REQUEST)
        throw new Error(t("processing.exposure.totalLimit", {count: maxRequestSpots.toLocaleString(), limit: MAX_LATTICE_SPOTS_PER_REQUEST.toLocaleString()}));
      if (!milling && snapshot.exposure.parallel && plannedEntries.some(e => e.node.exposure?.model === "CleaningLineModel"))
        throw new Error("Cleaning lines require serial exposure (Parallel off).");
      const mask = registrationBounds && registrationResolution !== undefined
        ? registrationMask(registrationBounds, field, registrationResolution, limitUm, referenceSelection) : null;
      let captureRegistrationFrame: (() => Promise<string>) | undefined;
      const plannedPasses = plannedEntries.reduce((total, entry) => total + entry.request.lattice!.passes, 0);
      const needsProfileExtension = stopPass !== undefined && stopPass > plannedPasses * repeatCount;
      if (needsProfileExtension && plannedEntries.length !== 1)
        throw new Error("The saved profile target exceeds this multi-step recipe's pass budget. Adjust the recipe before starting.");
      const runRepeatCount = needsProfileExtension && plannedPasses > 0 ? Math.ceil(stopPass! / plannedPasses) : repeatCount;
      if (!Number.isSafeInteger(runRepeatCount) || runRepeatCount > 1000)
        throw new Error("The saved profile target exceeds the supported exposure pass limit.");
      const totalPasses = stopPass === undefined ? plannedPasses : Math.min(stopPass, plannedPasses * runRepeatCount);
      if (driftCompensation && registrationResolution !== undefined) {
        if (!plannedEntries.every(e => latticeFitsWithOffset(e.request.lattice!, [0, 0])))
          throw new Error(t("processing.advanced.geometryError", {limit: limitUm}));
        if (!mask) throw new Error(t(referenceSelection ? "processing.advanced.referenceSelectionInvalid" : "processing.advanced.noReference"));
        const capture = registrationRaster(registrationResolution, mask.pixels, Boolean(referenceSelection));
        dispatch(millingProgressUpdated({stage: "reference", totalPasses, frames: 1, rasterSize: capture.size}));
        const settings = snapshot.scan.raster;
        const simulated = !scansUseHardware(snapshot.status.defaults.is_production, snapshot.status.sessionSimulation);
        const dwell = Math.min(3, simulated ? Math.max(1, settings.dwell) : settings.dwell);
        const base: RasterRequest = {
          resolution: capture.size, dwell,
          latency_bytes: simulated ? Math.max(settings.latency_bytes, dwell * 65536) : settings.latency_bytes,
          frame_blank: true, cookie: settings.cookie, adc_valid: settings.adc_valid, do_validate: false,
          continuous: false, output_mode: "SixteenBit", preview: true, exposure_view: true,
          ...(snapshot.status.sessionSimulation ? {simulation: snapshot.status.sessionSimulation} : {}),
        };
        const source = simulated ? await rasterRequestWithBitmapSelection(base, {...field, selection: null},
          {isProduction: false, allowBitmapSimulation: true}) : base;
        const raster = {...await prepareScanAssets(source, {signal: auth.current?.signal}), roi: capture.roi};
        captureRegistrationFrame = async () => {
          const frame = {pixels: new Uint16Array(capture.size ** 2), cursor: 0};
          await runRequest(raster, [frame]);
          dispatch(millingProgressUpdated({captured: 1}));
          return encodeRegistrationFrame(placeRegistrationSamples(frame.pixels, registrationResolution, capture), mask.pixels);
        };
      }
      let referenceAxes: ("x" | "y")[] | null = null;
      const matchReference = async (reference: string, current: string, pass: number, qualification = false): Promise<NonNullable<MillingProgress["match"]>> => {
        if (!mask || registrationResolution === undefined) throw new Error(t("processing.advanced.serviceError"));
        const pitch = registrationPitch(registrationResolution);
        let result;
        try {
          result = await exposureJson(apiUrl("/api/processing/milling-registration"), {
            method: "POST", signal: auth.current?.signal,
            headers: {...scanAuthHeaders(), "Content-Type": "application/json"},
            body: JSON.stringify({reference, current, mask: mask.encoded, pass_index: pass, resolution: registrationResolution,
              pitch_x: pitch, pitch_y: pitch,
              radius_x: registrationRadius(field, 0, registrationResolution, limitUm),
              radius_y: registrationRadius(field, 1, registrationResolution, limitUm),
              ...(!qualification && referenceAxes ? {allowed_axes: referenceAxes} : {})}),
          });
        } catch (error) {
          if (cancelled.current) throw error;
          throw new Error(t("processing.advanced.serviceError"));
        }
        if (qualification && result?.reason === "ambiguous_peak")
          throw new Error(t("processing.advanced.referenceAmbiguous", {
            margin: Number.isFinite(result.peak_margin)
              ? `${(result.peak_margin * 100).toFixed(2)}%`
              : "unavailable",
          }));
        const raw: unknown = result?.offset;
        if (!Array.isArray(raw) || raw.length !== 2 || !raw.every(Number.isFinite))
          throw new Error(qualification ? t("processing.advanced.referenceUnqualified") : t("processing.advanced.matchError", {limit: limitUm}));
        const trackedAxes: ("x" | "y")[] = Array.isArray(result?.tracked_axes)
          ? result.tracked_axes.filter((axis: unknown): axis is "x" | "y" => axis === "x" || axis === "y")
          : ["x", "y"];
        if (!trackedAxes.length) throw new Error(qualification ? t("processing.advanced.referenceUnqualified") : t("processing.advanced.matchError", {limit: limitUm}));
        const measured: [number, number] = [trackedAxes.includes("x") ? raw[0] : 0,
          trackedAxes.includes("y") ? raw[1] : 0];
        const dac = millingOffset(measured, field, limitUm);
        const match = {
          pass, trackedAxes, drift: {dac: measured, um: millingDriftUM(measured, field)},
          correction: dac ? {dac, um: millingDriftUM(dac, field), applied: false} : undefined,
          correlation: Number.isFinite(result.correlation) ? result.correlation : undefined,
          threshold: Number.isInteger(result.threshold_percent) ? result.threshold_percent : undefined,
          matchedFrames: 1,
        };
        if (!qualification) dispatch(millingProgressUpdated({match}));
        if (!dac) throw new Error(t("processing.advanced.marginError", {limit: limitUm}));
        return match;
      };
      const reference = await captureRegistrationFrame?.();
      if (cancelled.current) return;
      if (reference) {
        dispatch(millingProgressUpdated({stage: "qualifying"}));
        referenceAxes = (await matchReference(reference, reference, 0, true)).trackedAxes;
      }
      if (cancelled.current) return;
      if (reference) dispatch(millingProgressUpdated({referenceReady: true}));
      if (captureProfile && selected) {
        if (profileKey) {
          dispatch(profileRunStarted({key: profileKey, patternKey: selected}));
          profileStarted = true;
          beginGuard();
        }
        if (virtualSpecimen && profileKey) {
          for (let i = 0; i < 3; i++) {
            const {measurement, image, imageData, imageWidth, imageHeight} = virtualSpecimen.measure(0, endpointConfig.passesPerFrame);
            // Settle the analyzer three times, but persist only one pass-zero sample.
            if (i === 2) recordFixtureSample({pass: 0, estimatedDepthNM: 0, cumulativeDose: 0,
              fixtureImage: {name: image, data: imageData, width: imageWidth, height: imageHeight}, ...measurement});
          }
        } else await captureProfile(0, 0, undefined, 0);
        await checkGuard(false, signal);
      }
      if (cancelled.current) return;
      let finalRecessDwell: number | null = null;
      if (stopPass !== undefined && selected) {
        const key = profileSeriesKey(selected, gateNode, profileRegion, profileEquipment);
        const gate = snapshot.exposure.profileGates[key];
        const boundary = gate?.boundaryPass;
        if (gate?.recessEquivalent !== undefined && gate.recessEquivalent > 0) {
          const entry = plannedEntries[0];
          const schedule = plannedEntries.length === 1 && entry.request.lattice && entry.node.exposure
            ? recessSchedule(gate.recessEquivalent, entry.request.lattice.dwell, entry.node.exposure.plan.dosePerPass) : null;
          if (!schedule || boundary === undefined || boundary + schedule.passes !== stopPass || totalPasses < stopPass)
            throw new Error("Recess requires one calibrated footprint and enough planned passes to reach the target.");
          finalRecessDwell = schedule.finalDwell;
        }
        if (boundary !== undefined) dispatch(profileProgressStarted({key, boundary}));
      }
      let precedingPasses = 0;
      dispatch(exposurePrepared(plannedEntries.map(e => {
        if (!e.node.exposure) return e.node;
        const passes = e.node.exposure.plan.passes;
        const fullCycles = Math.floor(totalPasses / plannedPasses);
        const remaining = totalPasses % plannedPasses;
        const limitedPasses = fullCycles * passes + Math.max(0, Math.min(passes, remaining - precedingPasses));
        precedingPasses += passes;
        return {...e.node, exposure: {...e.node.exposure,
          plan: {...e.node.exposure.plan, passes: stopPass === undefined ? passes * runRepeatCount : limitedPasses}}};
      })));
      // Yield so the pattern cards can render their calculated spot counts before the first lattice starts.
      await new Promise<void>(resolve => window.setTimeout(resolve, 0));
      if (cancelled.current) return;
      const millingSources = new Map<string, VectorRequest>();
      let pass = 0;
      let completedProfilePasses = 0;
      const timingTotals = {captureMs: 0, matchMs: 0, exposureMs: 0, otherMs: 0, cycleMs: 0};
      let timedPasses = 0;
      exposureCycles: for (let repeatCycle = 0; repeatCycle < runRepeatCount && !cancelled.current; repeatCycle++) {
        const rounds = exposureRounds(plannedEntries, milling ? false : snapshot.exposure.parallel);
        let upcoming = rounds.next();
        while (!upcoming.done) {
        const round = upcoming.value;
        upcoming = rounds.next();
        // Count complete passes across repeats. Never interrupt a segmented pass.
        const atTarget = stopPass !== undefined && pass + 1 === stopPass;
        const processDone = atTarget || (upcoming.done === true && repeatCycle + 1 === runRepeatCount);
        if (cancelled.current) break;
        pass++;
        const cycleStarted = performance.now();
        let captureMs = 0, matchMs = 0;
        let alignment: MillingProgress["match"];
        if (captureRegistrationFrame && reference && pass > 1) {
          dispatch(millingProgressUpdated({stage: "capture", pass, captured: 0, cycleStartedAt: Date.now()}));
          const current = await captureRegistrationFrame();
          captureMs = performance.now() - cycleStarted;
          if (cancelled.current) break;
          dispatch(millingProgressUpdated({stage: "matching"}));
          const matchStarted = performance.now();
          alignment = await matchReference(reference, current, pass);
          matchMs = performance.now() - matchStarted;
          const correction = alignment.correction;
          if (correction && !round.every(({request}) => latticeFitsWithOffset(request.lattice!, correction.dac)))
            throw new Error(t("processing.advanced.offsetError"));
        }
        if (cancelled.current) break;
        if (reference) dispatch(millingProgressUpdated({stage: "exposing", pass}));
        let passFilter = filter?.take(round[0].request.lattice!.shape);
        const drift = snapshot.exposure.guardDriftNM;
        if (drift != null) {
          const plan = round[0].entry.node.exposure?.plan;
          const lattice = round[0].request.lattice!;
          if (!passFilter || !plan || round.length !== 1 || round[0].entry.key !== selected || drift < 0)
            throw new Error("Guard requires one gray-filtered pattern and a calibrated spot.");
          const radius = (plan.spotDiameterUM/2 + drift/1000)/plan.spacingUM;
          passFilter = guarded(passFilter,radius*lattice.pitch_x,radius*(lattice.pitch_y ?? lattice.pitch_x));
        }
        if (filter && !passFilter) throw new Error(t("processing.profileCreation.grayMissing", {pass: pass - 1}));
        for (const run of round) dispatch(exposurePassStarted(run.entry.node.id));
        const queues = round.map(run => ({run, requests: (cellRanges
          ? exposureSegments({...run.request.lattice!, passes: 1})
          : [{...run.request.lattice!, passes: 1}])[Symbol.iterator]()}));
        if (milling) for(const {run} of queues) {
          if(store.getState().image.millingFrame?.key!==run.entry.node.id && run.entry.node.exposure)
            resetMillingForEntry(run.entry,true);
          dispatch(beginMillingPass(run.entry.node.id));
        }
        const skipped = new Set<string>();
        // Parallel alternates scan-line requests across patterns on the single beam.
        const exposeSegment = async (queue: typeof queues[number]) => {
          const next = queue.requests.next();
          if (next.done) return false;
          if (snapshot.exposure.mode === "milling" && store.getState().image.millingFrame?.key !== queue.run.entry.node.id && queue.run.entry.node.exposure)
            resetMillingForEntry(queue.run.entry,true);
          dispatch(exposureStepStarted(queue.run.entry.node.id));
          let sourceRequest: VectorRequest = {...queue.run.request,
            ...(snapshot.status.sessionSimulation ? {simulation:snapshot.status.sessionSimulation} : {})};
          if (milling) {
            let prepared = millingSources.get(queue.run.entry.node.id);
            if (!prepared) {
              prepared = await millingRequestWithSourceImage(sourceRequest, snapshot.scan.roi,
                !scansUseHardware(snapshot.status.defaults?.is_production, snapshot.status.sessionSimulation));
              prepared = await prepareScanAssets(prepared, {signal: auth.current?.signal});
              millingSources.set(queue.run.entry.node.id, prepared);
            }
            sourceRequest = prepared;
          }
          const correction = alignment?.correction;
          const segment = atTarget && finalRecessDwell !== null ? {...next.value, dwell: finalRecessDwell} : next.value;
          const lattice = correction ? {...segment, dac_offset: correction.dac} : segment;
          let feedbackLookup: MillingFeedbackLookup | undefined;
          if (milling && queue.run.entry.node.exposure) {
            const frame = store.getState().image.millingFrame;
            if (frame?.key === queue.run.entry.node.id && frame.projection)
              feedbackLookup = getFeedbackLookup(lattice, frame);
          }
          const segmentStarted = performance.now();
          const runFilter = queue.run.entry.key === selected ? passFilter?.request : undefined;
          await runRequest({...sourceRequest, ...runFilter, lattice, preview: true}, undefined, queue.run.entry.node.id,
            undefined, undefined, feedbackLookup);
          dispatch(exposureSegmentTimed({id: queue.run.entry.node.id, elapsedMs: performance.now() - segmentStarted}));
          if (alignment && correction && !correction.applied) {
            alignment = {...alignment, correction: {...correction, applied: true}};
            dispatch(millingCorrectionApplied(alignment));
          }
          if (viewPending.current) await runQueuedView();
          return true;
        };
        if (snapshot.exposure.parallel) {
          let remaining = true;
          while (remaining && !cancelled.current) {
            remaining = false;
            for (const queue of queues) {
              if (!store.getState().processing.instances[queue.run.entry.key]?.enabled) {
                skipped.add(queue.run.entry.node.id);
                dispatch(exposureStepSkipped(queue.run.entry.node.id));
                continue;
              }
              if (await exposeSegment(queue)) remaining = true;
              if (cancelled.current) break;
            }
          }
        } else {
          for (const queue of queues) {
            if (!store.getState().processing.instances[queue.run.entry.key]?.enabled) {
              skipped.add(queue.run.entry.node.id);
              dispatch(exposureStepSkipped(queue.run.entry.node.id));
              continue;
            }
            if (store.getState().processing.activeKey !== queue.run.entry.key)
              dispatch(selectPattern(queue.run.entry.key));
            while (!cancelled.current && await exposeSegment(queue)) { /* finish this pattern before the next */ }
            if (cancelled.current) break;
          }
        }
        if (cancelled.current) break;
        if (reference && skipped.size === 0) dispatch(millingProgressUpdated({stage: "passComplete"}));
        if(milling) for(const {run} of queues) if(!skipped.has(run.entry.node.id)) {
          spotChanges.current.completePass(run.entry.node.id, store.getState().image.millingFrame?.pass ?? 1);
          dispatch(completeMillingPass(run.entry.node.id));
          const history=store.getState().image.millingHistory;
          if(history)persistMillingHistory(history);
          const liveFrame = store.getState().image.millingFrame;
          if (passFilter && run.entry.key === selected && liveFrame?.key === run.entry.node.id) {
            const useMask = createProfile || drift != null;
            const [capture, image] = await Promise.all([
              requestLiveViewCapture(workspace, liveFrame.key, liveFrame.revision, 250),
              useMask ? null : requestLiveViewRaster(workspace, liveFrame.key, liveFrame.revision),
            ]);
            if (cancelled.current) break exposureCycles;
            const preview = useMask ? passFilter.preview : film({kind: "liveView", frame: liveFrame, image}, pass);
            if (preview) appendFilmFrame({kind: "completed", preview, image: capture?.image, guarded: drift != null}, pass);
          }
        }
        if (passFilter && skipped.size === 0) await review(passFilter, pass, signal);
        if (alignment && skipped.size === 0) {
          const progress = store.getState().exposure.progress;
          const exposureMs = queues.reduce((sum, {run}) => sum +
            (progress.find(node => node.id === run.entry.node.id)?.exposure?.currentPassExposureMs ?? 0), 0);
          const cycleMs = performance.now() - cycleStarted;
          timingTotals.captureMs += captureMs;
          timingTotals.matchMs += matchMs;
          timingTotals.exposureMs += exposureMs;
          timingTotals.cycleMs += cycleMs;
          timingTotals.otherMs += Math.max(0, cycleMs - captureMs - matchMs - exposureMs);
          timedPasses++;
          dispatch(millingProgressUpdated({cycleStartedAt: undefined, timing: {
            captureMs: timingTotals.captureMs / timedPasses,
            matchMs: timingTotals.matchMs / timedPasses,
            exposureMs: timingTotals.exposureMs / timedPasses,
            otherMs: timingTotals.otherMs / timedPasses,
            cycleMs: timingTotals.cycleMs / timedPasses,
          }}));
        }
        for (const {run} of queues) {
          if (!skipped.has(run.entry.node.id)) dispatch(exposurePassCompleted(run.entry.node.id));
        }
        const finished = processDone
          ? queues.filter(({run}) => (run.final || atTarget) && !skipped.has(run.entry.node.id)).map(({run}) => run.entry.node)
          : [];
        for (const node of finished) dispatch(exposureStepCompleted(node.id));
        // Automatic View runs once after each completed exposure pass/round.
        // Parallel patterns share the View at their common round boundary.
        const automaticViewEnabled = !milling && store.getState().exposure.viewPauseSeconds > 0;
        const exposedRound = queues.some(({run}) => !skipped.has(run.entry.node.id));
        let pauseForReview = false;
        if (automaticViewEnabled && exposedRound && !viewPending.current) {
          viewPending.current = true;
          pauseForReview = store.getState().exposure.pauseAfterView && !processDone;
          dispatch(exposureViewChanged({phase: "queued"}));
        }
        if (exposedRound && captureProfile && (profileKey || !processDone)) {
          completedProfilePasses++;
          if (virtualSpecimen && profileKey) {
            const {measurement, frame, image, imageData, imageWidth, imageHeight} = virtualSpecimen.measure(completedProfilePasses, endpointConfig.passesPerFrame);
            recordFixtureSample({pass: completedProfilePasses,
              estimatedDepthNM: profileDepthPerPassNM === null ? null : completedProfilePasses * profileDepthPerPassNM,
              cumulativeDose: completedProfilePasses * profileDosePerPass!, fixtureImage: {name: image, data: imageData, width: imageWidth, height: imageHeight}, ...measurement});
            const samples = store.getState().exposure.profileSeries[profileKey]?.samples ?? [];
            endpointState = simulationEndpointStep(endpointConfig, endpointState, samples, completedProfilePasses);
            dispatch(simulationEndpointStatus(`Simulation frame ${frame}; pass ${completedProfilePasses}; ${endpointState.result}.`));
            if (endpointState.result === "target") { await checkGuard(true,signal); break exposureCycles; }
            if (endpointState.result === "guard") throw new Error("Simulation endpoint dose guard reached without a confirmed gray boundary.");
          } else
            await captureProfile(pass,
              profileDepthPerPassNM === null ? null : completedProfilePasses * profileDepthPerPassNM,
              alignment?.correction?.dac,
              profileDosePerPass === null ? null : completedProfilePasses * profileDosePerPass);
          await checkGuard(processDone,signal);
        }
        await runQueuedView(pauseForReview, queues[queues.length - 1]?.run.entry.node.id);
        if (atTarget) break exposureCycles;
        const pauseNode = finished.find(n => n.exposure?.after === "viewPause");
        // Nothing left to expose: pausing after the last step would only delay completion.
        if (pauseNode && !processDone && !cancelled.current) await waitForResume(pauseNode.id);
        }
      }
      await profileAnalysisQueue;
      if (profileSnapshotError) throw new Error(`Could not persist the metal-layer snapshot: ${profileSnapshotError}`);
      if (virtualSpecimen && endpointState.result === "tracking" && !cancelled.current)
        dispatch(simulationEndpointStatus("Simulation ended before the target was confirmed."));
    } catch (e) {
      if (e instanceof ProfileRunAbort && e.failure.kind === "misses") guard?.imageFailure("missing");
      if (e instanceof ProfileRunAbort) {
        // A lost dataset write is reported even if the operator pressed Stop meanwhile.
        dispatch(profileRunFailed(e.failure));
        stopError.current = e.message;
      }
      if (!cancelled.current) {
        failure = e instanceof Error ? e.message : String(e);
        if (endpointConfig.enabled) dispatch(simulationEndpointStatus(`Simulation endpoint error: ${failure}`));
      }
    }
    finally {
      if (endpointConfig.enabled && cancelled.current) dispatch(simulationEndpointStatus("Simulation stopped by operator."));
      simulationOnly.current = false;
      profileAnalyzer?.terminate();
      await pendingStop.current;
      try {
        await releasePatternBeam();
      } catch (error) {
        failure = [failure, error instanceof Error ? error.message : String(error)].filter(Boolean).join(" • ");
      } finally {
        patternBeamRun.current = undefined;
      }
      // Diagnostics have their own identity and never replace the node binding.
      if (guard && profileKey) {
        try { await profileAnalysisQueue; } catch (error) { failure ??= String(error); }
        const report = guard.finish(cancelled.current, !!(failure || stopError.current));
        dispatch(guardUpdated({key:profileKey, report}));
        const samples = store.getState().exposure.profileSeries[profileKey]?.samples ?? [];
        if (samples.length) {
          try {
            const response = await fetch(apiUrl("/api/processing/profile-history/diagnostics"), {
              method:"POST", headers:{"Content-Type":"application/json", ...scanAuthHeaders()},
              signal:AbortSignal.timeout(15000),
              body:JSON.stringify({runId, equipmentId:profileEquipment, region:profileRegion,
                technologyNode:profileNode, patternKey:profilePattern, detection:report,
                samples:samples.map(sample=>{
                  const copy = {...sample};
                  delete copy.fixtureImage;
                  if ("imageData" in copy) delete copy.imageData;
                  return copy;
                }),
                thumbnails:store.getState().exposure.guardFrames}),
            });
            if (!response.ok) throw new Error("HTTP " + response.status);
          } catch (error) {
            failure = [failure, "Profile diagnostics could not be saved: "+String(error)].filter(Boolean).join(" • ");
          }
        }
      }
      // Capture frames are written as they are acquired. Save the corresponding
      // measurements and dose in the profile document too, so the next page load
      // can render the run and derive depth later if material calibration arrives.
      if (snapshot.status.defaults?.is_production === true && !replayPattern && profileKey && profilePattern &&
          !failure && !cancelled.current && (!guardEnabled || guard?.snapshot().quality === "VALID")) {
        try {
          await profileAnalysisQueue;
          const samples = store.getState().exposure.profileSeries[profileKey]?.samples ?? [];
          if (profileStarted && samples.some(sample => "pass" in sample)) {
            const query = new URLSearchParams({equipmentId: String(profileEquipment), region: profileRegion,
              technologyNode: profileNode ?? ""});
            const endpoint = apiUrl(`/api/processing/profile-history?${query}`);
            const existingResponse = await fetch(endpoint, {headers: scanAuthHeaders(),
              signal: AbortSignal.timeout(15_000)});
            if (!existingResponse.ok) throw new Error(`Could not load saved profile before updating it: HTTP ${existingResponse.status}`);
            const existingDocument = (await existingResponse.json().catch(() => null))?.document;
            const document: Record<string, unknown> = {samples, patternKey: profilePattern, detection:guard?.snapshot()};
            const validKeys = new Set(samples.map(sample => "pass" in sample ? `pass:${sample.pass}` : `frame:${sample.replayIndex}`));
            if (existingDocument && typeof existingDocument === "object" && !Array.isArray(existingDocument)) {
              const saved = existingDocument as Record<string, unknown>;
              const zoom = saved.layerProfileZoom;
              if (zoom && typeof zoom === "object" && !Array.isArray(zoom)) {
                const kept = Object.fromEntries(Object.entries(zoom).filter(([key, value]) =>
                  validKeys.has(key) && typeof value === "number"));
                if (Object.keys(kept).length) document.layerProfileZoom = kept;
              }
              const recess = saved.recess as {target?: unknown} | undefined;
              if (recess && typeof recess.target === "string" && validKeys.has(recess.target)) document.recess = recess;
              const controller = saved.controller as {target?: unknown} | undefined;
              if (controller && typeof controller.target === "string" && validKeys.has(controller.target))
                document.controller = controller;
            }
            if (cancelled.current) throw new Error("Profile update cancelled.");
            const response = await fetch(endpoint, {
              method: "PUT", headers: {"Content-Type": "application/json", ...scanAuthHeaders()},
              signal: AbortSignal.timeout(15_000), body: JSON.stringify(document),
            });
            if (!response.ok) {
              const reply = await response.json().catch(() => null);
              throw new Error(reply?.error ? `HTTP ${response.status}: ${reply.error}` : `HTTP ${response.status}`);
            }
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          console.error("[profile] Could not save captured profile measurements", detail);
          failure ??= `Profile measurements could not be saved to the database: ${detail}`;
        }
      }
      failure ??= stopError.current;
      dispatch(exposureFinished({phase: failure ? "error" : cancelled.current ? "stopped" : "completed", error: failure ?? undefined}));
      socket.current?.close(); socket.current = null;
      spotChanges.current.reset();
      auth.current = null; running.current = false; viewPending.current = false; resumeAfterView.current = false; release();
    }
  }

  function stop(): Promise<void> {
    if (!running.current) return Promise.resolve();
    if (pendingStop.current) return pendingStop.current;
    cancelled.current = true; viewPending.current = false; resumeAfterView.current = false; auth.current?.abort();
    resumeWaiter.current?.();
    if (["preparing", "running", "paused", "stopping"].includes(store.getState().exposure.phase)) dispatch(exposureStopping());
    const ws = socket.current;
    viewSocket.current?.close(); viewSocket.current = null;
    pendingStop.current = (async () => {
      try {
        if (ws?.persistent) {
          // Closing this channel cancels only its upstream stream. A global
          // abort could stop another operator's scan while our recipe is paused.
          ws.close();
        } else if (ws?.isOpen && ws.hasPending) {
          const response = await fetch(apiUrl("/api/scan/abort"), {method: "POST", headers: scanAuthHeaders(), signal: AbortSignal.timeout(5000)});
          if (!response.ok && response.status !== 409 && response.status !== 501)
            throw new Error(`Exposure abort failed: HTTP ${response.status}`);
        }
      } catch (e) { stopError.current = e instanceof Error ? e.message : String(e); }
      finally { ws?.close(); }
    })();
    return pendingStop.current;
  }
  const stopRef = useRef(stop); stopRef.current = stop;
  useEffect(() => () => { void stopRef.current(); }, []);
  return {state, start, stop, view, resume};
}
