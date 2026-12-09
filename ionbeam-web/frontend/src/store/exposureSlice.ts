import { createSelector, createSlice, type PayloadAction } from "@reduxjs/toolkit";
import { DEFAULT_MILLING_DRIFT_LIMIT_UM } from "../lib/millingRegistration";
import { clampScanZoom } from "../lib/scanRegions";
import type { WorkflowProgress } from "../lib/processingWorkflows";
import { profileTransitionEvidence, type ProfileSample, type ProfileTransitionEvidence } from "../lib/profileGray";
import { createPatternRoi, clearPatternRoi, setPatternEnabled, setPatternMaterial, setPatternParameter, setPatternRoi,
  setStairStepField, setStairSteps, type ProcessingState } from "./processingSlice";

export type ExposurePhase = "idle" | "preparing" | "running" | "paused" | "stopping" | "completed" | "stopped" | "error";
/** "paused" still owns the beam session and keeps the recipe locked. */
export const exposureBusy = (phase: ExposurePhase) => ["preparing", "running", "paused", "stopping"].includes(phase);
export type ExposureViewPhase = "idle" | "queued" | "scanning" | "completed" | "stopped" | "error";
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
interface ProfileCandidate {
  pass: number;
  grayLevel: number | null;
  previousGrayLevel: number | null;
  contrastJump: number | null;
  previousContrastJump: number | null;
  referenceThreshold: number | null;
  estimatedDepthNM: number | null;
  previousDepthNM: number | null;
  transition: ProfileTransitionEvidence;
}

export interface ProfileDocument {
  samples: ProfileSample[];
  replayDepth?: {first: string; step: string};
  transitionSettings?: ProfileTransitionSettings & Partial<Record<ProfileTransitionSampleKey, ProfileTransitionDecision>>;
}

type ProfileTransitionSampleKey = `frame:${number}` | `pass:${number}`;
const PROFILE_TRANSITION_SIDES = ["before", "after"] as const;
export type ProfileTransitionRowKey = `${ProfileTransitionSampleKey}:${typeof PROFILE_TRANSITION_SIDES[number]}`;
export type ProfileTransitionAction = "cut" | "link";
export interface ProfileTransitionDecision {
  selected: boolean;
  action: ProfileTransitionAction;
}

export type ProfileTransitionSettings = Partial<Record<ProfileTransitionRowKey, ProfileTransitionDecision>>;

export const DEFAULT_PROFILE_TRANSITION_DECISION: Readonly<ProfileTransitionDecision> = {
  selected: true,
  action: "cut",
};

interface ProfileSeries extends Omit<ProfileDocument, "transitionSettings"> {
  candidates: ProfileCandidate[];
  transitionSettings?: ProfileTransitionSettings;
}

export function profileTransitionSampleKey(sample: {replayIndex: number} | {pass: number}): ProfileTransitionSampleKey {
  return "replayIndex" in sample ? `frame:${sample.replayIndex}` : `pass:${sample.pass}`;
}

export function buildProfileSeries({samples, replayDepth, transitionSettings}: ProfileDocument): ProfileSeries {
  const series: ProfileSeries = {samples: [], candidates: [], replayDepth};
  for (const sample of samples) recordProfileSample(series, sample);
  if (transitionSettings) {
    const rowSettings: ProfileTransitionSettings = {};
    for (const sample of samples) {
      const sampleKey = profileTransitionSampleKey(sample);
      for (const side of PROFILE_TRANSITION_SIDES) {
        const rowKey = `${sampleKey}:${side}` as const;
        const decision = transitionSettings[rowKey] ?? transitionSettings[sampleKey];
        if (decision) rowSettings[rowKey] = decision;
      }
    }
    series.transitionSettings = rowSettings;
  }
  return series;
}

function recordProfileSample(series: ProfileSeries, sample: ProfileSample) {
  series.samples.push(sample);
  if (!("pass" in sample)) return;
  // The new frame can confirm the preceding candidate and mark a new jump.
  const recent = series.samples.slice(-5);
  for (let index = Math.max(0, recent.length - 2); index < recent.length; index++) {
    const frame = recent[index];
    const last = series.candidates.at(-1);
    if (!("pass" in frame) || (last && frame.pass < last.pass)) continue;
    const transition = profileTransitionEvidence(recent, index);
    if (!transition) continue;
    if (last?.pass === frame.pass) {
      last.transition = transition;
      continue;
    }
    const previous = recent[index - 1];
    const {pass, grayLevel, contrastJump, referenceThreshold, estimatedDepthNM} = frame;
    series.candidates.push({pass, grayLevel, contrastJump, referenceThreshold, estimatedDepthNM, transition,
      previousGrayLevel: previous?.grayLevel ?? null, previousContrastJump: previous?.contrastJump ?? null,
      previousDepthNM: previous && "pass" in previous ? previous.estimatedDepthNM : null});
  }
}

export interface ExposureState {
  mode: "auto" | "milling";
  profileCreation: boolean;
  profileCaptureInterval: number;
  parallel: boolean;
  viewPauseSeconds: number;
  millingChangeThresholdPercent: number;
  millingRegistrationResolution: number | null;
  millingDriftLimitUm: number;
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
  mode: "milling", profileCreation: false, profileCaptureInterval: 10, millingChangeThresholdPercent: 50, parallel: false, viewPauseSeconds: 5, pauseAfterView: false, viewZoom: 2, phase: "idle", progress: [], retainedPreview: [], activeStepIds: [], error: null, pausedAfterId: null,
  millingRegistrationResolution: null, millingDriftLimitUm: DEFAULT_MILLING_DRIFT_LIMIT_UM, millingProgress: null, viewPhase: "idle", viewError: null, viewRequestId: 0,
  millingReferenceSelection: null, millingReferenceSelectionActive: false, advancedMillingContext: false,
  viewReceivedSamples: 0, viewReceivedChunks: 0, viewExpectedSamples: 0,
  profileSeries: {}, profileExpandedKey: null,
};

type ExposurePreviewState = {exposure: ExposureState; processing: Pick<ProcessingState, "instances">};
export const selectExposurePreview = createSelector(
  [(state: ExposurePreviewState) => state.exposure.progress.length ? state.exposure.progress : state.exposure.retainedPreview,
    (state: ExposurePreviewState) => state.processing.instances],
  (nodes, instances) => nodes.filter(node => instances[node.id.replace(/:\d+:exposure$/, "")]?.roi),
);
const slice = createSlice({ name: "exposure", initialState, reducers: {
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
  setMillingReferenceSelectionActive(s, a: PayloadAction<boolean>) {
    if (!exposureBusy(s.phase)) s.millingReferenceSelectionActive = a.payload;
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
  setProfileCreation(s, a: PayloadAction<boolean>) {
    if (!exposureBusy(s.phase) && s.viewPhase !== "queued" && s.viewPhase !== "scanning") s.profileCreation = a.payload;
  },
  setProfileCaptureInterval(s, a: PayloadAction<number>) {
    if (!exposureBusy(s.phase) && Number.isSafeInteger(a.payload) && a.payload >= 1 && a.payload <= 10000)
      s.profileCaptureInterval = a.payload;
  },
  setExposureMode(s, a: PayloadAction<"auto" | "milling">) { if (!exposureBusy(s.phase)) s.mode = a.payload; },
  setExposureParallel(s, a: PayloadAction<boolean>) { if (!exposureBusy(s.phase)) s.parallel = a.payload; },
  setExposureViewZoom(s, a: PayloadAction<number>) {
    if (s.viewPhase !== "queued" && s.viewPhase !== "scanning") s.viewZoom = clampScanZoom(a.payload);
  },
  setExposurePauseAfterView(s, a: PayloadAction<boolean>) { s.pauseAfterView = a.payload; },
  setExposureViewPauseSeconds(s, a: PayloadAction<number>) {
    s.viewPauseSeconds = Math.max(0, Math.min(15, Math.round(a.payload)));
  },
  exposurePreparing(s) {
    s.phase = "preparing"; s.error = null; s.activeStepIds = []; s.pausedAfterId = null;
    s.millingProgress = null;
    s.viewPhase = "idle"; s.viewError = null;
  },
  setProfileExpanded(s, a: PayloadAction<string | null>) { s.profileExpandedKey = a.payload; },
  profileRunStarted(s, a: PayloadAction<{key: string; patternKey: string}>) {
    s.profileSeries[a.payload.key] = {samples: [], candidates: []};
    s.profileExpandedKey = a.payload.patternKey;
  },
  profileSampleRecorded(s, a: PayloadAction<{key: string; sample: ProfileSample}>) {
    const series = s.profileSeries[a.payload.key];
    if (series) recordProfileSample(series, a.payload.sample);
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
    if (n?.exposure) n.exposure.receivedSamples = (n.exposure.receivedSamples ?? 0) + a.payload.count;
  },
  exposureSegmentTimed(s, a: PayloadAction<{ id: string; elapsedMs: number }>) {
    const exposure = s.progress.find(node => node.id === a.payload.id)?.exposure;
    if (exposure) exposure.currentPassExposureMs = (exposure.currentPassExposureMs ?? 0) + a.payload.elapsedMs;
  },
  exposurePassCompleted(s, a: PayloadAction<string>) {
    const exposure = s.progress.find(node => node.id === a.payload)?.exposure;
    if (!exposure) return;
    exposure.completedPasses = (exposure.completedPasses ?? 0) + 1;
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
  exposureResumed(s) { if (s.phase === "paused") { s.phase = "running"; s.pausedAfterId = null; } },
  exposureStopping(s) { s.phase = "stopping"; s.pausedAfterId = null; },
  exposureFinished: {
    prepare(result: {phase: "completed" | "stopped" | "error"; error?: string}) {
      return {payload: {...result, at: Date.now()}};
    },
    reducer(s, a: PayloadAction<{phase: "completed" | "stopped" | "error"; error?: string; at: number}>) {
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
export const { setProfileCreation, setProfileCaptureInterval, setMillingChangeThresholdPercent, setMillingRegistrationResolution, setMillingDriftLimitUm, setMillingReferenceSelectionActive, setMillingReferenceSelection, setAdvancedMillingContext, setExposureMode, setExposureViewZoom, setExposureParallel, setExposureViewPauseSeconds, setExposurePauseAfterView, exposurePreparing, exposurePrepared, exposureStepStarted, exposureSamplesReceived, exposureSegmentTimed, exposurePassCompleted,
  exposureStepCompleted, exposureStepSkipped, exposureStopping, exposureFinished, exposureViewChanged, exposureViewExpectedSamples,
  exposureViewSamplesReceived, requestExposureView,
  exposurePaused, exposureResumed, millingProgressStarted, millingProgressUpdated, millingCorrectionApplied,
  setProfileExpanded, profileRunStarted, profileSampleRecorded } = slice.actions;
export default slice.reducer;
