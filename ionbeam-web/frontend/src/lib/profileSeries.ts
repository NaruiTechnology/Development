import { profileTransitionEvidence, type ProfileSample, type ProfileTransitionEvidence } from "./profileGray";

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

export interface ProfileControllerConfig {
  target: `frame:${number}` | `pass:${number}`;
  tolerance: number;
  extraPasses: number;
  /** Null means use the tolerance-derived guard; units follow the saved profile. */
  doseGuard: number | null;
}

export interface ProfileDocument {
  /** Pattern which produced the reference; absent on legacy plots. */
  patternKey?: string;
  samples: ProfileSample[];
  controller?: ProfileControllerConfig;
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

export interface ProfileSeries extends Omit<ProfileDocument, "transitionSettings"> {
  candidates: ProfileCandidate[];
  transitionSettings?: ProfileTransitionSettings;
}

export function profileTransitionSampleKey(sample: {replayIndex: number} | {pass: number}): ProfileTransitionSampleKey {
  return "replayIndex" in sample ? `frame:${sample.replayIndex}` : `pass:${sample.pass}`;
}

export function buildProfileSeries({samples, replayDepth, transitionSettings, patternKey, controller}: ProfileDocument): ProfileSeries {
  const series: ProfileSeries = {samples: [], candidates: [], replayDepth, patternKey, controller};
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

export function recordProfileSample(series: ProfileSeries, sample: ProfileSample) {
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

export interface SavedProfileRequest {
  endpoint: string;
  headers: Record<string, string>;
  /** Version of a plot the caller already holds. An unchanged plot is then not sent again. */
  version?: string;
}

export type SavedProfileResponse = {series: ProfileSeries | null; version?: string} | {notModified: true};
export type SavedProfileResult = SavedProfileResponse | {error: string};

export async function fetchSavedProfile({endpoint, headers, version}: SavedProfileRequest,
  signal?: AbortSignal): Promise<SavedProfileResponse> {
  const response = await fetch(endpoint, {cache: "no-store",
    headers: version ? {...headers, "If-None-Match": `"${version}"`} : headers, signal});
  if (version && response.status === 304) return {notModified: true};
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new Error(body?.error || response.statusText || `HTTP ${response.status}`);
  }
  const {document, version: current} = await response.json() as {document: ProfileDocument | null; version?: unknown};
  const series = Array.isArray(document?.samples) && document.samples.length > 0 ? buildProfileSeries(document) : null;
  return series && typeof current === "string" && current ? {series, version: current} : {series};
}
