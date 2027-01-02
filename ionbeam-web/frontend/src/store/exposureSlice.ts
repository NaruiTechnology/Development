import { createSelector, createSlice, type PayloadAction } from "@reduxjs/toolkit";
import { DEFAULT_MILLING_DRIFT_LIMIT_UM } from "../lib/millingRegistration";
import { clampScanZoom } from "../lib/scanRegions";
import type { WorkflowProgress } from "../lib/processingWorkflows";
import type { ProfileFilterPreview } from "../lib/grayLevelFilter";
import type { ProfileSample } from "../lib/profileGray";
import type { ROIRequest } from "../types/api";
import type { ScanPhase } from "./scanSlice";
import { recordProfileSample, type ProfileSeries, type ProfileTransitionSampleKey } from "../lib/profileSeries";
import type { ProfileGateState } from "../lib/profileScope";
import type { ProfileFailure } from "../lib/profileFrames";
import { createPatternRoi, clearPatternRoi, setPatternEnabled, setPatternMaterial, setPatternParameter, setPatternRoi,
  setStairStepField, setStairSteps, type ProcessingState } from "./processingSlice";

export { buildProfileSeries, profileTransitionSampleKey } from "../lib/profileSeries";
export type { ProfileDocument, ProfileTransitionSampleKey } from "../lib/profileSeries";

export type ExposurePhase = "idle" | "preparing" | "running" | "paused" | "stopping" | "completed" | "stopped" | "error";
/** "paused" still owns the beam session and keeps the recipe locked. */
export const exposureBusy = (phase: ExposurePhase) => ["preparing", "running", "paused", "stopping"].includes(phase);
export type ExposureViewPhase = "idle" | "queued" | "scanning" | "completed" | "stopped" | "error";
type ProfileImageReview = {owner: string; capture: {image: string; bounds: ROIRequest | null; displayBounds?: ROIRequest} | null};
export interface MillingMatchReport {
  pass: number;
  trackedAxes: ("x" | "y")[];
  correlation?: number;
  threshold?: number;
  matchedFrames?: number;
  drift: { dac: [number, number]; um: [number, number] };
  correction?: { dac: [number, number]; um: [number, number]; applied: boolean };
}
export interface MillingProgress {
  stage: "preparing" | "reference" | "qualifying" | "capture" | "matching" | "exposing" | "passComplete";
  pass: number;
  totalPasses: number;
  frames: number;
  captured: number;
  referenceReady: boolean;
  rasterSize?: number;
  cycleStartedAt?: number;
  profileCaptureStartedAt?: number;
  profileCaptureMs?: number;
  timing?: {captureMs: number; matchMs: number; exposureMs: number; otherMs: number; cycleMs: number};
  match?: MillingMatchReport;
  recentCorrections: MillingMatchReport[];
  appliedCorrectionCount: number;
}
export interface ExposureState {
  guardPause?: string;
  guardChoice?: {pass:number; action:"metal"|"oxide"|"reject"};
  guardFrames?: Record<number,string>;
  mode: "auto" | "milling";
  profileCreation: boolean;
  profileTraining: boolean;
  reviewPass?: number;
  ratings: Array<Pick<ProfileFilterPreview, "pass" | "action" | "live" | "protectedFraction"> & {score: number}>;
  /** Operator switch: apply the gray level filter while creating a layer profile. */
  profileGuardEnabled: boolean;
  profileGrayFilter: boolean;
  guardDriftNM: number | null;
  shadowLog: import("../lib/millingShadow").Advice[];
  profileFilterPreview?: ProfileFilterPreview;
  profileFilterHistory: ProfileFilterPreview[];
  profileSaving: boolean;
  startMetal: number;
  startLayer: "Auto" | "Metal" | "Oxide";
  simulationEndpoint: {enabled: boolean; targetFrame: number; passesPerFrame: number; extraPasses: number; status: string};
  parallel: boolean;
  repeat: number;
  viewPauseSeconds: number;
  millingChangeThresholdPercent: number;
  millingRegistrationResolution: number | null;
  millingDriftLimitUm: number;
  /** Use image recognition to compensate pattern drift during Advanced Milling. */
  millingImageRecognition: boolean;
  millingReferenceSelection: {x: number; y: number; radius: number; canvas?: {x: number; y: number; radius: number}} | null;
  millingReferenceSelectionActive: boolean;
  advancedMillingContext: boolean;
  pauseAfterView: boolean;
  viewZoom: number;
  phase: ExposurePhase;
  progress: WorkflowProgress[];
  retainedPreview: WorkflowProgress[];
  activeStepIds: string[];
  error: string | null;
  millingProgress: MillingProgress | null;
  profileSeries: Record<string, ProfileSeries | undefined>;
  profileExpandedKey: string | null;
  profileImageReview: ProfileImageReview | null;
  /** Why a production Create profile run was stopped, until the operator dismisses the dialog. */
  profileFailure: ProfileFailure | null;
  /** Saved gray layer profile availability and detected transitions, published by each mounted Profile card per scope key. */
  profileProgress: {key: string; boundary: number; pass: number} | null;
  recessLocks: Record<string, true | undefined>;
  profileGates: Record<string, ProfileGateState | undefined>;
  profileSaveActions: Record<string, "save" | "update" | undefined>;
  /**
   * Layer transition list rows that Start accepted for this exposure (scope key from profileSeriesKey).
   * tracking turns on when this run starts recording its own profile samples, so samples left over from
   * an earlier run never count as crossed points.
   */
  profileHighlight: {key: string; transitions: ProfileTransitionSampleKey[]; tracking: boolean} | null;
  /** Id of the step after which the run is waiting for Resume. */
  pausedAfterId: string | null;
  viewPhase: ExposureViewPhase;
  viewError: string | null;
  viewRequestId: number;
  viewReceivedSamples: number;
  viewReceivedChunks: number;
  viewExpectedSamples: number;
}
const initialState: ExposureState = {
  profileSaving: false,
  simulationEndpoint: {enabled: false, targetFrame: 7, passesPerFrame: 2, extraPasses: 0, status: ""},
  mode: "milling", profileCreation: false, profileGuardEnabled: true, profileGrayFilter: true, guardDriftNM: null, shadowLog: [], profileTraining: false, ratings: [], profileFilterHistory: [], startMetal: 8, startLayer: "Auto", millingChangeThresholdPercent: 50, parallel: false, repeat: 1, viewPauseSeconds: 5, pauseAfterView: false, viewZoom: 2, phase: "idle", progress: [], retainedPreview: [], activeStepIds: [], error: null, pausedAfterId: null,
  millingRegistrationResolution: null, millingDriftLimitUm: DEFAULT_MILLING_DRIFT_LIMIT_UM, millingImageRecognition: true, millingProgress: null, viewPhase: "idle", viewError: null, viewRequestId: 0,
  millingReferenceSelection: null, millingReferenceSelectionActive: false, advancedMillingContext: false,
  viewReceivedSamples: 0, viewReceivedChunks: 0, viewExpectedSamples: 0,
  profileSeries: {}, profileExpandedKey: null, profileImageReview: null, profileFailure: null, profileGates: {}, profileSaveActions: {}, recessLocks: {}, profileProgress: null, profileHighlight: null,
};

export function selectProfileImageReview({exposure, scan}: {exposure: ExposureState; scan: {phase: ScanPhase}}) {
  if (exposureBusy(exposure.phase) || exposure.viewPhase === "queued" || exposure.viewPhase === "scanning" ||
      scan.phase === "running" || scan.phase === "stopping") return null;
  return exposure.profileImageReview;
}

type ExposurePreviewState = {exposure: ExposureState; processing: Pick<ProcessingState, "instances">};
export const selectExposurePreview = createSelector(
  [(state: ExposurePreviewState) => state.exposure.progress.length ? state.exposure.progress : state.exposure.retainedPreview,
    (state: ExposurePreviewState) => state.processing.instances],
  (nodes, instances) => nodes.filter(node => instances[node.id.replace(/:\d+:exposure$/, "")]?.roi),
);
const slice = createSlice({ name: "exposure", initialState, reducers: {
  showProfileImageReview(s, a: PayloadAction<ProfileImageReview>) {
    s.profileImageReview = a.payload;
  },
  closeProfileImageReview(s, a: PayloadAction<string>) {
    if (s.profileImageReview?.owner === a.payload) s.profileImageReview = null;
  },
  setMillingChangeThresholdPercent(s, a: PayloadAction<number>) {
    if (Number.isFinite(a.payload)) s.millingChangeThresholdPercent = Math.max(0, Math.min(100, Math.round(a.payload)));
  },
  setMillingRegistrationResolution(s, a: PayloadAction<number>) {
    if (!exposureBusy(s.phase) && Number.isSafeInteger(a.payload) && a.payload > 1)
      s.millingRegistrationResolution = a.payload;
  },
  setMillingDriftLimitUm(s, a: PayloadAction<number>) {
    if (!exposureBusy(s.phase) && Number.isFinite(a.payload) && a.payload >= 0)
      s.millingDriftLimitUm = a.payload;
  },
  setMillingImageRecognition(s, a: PayloadAction<boolean>) {
    if (exposureBusy(s.phase)) return;
    s.millingImageRecognition = a.payload;
    if (!a.payload) s.millingReferenceSelectionActive = false;
  },
  setMillingReferenceSelectionActive(s, a: PayloadAction<boolean>) {
    if (!exposureBusy(s.phase)) s.millingReferenceSelectionActive = a.payload;
  },
  setProfileSaving(s, a: PayloadAction<boolean>) { s.profileSaving = a.payload; },
  setProfileSaveAction(s, a: PayloadAction<{key: string; action: "save" | "update" | null}>) {
    if (a.payload.action) s.profileSaveActions[a.payload.key] = a.payload.action;
    else delete s.profileSaveActions[a.payload.key];
  },
  setAdvancedMillingContext(s, a: PayloadAction<boolean>) {
    s.advancedMillingContext = a.payload;
    if (!a.payload) s.millingReferenceSelectionActive = false;
  },
  setMillingReferenceSelection(s, a: PayloadAction<{x: number; y: number; radius: number; canvas?: {x: number; y: number; radius: number}} | null>) {
    if (!exposureBusy(s.phase)) {
      s.millingReferenceSelection = a.payload;
      s.millingReferenceSelectionActive = false;
    }
  },
  setSimulationEndpoint(s, a: PayloadAction<Partial<ExposureState["simulationEndpoint"]>>) {
    if (!exposureBusy(s.phase)) {
      const p = a.payload;
      if (typeof p.enabled === "boolean") s.simulationEndpoint.enabled = p.enabled;
      for (const key of ["targetFrame", "passesPerFrame", "extraPasses"] as const) {
        const n = p[key];
        if (Number.isSafeInteger(n)) s.simulationEndpoint[key] = Math.max(key === "extraPasses" ? 0 : key === "targetFrame" ? 2 : 1, Math.min(key === "targetFrame" ? 11 : 100, n!));
      }
    }
  },
  simulationEndpointStatus(s, a: PayloadAction<string>) { s.simulationEndpoint.status = a.payload; },
  setProfileCreation(s, a: PayloadAction<boolean>) {
    if (exposureBusy(s.phase) || s.viewPhase === "queued" || s.viewPhase === "scanning") return;
    s.profileCreation = a.payload;
    if (!a.payload) {
      s.profileTraining = false;
      s.profileFilterPreview = undefined;
    }
  },
  setProfileTraining(s, a: PayloadAction<boolean>) {
    s.profileTraining = a.payload && s.profileCreation && s.profileGrayFilter;
    if (!s.profileTraining) s.reviewPass = undefined;
  },
  reviewProfilePass(s, a: PayloadAction<number>) {
    if (s.profileTraining && s.phase === "running" && s.profileFilterPreview?.pass === a.payload) {
      s.reviewPass = a.payload;
      s.phase = "paused";
    }
  },
  rateProfilePass(s, a: PayloadAction<{pass:number; score:number}>) {
    const {pass, score} = a.payload, preview = s.profileFilterPreview;
    if (!preview || preview.pass !== pass || s.reviewPass !== pass || s.phase !== "paused" ||
        !Number.isInteger(score) || score < 0 || score > 5) return;
    const {action, live, protectedFraction} = preview;
    if (s.ratings.some(item => item.pass === pass)) return;
    s.ratings.push({pass, score, action, live, protectedFraction});
  },
  continueProfileReview(s) {
    if (s.phase === "paused" && s.reviewPass !== undefined && s.ratings.some(item => item.pass === s.reviewPass))
    s.reviewPass = undefined;
  },
  profileFilterPreviewed(s, a: PayloadAction<ProfileFilterPreview>) {
    s.profileFilterPreview = a.payload;
    const index = s.profileFilterHistory.findIndex(item => item.pass === a.payload.pass);
    if (index >= 0) s.profileFilterHistory[index] = a.payload;
    else s.profileFilterHistory.push(a.payload);
  },
  profileFilterHistoryCleared(s) {
    s.profileFilterPreview = undefined;
    s.profileFilterHistory = [];
  },
  profileRunCachesCleared(s) {
    s.profileSeries = {};
    s.profileGates = {};
    s.profileSaveActions = {};
    s.profileImageReview = null;
    s.profileFailure = null;
    s.profileProgress = null;
    s.profileHighlight = null;
    s.profileFilterPreview = undefined;
    s.profileFilterHistory = [];
    s.ratings = [];
    s.profileTraining = false;
    s.reviewPass = undefined;
  },
  profileFilterPreviewSelected(s, a: PayloadAction<number>) {
    const selected = s.profileFilterHistory.find(item => item.pass === a.payload);
    if (selected) s.profileFilterPreview = selected;
  },
  setProfileGuardEnabled(s, a: PayloadAction<boolean>) {
    if (!exposureBusy(s.phase)) s.profileGuardEnabled = a.payload;
  },
  setGuardDrift(s, a: PayloadAction<number | null>) { s.guardDriftNM = a.payload; },
  recordShadow(s, a: PayloadAction<import("../lib/millingShadow").Advice>) {
    s.shadowLog = [a.payload, ...s.shadowLog.slice(0, 49)];
  },
  setProfileGrayFilter(s, a: PayloadAction<boolean>) {
    if (!exposureBusy(s.phase) && s.viewPhase !== "queued" && s.viewPhase !== "scanning") {
      if (s.profileGrayFilter === a.payload) return;
      s.profileGrayFilter = a.payload;
      if (!a.payload) s.guardDriftNM = null;
      if (!a.payload) s.profileTraining = false;
      s.profileFilterPreview = undefined;
    }
  },
  setStartMetal(s, a: PayloadAction<number>) {
    if (!exposureBusy(s.phase) && Number.isSafeInteger(a.payload) && a.payload >= 0 && a.payload <= 10)
      s.startMetal = a.payload;
  },
  setStartLayer(s, a: PayloadAction<ExposureState["startLayer"]>) {
    if (!exposureBusy(s.phase) && (a.payload === "Auto" || a.payload === "Metal" || a.payload === "Oxide"))
      s.startLayer = a.payload;
  },
  setExposureMode(s, a: PayloadAction<"auto" | "milling">) { if (!exposureBusy(s.phase)) s.mode = a.payload; },
  setExposureParallel(s, a: PayloadAction<boolean>) { if (!exposureBusy(s.phase)) s.parallel = a.payload; },
  setExposureRepeat(s, a: PayloadAction<number>) {
    if (!exposureBusy(s.phase) && Number.isSafeInteger(a.payload) && a.payload >= 1 && a.payload <= 1000)
      s.repeat = a.payload;
  },
  setExposureViewZoom(s, a: PayloadAction<number>) {
    if (s.viewPhase !== "queued" && s.viewPhase !== "scanning") s.viewZoom = clampScanZoom(a.payload);
  },
  setExposurePauseAfterView(s, a: PayloadAction<boolean>) { s.pauseAfterView = a.payload; },
  setExposureViewPauseSeconds(s, a: PayloadAction<number>) {
    s.viewPauseSeconds = Math.max(0, Math.min(15, Math.round(a.payload)));
  },
  guardUpdated(s, a: PayloadAction<{key:string; report:import("../lib/profileGuard").GuardReport; thumbnail?:string}>) {
    const series = s.profileSeries[a.payload.key];
    if (series) series.detection = a.payload.report;
    if (a.payload.thumbnail) (s.guardFrames ??= {})[a.payload.report.pass] = a.payload.thumbnail;
  },
  guardPaused(s, a:PayloadAction<string>) {
    if (s.phase !== "running") return;
    s.guardPause = a.payload; s.guardChoice = undefined; s.phase = "paused";
  },
  guardDecision(s, a:PayloadAction<ExposureState["guardChoice"]>) {
    if (!s.guardPause || s.phase !== "paused") return;
    s.guardChoice = a.payload; s.guardPause = undefined; s.phase = "running";
  },
  exposurePreparing(s) {
    s.shadowLog = [];
    s.guardPause = undefined; s.guardChoice = undefined; s.guardFrames = undefined;
    s.reviewPass = undefined; s.ratings = [];
    s.phase = "preparing"; s.error = null; s.activeStepIds = []; s.pausedAfterId = null;
    s.profileFilterPreview = undefined; s.profileFilterHistory = [];
    s.millingProgress = null; s.profileHighlight = null; s.profileProgress = null; s.profileFailure = null;
    s.viewPhase = "idle"; s.viewError = null;
  },
  profileRunFailed(s, a: PayloadAction<ProfileFailure>) { s.profileFailure = a.payload; },
  profileFailureDismissed(s) { s.profileFailure = null; },
  setProfileExpanded(s, a: PayloadAction<string | null>) { s.profileExpandedKey = a.payload; },
  profileGatePublished(s, a: PayloadAction<{key: string; gate: ProfileGateState | null}>) {
    // Keep an unsaved hardware inhibit when the pattern card is collapsed.
    if (a.payload.gate?.recessEnabled) s.recessLocks[a.payload.key] = true;
    else if (a.payload.gate?.status === "available" && a.payload.gate.recessEnabled === false)
      delete s.recessLocks[a.payload.key];
    if (a.payload.gate) s.profileGates[a.payload.key] = a.payload.gate;
    else delete s.profileGates[a.payload.key];
  },
  profileHighlightSet(s, a: PayloadAction<{key: string; transitions: ProfileTransitionSampleKey[]} | null>) {
    s.profileHighlight = a.payload ? {...a.payload, tracking: false} : null;
  },
  profileRunStarted(s, a: PayloadAction<{key: string; patternKey: string}>) {
    s.profileSeries[a.payload.key] = {samples: [], candidates: []};
    s.profileExpandedKey = a.payload.patternKey;
    if (s.profileHighlight?.key === a.payload.key) s.profileHighlight.tracking = true;
  },
  profileSampleRecorded(s, a: PayloadAction<{key: string; sample: ProfileSample}>) {
    const series = s.profileSeries[a.payload.key];
    if (series) recordProfileSample(series, a.payload.sample);
  },
  profileSnapshotAttached(s, a: PayloadAction<{key: string; snapshot: NonNullable<ProfileSample["snapshot"]>} & ({pass: number} | {replayIndex: number})>) {
    const sample = s.profileSeries[a.payload.key]?.samples.find(item => "pass" in a.payload
      ? "pass" in item && item.pass === a.payload.pass : "replayIndex" in item && item.replayIndex === a.payload.replayIndex);
    if (sample) sample.snapshot = a.payload.snapshot;
  },
  millingProgressStarted(s) {
    s.millingProgress = {stage: "preparing", pass: 0, totalPasses: 0, frames: 0, captured: 0,
      referenceReady: false, recentCorrections: [], appliedCorrectionCount: 0};
  },
  millingProgressUpdated(s, a: PayloadAction<Partial<MillingProgress>>) {
    if (s.millingProgress) Object.assign(s.millingProgress, a.payload);
  },
  millingCorrectionApplied(s, a: PayloadAction<MillingMatchReport>) {
    if (!s.millingProgress) return;
    s.millingProgress.match = a.payload;
    s.millingProgress.recentCorrections.unshift(a.payload);
    if (s.millingProgress.recentCorrections.length > 20) s.millingProgress.recentCorrections.pop();
    if (a.payload.correction?.applied) s.millingProgress.appliedCorrectionCount++;
  },
  exposureViewChanged(s, a: PayloadAction<{phase: ExposureViewPhase; error?: string}>) {
    s.viewPhase = a.payload.phase;
    s.viewError = a.payload.error ?? null;
    if (a.payload.phase === "scanning") {
      s.viewReceivedSamples = 0; s.viewReceivedChunks = 0; s.viewExpectedSamples = 0;
    }
  },
  exposureViewExpectedSamples(s, a: PayloadAction<number>) {
    s.viewExpectedSamples = Math.max(0, a.payload);
  },
  exposureViewSamplesReceived(s, a: PayloadAction<number>) {
    s.viewReceivedSamples += Math.max(0, a.payload);
    s.viewReceivedChunks += 1;
  },
  requestExposureView(s) {
    if (s.phase !== "running" || s.viewPhase === "queued" || s.viewPhase === "scanning") return;
    s.viewRequestId++;
    s.viewPhase = "queued";
    s.viewError = null;
  },
  exposurePrepared(s, a: PayloadAction<WorkflowProgress[]>) {
    s.progress = a.payload; s.retainedPreview = []; s.phase = "running"; s.activeStepIds = [];
  },
  exposureStepStarted: {
    prepare(id: string) { return { payload: { id, at: Date.now() } }; },
    reducer(s, a: PayloadAction<{id: string; at: number}>) {
      for (const n of s.progress) {
        if (n.id === a.payload.id) {
          n.status = "current";
          n.startedAt ??= a.payload.at;
        }
      }
      if (!s.activeStepIds.includes(a.payload.id)) s.activeStepIds.push(a.payload.id);
    },
  },
  exposureSamplesReceived(s, a: PayloadAction<{id: string; count: number}>) {
    const n = s.progress.find(n => n.id === a.payload.id);
    if (n?.exposure) {
      n.exposure.receivedSamples = (n.exposure.receivedSamples ?? 0) + a.payload.count;
      n.exposure.passSamples = (n.exposure.passSamples ?? 0) + a.payload.count;
    }
  },
  exposurePassStarted(s, a: PayloadAction<string>) {
    const exposure = s.progress.find(node => node.id === a.payload)?.exposure;
    if (!exposure) return;
    exposure.passSamples = 0;
    exposure.passComplete = false;
  },
  exposureSegmentTimed(s, a: PayloadAction<{ id: string; elapsedMs: number }>) {
    const exposure = s.progress.find(node => node.id === a.payload.id)?.exposure;
    if (exposure) exposure.currentPassExposureMs = (exposure.currentPassExposureMs ?? 0) + a.payload.elapsedMs;
  },
  exposurePassCompleted(s, a: PayloadAction<string>) {
    const exposure = s.progress.find(node => node.id === a.payload)?.exposure;
    if (!exposure) return;
    exposure.completedPasses = (exposure.completedPasses ?? 0) + 1;
    exposure.passComplete = true;
    if (s.profileProgress) s.profileProgress.pass++;
    exposure.completedPassExposureMs = (exposure.completedPassExposureMs ?? 0) + (exposure.currentPassExposureMs ?? 0);
    exposure.currentPassExposureMs = 0;
  },
  exposureStepCompleted: {
    prepare(id: string) { return { payload: {id, at: Date.now()} }; },
    reducer(s, a: PayloadAction<{id: string; at: number}>) {
      const n = s.progress.find(n => n.id === a.payload.id);
      if (n) { n.status = "completed"; n.finishedAt = a.payload.at; }
      s.activeStepIds = s.activeStepIds.filter(id => id !== a.payload.id);
    },
  },
  exposureStepSkipped: {
    prepare(id: string) { return { payload: {id, at: Date.now()} }; },
    reducer(s, a: PayloadAction<{id: string; at: number}>) {
      const n = s.progress.find(n => n.id === a.payload.id);
      if (n && n.status !== "completed") { n.status = "stopped"; n.finishedAt = a.payload.at; }
      s.activeStepIds = s.activeStepIds.filter(id => id !== a.payload.id);
    },
  },
  exposurePaused(s, a: PayloadAction<string>) { if (s.phase === "running") { s.phase = "paused"; s.pausedAfterId = a.payload; } },
  exposureResumed(s) { if (!s.guardPause && s.phase === "paused") { s.phase = "running"; s.pausedAfterId = null; } },
  exposureStopping(s) {
    if (!s.profileCreation) s.profileSeries = {};
    s.guardPause = undefined; s.ratings = [];
    s.profileTraining = false; s.profileSaveActions = {};
    s.profileHighlight = null; s.profileImageReview = null; s.profileFailure = null; s.profileProgress = null;
    s.reviewPass = undefined; s.phase = "stopping"; s.pausedAfterId = null;
  },
  profileProgressStarted(s, a: PayloadAction<{key: string; boundary: number}>) {
    s.profileProgress = {...a.payload, pass: 0};
  },
  exposureFinished: {
    prepare(result: {phase: "completed" | "stopped" | "error"; error?: string}) {
      return {payload: {...result, at: Date.now()}};
    },
    reducer(s, a: PayloadAction<{phase: "completed" | "stopped" | "error"; error?: string; at: number}>) {
      s.guardPause = undefined; s.reviewPass = undefined;
      if (a.payload.phase === "stopped") {
        if (!s.profileCreation) s.profileSeries = {};
        s.ratings = [];
        s.profileTraining = false; s.profileSaveActions = {};
        s.profileHighlight = null; s.profileImageReview = null; s.profileFailure = null; s.profileProgress = null;
      }
      s.phase = a.payload.phase; s.error = a.payload.error ?? null;
      if (s.viewPhase === "queued" || s.viewPhase === "scanning") s.viewPhase = "stopped";
      for (const n of s.progress) if (n.status !== "completed" && n.startedAt !== undefined) {
        n.status = a.payload.phase === "completed" ? "completed" : a.payload.phase;
        n.finishedAt ??= a.payload.at;
      }
      s.activeStepIds = []; s.pausedAfterId = null;
    },
  },
}, extraReducers: builder => {
  builder.addCase(clearPatternRoi, (s, action) => {
    const keep = (node: WorkflowProgress) => node.id.replace(/:\d+:exposure$/, "") !== action.payload;
    s.progress = s.progress.filter(keep);
    s.retainedPreview = s.retainedPreview.filter(keep);
    s.activeStepIds = s.activeStepIds.filter(id => id.replace(/:\d+:exposure$/, "") !== action.payload);
  });
  builder.addCase(setPatternEnabled, (s, action) => {
    if (action.payload.enabled) return;
    const belongsToPattern = (node: WorkflowProgress) => node.id.startsWith(`${action.payload.key}:`);
    s.progress = s.progress.filter(node => !belongsToPattern(node));
    s.retainedPreview = s.retainedPreview.filter(node => !belongsToPattern(node));
    s.activeStepIds = s.activeStepIds.filter(id => !id.startsWith(`${action.payload.key}:`));
  });
  builder.addMatcher(action => [createPatternRoi.type, setPatternParameter.type, setPatternRoi.type, setPatternMaterial.type,
    setStairStepField.type, setStairSteps.type, "processing/undoPatternRoi", setPatternEnabled.type].includes(action.type), s => {
    if (!exposureBusy(s.phase) && (s.progress.length || s.retainedPreview.length)) {
      // A recipe edit makes the last run's path and depth bands stale. Drop it so
      // the canvas reflects the current pattern model instead of old run values.
      s.progress = [];
      s.retainedPreview = [];
      s.activeStepIds = [];
    }
  });
} });
export const { recordShadow, setGuardDrift, setProfileGuardEnabled, guardUpdated, guardPaused, guardDecision, setProfileTraining, reviewProfilePass, rateProfilePass, setProfileSaving, setProfileSaveAction, setSimulationEndpoint, simulationEndpointStatus, setProfileCreation, setProfileGrayFilter, profileFilterPreviewed, profileFilterHistoryCleared, profileRunCachesCleared, profileFilterPreviewSelected, setStartMetal, setStartLayer, setMillingChangeThresholdPercent, setMillingRegistrationResolution, setMillingDriftLimitUm, setMillingImageRecognition, setMillingReferenceSelectionActive, setMillingReferenceSelection, setAdvancedMillingContext, setExposureMode, setExposureViewZoom, setExposureParallel, setExposureRepeat, setExposureViewPauseSeconds, setExposurePauseAfterView, exposurePreparing, exposurePrepared, exposureStepStarted, exposureSamplesReceived, exposurePassStarted, exposureSegmentTimed, exposurePassCompleted,
  exposureStepCompleted, exposureStepSkipped, exposureStopping, profileProgressStarted, exposureFinished, exposureViewChanged, exposureViewExpectedSamples,
  exposureViewSamplesReceived, requestExposureView,
  exposurePaused, exposureResumed, continueProfileReview, millingProgressStarted, millingProgressUpdated, millingCorrectionApplied,
  setProfileExpanded, profileGatePublished, profileHighlightSet, profileRunStarted, profileSampleRecorded, profileSnapshotAttached,
  showProfileImageReview, closeProfileImageReview, profileRunFailed, profileFailureDismissed } = slice.actions;
export default slice.reducer;
