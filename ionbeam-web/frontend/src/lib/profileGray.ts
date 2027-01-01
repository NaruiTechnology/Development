import { AUTO_LEVELS, ROI_GRAY_FULL_SCALE, ROI_GRAY_SAMPLE_SCALE, applyGrayLut, grayHistogram, grayLevelLut, resolveLevels } from "./displayLevels";
import { sharpenGrayImage } from "./sharpenGray";
import { scanAuthHeaders } from "./authIdentity";
import { apiUrl } from "./backendUrl";
import { grayRangeMatches, nearestMetalByRatio, type BrightnessMaterial } from "./materialGrayLookup";

const MAX_ANALYSIS_SIDE = 512;
const IMAGE_INTERVAL_MS = 1000;
const DEFAULT_STRIP = {left: 0.14, right: 0.86};
const REFERENCE_HISTORY_PAIRS = 5;
const MIN_HISTORY_PAIRS = 3;
const JUMP_NOISE_MULTIPLIER = 3;
const PERSISTENT_NOISE_MULTIPLIER = 2;
const REGION_COLUMNS = 4;
// Metal-like contrast. Metal lines cover a minority of the window, so the window median stays on the dielectric
// and may never reach a metal gray range. The bright-to-dark ratio reduces sensitivity to gain changes.
const STRUCTURE_FLOOR_PERCENTILE = 0.1;
const STRUCTURE_PEAK_PERCENTILE = 0.9;
/** Weakest metal-to-dielectric brightness ratio accepted when the Materials table has no metal to derive it from (Al versus Si). */
export const DEFAULT_METAL_RATIO = 1.47;
export const MIN_METAL_RELIEF = 12;
const MIN_BRIGHT_FRACTION = 0.1;
const MAX_BRIGHT_FRACTION = 0.9;

interface ProfileContrast {
  referenceRelativeGray: number | null;
  contrastJump: number | null;
  referenceThreshold: number | null;
}

/** Distribution of the signal window in gray levels (0-255). Absent from plots saved before metal detection. */
export interface ProfileStructure {
  /** 10th percentile: the dark dielectric floor. */
  floor: number;
  /** 90th percentile: the bright lines, when present. */
  peak: number;
  /** Share of window pixels at or above the midpoint of floor and peak (raw samples, before scaling). */
  brightFraction: number;
  /** Repeated ridge or valley prominence across columns and rows, in gray levels. */
  stripeX?: number;
  stripeY?: number;
}

export interface ProfileMeasurement extends ProfileContrast {
  grayLevel: number | null;
  regions: ProfileContrast[];
  structure?: ProfileStructure;
  alignmentUnavailable?: true;
  /** Gray selection actually applied to this pass, absent on unfiltered profiles. */
  grayFilter?: import("./grayLevelFilter").ProfileFilterAction;
  /** Saved material choices. When omitted, match against the current catalogue. */
  materialMatches?: string[];
  /** Simulation-only fixture used to produce this measurement. */
  fixtureImage?: {name: string; data: string; width?: number; height?: number};
  /** Stored 16-bit raster (and LiveView) of a production capture. */
  frame?: {id: string; runId: string};
  /** Raw detector image and calibrated capture bounds at a metal-layer onset. */
  snapshot?: {id?: string; source?: "liveview" | "fixture"; fixtureName?: string; image: string; width: number; height: number; bounds: {x_start: number; x_end: number; y_start: number; y_end: number} | null;
    displayBounds?: {x_start: number; x_end: number; y_start: number; y_end: number}};
}

export type ProfileSample = ProfileMeasurement & (
  {image: string; imageData?: string; imageWidth?: number; imageHeight?: number; replayIndex: number; recordedDepthNM: number | null; technologyNodeNM?: number} |
  {pass: number; estimatedDepthNM: number | null; cumulativeDose?: number | null});

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return (sorted[middle] + sorted[Math.ceil(sorted.length / 2) - 1]) / 2;
}

// Project along each axis in three independent bands. Two separated bars must
// each stand out from both shoulders in every band, rejecting rims and specks.
function stripeProminence(values: number[], columns: number, vertical: boolean, toGray: (v: number) => number) {
  const rows = values.length / columns;
  const length = vertical ? columns : rows, cross = vertical ? rows : columns;
  const bins = 24;
  if (length < bins || cross < 12) return 0;
  const sums = new Float64Array(3 * bins);
  const counts = new Uint32Array(3 * bins);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      const band = Math.floor((vertical ? y : x) * 3 / cross);
      const bin = Math.floor((vertical ? x : y) * bins / length);
      const i = band * bins + bin;
      if (!Number.isFinite(values[y * columns + x])) continue;
      sums[i] += values[y * columns + x];
      counts[i]++;
    }
  }
  const means = sums.map((v, i) => counts[i] ? toGray(v / counts[i]) : NaN);
  let best = 0;
  for (const sign of [-1, 1]) {
    const strengths: number[] = [];
    for (let i = 2; i < bins - 2; i++) {
      let strength = Infinity;
      for (let j = i; j < means.length; j += bins) {
        if (![means[j], means[j - 2], means[j + 2]].every(Number.isFinite)) { strength = 0; break; }
        strength = Math.min(strength, sign * (means[j] - means[j - 2]), sign * (means[j] - means[j + 2]));
      }
      for (let k = 0; k <= strengths.length - 4; k++) best = Math.max(best, Math.min(strength, strengths[k]));
      strengths.push(strength);
    }
  }
  return best;
}

function signalStructure(pixels: ArrayLike<number>, width: number, height: number, strip: typeof DEFAULT_STRIP,
  top: number, bottom: number, toGray: (value: number) => number, valid?: Uint8Array): ProfileStructure | undefined {
  const stride = valid ? 1 : Math.max(1, Math.ceil(width / MAX_ANALYSIS_SIDE));
  const rowStep = valid ? 1 : Math.max(1, Math.ceil(height / MAX_ANALYSIS_SIDE));
  const left = Math.round(strip.left * width);
  const right = Math.round(strip.right * width);
  const values: number[] = [];
  for (let y = top; y < bottom; y += rowStep) {
    for (let x = left; x < right; x += stride) {
      const i = y * width + x;
      values.push(valid && !valid[i] ? NaN : pixels[i]);
    }
  }
  if (values.length < 16) return undefined;
  const columns = Math.ceil((right - left) / stride);
  // Process a separate copy for geometry only. Never feed enhanced pixels
  // back to the calibrated gray, contrast, Z-score or endpoint measurements.
  const measured = valid ? values.filter(Number.isFinite) : values;
  if (measured.length < 16) return undefined;
  const rgba = new Uint8ClampedArray(values.length * 4);
  for (let i = 0; i < values.length; i++) {
    if (!Number.isFinite(values[i])) continue;
    const p = 4 * i;
    rgba[p] = rgba[p + 1] = rgba[p + 2] = toGray(values[i]);
    rgba[p + 3] = 255;
  }
  const levels = resolveLevels(grayHistogram(rgba), AUTO_LEVELS, ROI_GRAY_FULL_SCALE);
  applyGrayLut(rgba, grayLevelLut(levels));
  if (measured.length === values.length) sharpenGrayImage(rgba, columns, values.length / columns, 50);
  const enhanced = values.map((value, i) => Number.isFinite(value) ? rgba[4 * i] : NaN);
  // Undo per-image gain for prominence comparisons across successive frames.
  const restore = (v: number) => Math.round((levels.low + v * (levels.high - levels.low) / 255) / ROI_GRAY_SAMPLE_SCALE);
  const stripeX = stripeProminence(enhanced, columns, true, restore);
  const stripeY = stripeProminence(enhanced, columns, false, restore);
  measured.sort((a, b) => a - b);
  const at = (fraction: number) => measured[Math.floor(fraction * (measured.length - 1))];
  const floor = at(STRUCTURE_FLOOR_PERCENTILE), peak = at(STRUCTURE_PEAK_PERCENTILE);
  const middle = (floor + peak) / 2;
  let bright = measured.length;
  while (bright > 0 && measured[bright - 1] >= middle) bright--;
  return {stripeX, stripeY, floor: toGray(floor), peak: toGray(peak), brightFraction: (measured.length - bright) / measured.length};
}

function horizontalStrip(pixels: ArrayLike<number>, width: number, height: number, strip: typeof DEFAULT_STRIP,
  top: number, bottom: number) {
  const stride = Math.max(1, Math.ceil(width / MAX_ANALYSIS_SIDE));
  const rowStep = Math.max(1, Math.ceil(height / MAX_ANALYSIS_SIDE));
  const left = Math.round(strip.left * width);
  const right = Math.round(strip.right * width);
  const gap = Math.ceil(width * 0.025);
  const columns = (start: number, stop: number) => {
    const result: number[] = [];
    for (let x = start; x + stride <= stop; x += stride) {
      let sum = 0, rows = 0;
      for (let y = top; y < bottom; y += rowStep) {
        for (let dx = 0; dx < stride; dx++) sum += pixels[y * width + x + dx];
        rows++;
      }
      result.push(sum / (rows * stride));
    }
    return result;
  };
  return {
    signal: columns(left, right),
    reference: [...columns(0, left - gap), ...columns(right + gap, width)],
  };
}

type Strip = ReturnType<typeof horizontalStrip>;

function compareReference(current: number[], previous?: number[]) {
  const gray = current.length >= 4 ? median(current) : null;
  if (!previous || !current.length) return {gray, offset: 0, noise: null};
  const changes = current.map((value, i) => value - previous[i]);
  const offset = median(changes);
  const noise = gray === null ? null : 1.4826 * median(changes.map(value => Math.abs(value - offset)));
  return {gray, offset, noise};
}

function compareSignal(current: number[], previous: number[] | undefined, signalGray: number | null,
  reference: ReturnType<typeof compareReference>) {
  return {
    referenceRelativeGray: signalGray === null || reference.gray === null ? null : signalGray - reference.gray,
    contrastJump: previous && current.length
      ? median(current.map((value, i) => value - previous[i])) - reference.offset : null,
  };
}

/** Baseline frames can lack contrast metrics while still having a valid gray level. */
export function confirmProfileSave(document: unknown, message: (missing: number, total: number) => string): boolean {
  const samples = (document as {samples?: unknown} | null)?.samples;
  if (!Array.isArray(samples)) return true; // Schema validation reports malformed documents.
  const missing = samples.filter(sample => sample?.alignmentUnavailable || sample?.grayLevel == null).length;
  return !missing || window.confirm(message(missing, samples.length));
}

/** LiveView has no reference margins. Compare only overlapping detector pixels. */
export function measureLiveFootprint(gray: Uint8Array, valid: Uint8Array, resolution: number,
  previous?: {gray: Uint8Array; valid: Uint8Array}): ProfileMeasurement {
  const levels: number[] = [];
  const differences: number[] = [];
  for (let i = 0; i < gray.length; i++) {
    if (!valid[i]) continue;
    levels.push(gray[i]);
    if (previous?.valid[i]) differences.push(gray[i] - previous.gray[i]);
  }
  return {
    grayLevel: levels.length ? median(levels) : null,
    referenceRelativeGray: null, referenceThreshold: null, regions: [],
    contrastJump: differences.length ? median(differences) : null,
    structure: signalStructure(gray, resolution, resolution, {left: 0, right: 1}, 0, resolution, Math.round, valid),
  };
}

export class ProfileComparison {
  private previous: {whole: Strip; bands: Strip[]} | undefined;
  private dimensions: string | undefined;
  private referenceNoise: number[] = [];

  constructor(private readonly toLookupGray: (value: number) => number = Math.round) {}

  alignmentGap(): ProfileMeasurement {
    this.previous = undefined;
    this.referenceNoise = [];
    return {grayLevel: null, referenceRelativeGray: null, contrastJump: null, referenceThreshold: null,
      regions: [], alignmentUnavailable: true};
  }

  measure(pixels: ArrayLike<number>, width: number, height: number, strip = DEFAULT_STRIP): ProfileMeasurement {
    const top = Math.floor(height / 4);
    const bottom = Math.ceil(3 * height / 4);
    const middle = Math.floor((top + bottom) / 2);
    const whole = horizontalStrip(pixels, width, height, strip, top, bottom);
    const bands = middle - top >= 4 && whole.signal.length >= 4 * REGION_COLUMNS
      ? [horizontalStrip(pixels, width, height, strip, top, middle),
        horizontalStrip(pixels, width, height, strip, middle, bottom)] : [];
    const dimensions = [width, height, strip.left, strip.right].join(":");
    if (dimensions !== this.dimensions) {
      this.previous = undefined;
      this.referenceNoise = [];
    }
    const previous = this.previous;
    this.dimensions = dimensions;
    this.previous = {whole, bands};
    const signalGray = whole.signal.length ? median(whole.signal) : null;
    const reference = compareReference(whole.reference, previous?.whole.reference);
    let referenceThreshold: number | null = null;
    if (reference.noise !== null) {
      // The current pair sees sudden disturbances. Recent pairs keep an
      // unusually quiet pair from dropping the limit in a noisy sequence.
      const recentNoise = this.referenceNoise.length >= MIN_HISTORY_PAIRS ? median(this.referenceNoise) : 0;
      referenceThreshold = Math.max(1, JUMP_NOISE_MULTIPLIER * Math.max(reference.noise, recentNoise));
      this.referenceNoise.push(reference.noise);
      if (this.referenceNoise.length > REFERENCE_HISTORY_PAIRS) this.referenceNoise.shift();
    }
    const regions = bands.flatMap((band, row) => {
      const previousBand = previous?.bands[row];
      const localReference = compareReference(band.reference, previousBand?.reference);
      const limit = localReference.noise === null || referenceThreshold === null ? null :
        Math.max(referenceThreshold, JUMP_NOISE_MULTIPLIER * localReference.noise);
      return Array.from({length: REGION_COLUMNS}, (_, column) => {
        const left = Math.floor(column * band.signal.length / REGION_COLUMNS);
        const right = Math.floor((column + 1) * band.signal.length / REGION_COLUMNS);
        const signal = band.signal.slice(left, right);
        return {...compareSignal(signal, previousBand?.signal.slice(left, right), median(signal), localReference),
          referenceThreshold: limit};
      });
    });
    const structure = signalStructure(pixels, width, height, strip, top, bottom, this.toLookupGray);
    return {
      grayLevel: signalGray === null ? null : this.toLookupGray(signalGray),
      ...compareSignal(whole.signal, previous?.whole.signal, signalGray, reference),
      referenceThreshold,
      regions,
      ...(structure ? {structure} : {}),
    };
  }
}

function profileStepWindow(samples: readonly ProfileContrast[], index: number) {
  if (index < 2 || index + 1 >= samples.length) return null;
  const window = samples.slice(index - 2, index + 2);
  if (window.slice(1).some(sample => sample.contrastJump === null)) return null;
  const [beforeFirst, beforeLast, afterFirst, afterLast] = window.map(sample => sample.referenceRelativeGray);
  if (beforeFirst === null || beforeLast === null || afterFirst === null || afterLast === null) return null;
  return {beforeFirst, beforeLast, afterFirst, afterLast};
}

/** Two-frame means before and after a candidate boundary, using the same fixed acquisition window. */
export function profileStepResponse(samples: readonly ProfileSample[], index: number): number | null {
  const window = profileStepWindow(samples, index);
  return window ? (window.afterFirst + window.afterLast - window.beforeFirst - window.beforeLast) / 2 : null;
}

function persistentStep(samples: readonly ProfileContrast[], index: number, minimumJumpFraction: number): number | null {
  const {contrastJump, referenceThreshold} = samples[index];
  if (contrastJump === null || referenceThreshold === null) return null;
  const lowerLimit = Math.max(1, referenceThreshold * PERSISTENT_NOISE_MULTIPLIER / JUMP_NOISE_MULTIPLIER);
  if (Math.abs(contrastJump) < lowerLimit * minimumJumpFraction) return null;

  const window = profileStepWindow(samples, index);
  const nextThreshold = samples[index + 1]?.referenceThreshold;
  if (!window || nextThreshold == null || Math.abs(window.beforeLast - window.beforeFirst) > lowerLimit) return null;
  const baseline = (window.beforeFirst + window.beforeLast) / 2;
  const direction = Math.sign(contrastJump);
  const nextLimit = Math.max(lowerLimit, nextThreshold * PERSISTENT_NOISE_MULTIPLIER / JUMP_NOISE_MULTIPLIER);
  return direction * (window.afterFirst - baseline) >= lowerLimit &&
    direction * (window.afterLast - baseline) >= nextLimit
    ? (window.afterFirst + window.afterLast) / 2 - baseline : null;
}

/** A regional candidate needs same-direction persistence in two edge-sharing tiles. */
export function profileRegionalTransition(samples: readonly ProfileSample[], index: number) {
  if (index < 2 || index + 1 >= samples.length) return null;
  const window = samples.slice(index - 2, index + 2);
  if (window.some(sample => sample.regions.length !== 2 * REGION_COLUMNS)) return null;
  const steps = samples[index].regions.map((_, tile) =>
    persistentStep(window.map(sample => sample.regions[tile]), 2, 0.5));
  const supported = steps.flatMap((step, tile) => {
    if (step === null) return [];
    const column = tile % REGION_COLUMNS;
    const oppositeRow = (tile + REGION_COLUMNS) % steps.length;
    const neighbors = [steps[oppositeRow]];
    if (column > 0) neighbors.push(steps[tile - 1]);
    if (column < REGION_COLUMNS - 1) neighbors.push(steps[tile + 1]);
    return neighbors.some(other => other !== null && Math.sign(other) === Math.sign(step))
      ? [{step, score: Math.abs(step) / window[2].regions[tile].referenceThreshold!}] : [];
  });
  if (!supported.length) return null;
  const strongest = supported.reduce((peak, tile) => tile.score > peak.score ? tile : peak);
  return {tiles: supported.length, ...strongest};
}

export type ProfileTransitionKind = "jump" | "persistent" | "regional";

export interface ProfileTransitionEvidence {
  kind: ProfileTransitionKind;
  score: number;
  confirmed: boolean;
}

export function profileTransitionEvidence(samples: readonly ProfileSample[], index: number): ProfileTransitionEvidence | null {
  const {contrastJump, referenceThreshold} = samples[index];
  if (contrastJump === null || referenceThreshold === null) return null;
  const sustained = persistentStep(samples, index, 1);
  const regional = profileRegionalTransition(samples, index);
  const score = Math.abs(contrastJump) / referenceThreshold;
  if (score >= 1) return {kind: "jump", score,
    confirmed: sustained !== null || (regional !== null && Math.sign(regional.step) === Math.sign(contrastJump))};
  if (sustained !== null) return {kind: "persistent", score: Math.abs(sustained) / referenceThreshold, confirmed: true};
  return regional && {kind: "regional", score: regional.score, confirmed: true};
}

/** Inspect the current and preceding sample: persistence evidence can arrive one frame later. */
export function profileSnapshotCandidateIndices(samples: readonly ProfileSample[], metalOnsets: readonly boolean[]): number[] {
  const candidates: number[] = [];
  for (let index = Math.max(0, samples.length - 2); index < samples.length; index++) {
    const axis = stripePair(samples, index);
    // Save a new stripe run once, not every pair along a plateau.
    if (metalOnsets[index] || (axis && axis !== stripePair(samples, index - 1)) ||
        profileTransitionEvidence(samples, index)) candidates.push(index);
  }
  return candidates;
}

export interface ProfileMetalContrast {
  /** Bright lines relative to the dark floor, peak / floor. */
  ratio: number;
  /** Peak minus floor in gray levels. */
  relief: number;
  /** A single frame uses brightness. Sequence evidence also includes stripe structure. */
  metalLike: boolean;
}

export function profileMetalContrast(sample: ProfileSample | undefined, minimumRatio = DEFAULT_METAL_RATIO): ProfileMetalContrast | null {
  const structure = sample?.structure;
  if (!structure) return null;
  const ratio = structure.peak / Math.max(structure.floor, 1);
  const relief = structure.peak - structure.floor;
  return {ratio, relief, metalLike: ratio >= minimumRatio && relief >= MIN_METAL_RELIEF &&
    structure.brightFraction >= MIN_BRIGHT_FRACTION && structure.brightFraction <= MAX_BRIGHT_FRACTION};
}

export function closestProfileMaterial(sample: ProfileSample | undefined, materials: readonly BrightnessMaterial[],
  minimumMetalRatio: number): string {
  const contrast = profileMetalContrast(sample, minimumMetalRatio);
  const metal = contrast?.metalLike ? nearestMetalByRatio(contrast.ratio, materials) : null;
  return metal?.name ?? grayRangeMatches(sample?.grayLevel ?? null, materials)[0]?.name ?? "";
}

export interface ProfileMetalEvidence extends ProfileMetalContrast {
  /** Last frame with a usable metal-contrast measurement. */
  previousMeasuredIndex: number | null;
  /** Entry from a nonmetal frame or a sustained change of stripe direction. */
  onset: boolean;
  /** Dominant direction of repeated spatial evidence. */
  stripeAxis?: "X" | "Y";
  /** Three consecutive brightness positives independently support this layer. */
  contrastConfirmed: boolean;
  /** Confirmation belongs to the first sample of the run. */
  confirmed: boolean;
}

type StripeAxis = "X" | "Y";

// Score both projections for every measurement. Normalize stripe prominence and
// histogram relief separately so neither can overwhelm the other.
function stripeScore(sample: ProfileSample | undefined, axis: StripeAxis): number {
  const s = sample?.structure;
  if (!s || sample?.alignmentUnavailable ||
      s.brightFraction < MIN_BRIGHT_FRACTION || s.brightFraction > MAX_BRIGHT_FRACTION) return 0;
  const strength = (axis === "X" ? s.stripeX : s.stripeY) ?? 0;
  const relief = s.peak - s.floor;
  if (strength < 3 || relief < 8) return 0;
  return 0.6 * Math.min(1, strength / 6) + 0.4 * Math.min(1, relief / MIN_METAL_RELIEF);
}

// Require support on the same axis, in either order. Two moderate but
// persistent frames can also qualify. Do not bridge missing measurements.
function stripePair(samples: readonly ProfileSample[], i: number): StripeAxis | undefined {
  const a = samples[i], b = samples[i + 1];
  if (!a?.structure || !b?.structure) return;
  let best: StripeAxis | undefined;
  let bestScore = 0;
  for (const axis of ["X", "Y"] as const) {
    const left = stripeScore(a, axis), right = stripeScore(b, axis);
    if (Math.min(left, right) < 0.55) continue;
    if (Math.max(left, right) < 0.9 && Math.min(left, right) < 0.8) continue;
    if (left + right > bestScore) {
      bestScore = left + right;
      best = axis;
    }
  }
  return best;
}

/**
 * Metal exposure can be supported by sustained brightness or repeated X/Y structure.
 * Frames without a measurement (alignment gaps, plots saved earlier) are skipped when looking for the preceding frame.
 */
export function profileMetalEvidence(samples: readonly ProfileSample[], index: number,
  minimumRatio = DEFAULT_METAL_RATIO): ProfileMetalEvidence | null {
  return profileMetalEvidenceSeries(samples, minimumRatio)[index] ?? null;
}

/** Count consecutive measured positives backward, then locate onsets forward. */
export function profileMetalEvidenceSeries(samples: readonly ProfileSample[],
  minimumRatio = DEFAULT_METAL_RATIO): (ProfileMetalEvidence | null)[] {
  const contrasts = samples.map(sample => profileMetalContrast(sample, minimumRatio));
  const axes = samples.map((_, index) => stripePair(samples, index));
  const confirmed = new Array<boolean>(samples.length);
  const contrastConfirmed = new Array<boolean>(samples.length);
  let streak = 0, brightStreak = 0;
  for (let index = samples.length - 1; index >= 0; index--) {
    const contrast = contrasts[index];
    // A shared stripe supports both measurements. Keep the independent
    // brightness streak for the stricter Via boundary rule.
    if (contrast) {
      brightStreak = contrast.metalLike ? brightStreak + 1 : 0;
      streak = contrast.metalLike || axes[index - 1] || axes[index] ? streak + 1 : 0;
    }
    contrastConfirmed[index] = brightStreak >= 3;
    confirmed[index] = streak >= 3;
  }
  let previous: ProfileMetalEvidence | null = null;
  let previousMeasuredIndex: number | null = null;
  return contrasts.map((contrast, index) => {
    if (!contrast) return null;
    const stripeAxis = axes[index - 1] ?? axes[index];
    // An axis change needs two non-overlapping pairs. A mixed frame alone
    // must not split a continuous layer or consume another metal number.
    const rotated = !!axes[index] && !axes[index - 1] && !!axes[index - 2] && axes[index - 2] !== axes[index];
    const metalLike = contrast.metalLike || !!stripeAxis;
    const onset = metalLike && (previous?.metalLike === false || rotated);
    const initial = previousMeasuredIndex === null;
    const stripeConfirmed = !!axes[index] && (initial || (onset && previousMeasuredIndex === index - 1));
    const evidence: ProfileMetalEvidence = {...contrast, previousMeasuredIndex, metalLike,
      ...(stripeAxis ? {stripeAxis} : {}),
      onset, contrastConfirmed: contrastConfirmed[index],
      confirmed: confirmed[index] || stripeConfirmed};
    previous = evidence;
    previousMeasuredIndex = index;
    return evidence;
  });
}

async function profileResponse(path: string, signal: AbortSignal) {
  const response = await fetch(apiUrl(`/api/processing/profile-images${path}`), {
    cache: "no-store", headers: scanAuthHeaders(), signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(detail?.error ?? `Could not load Profile images (HTTP ${response.status}).`);
  }
  return response;
}

async function pngPixels(blob: Blob, signal: AbortSignal) {
  const bitmap = await createImageBitmap(blob);
  try {
    signal.throwIfAborted();
    const scale = Math.min(1, MAX_ANALYSIS_SIDE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Could not read Profile image pixels.");
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const {data} = context.getImageData(0, 0, canvas.width, canvas.height);
    // Plain loop: Float64Array.from with a mapping callback made one function call per pixel.
    const gray = new Float64Array(data.length / 4);
    for (let index = 0, offset = 0; index < gray.length; index++, offset += 4)
      gray[index] = (0.2126 * data[offset] + 0.7152 * data[offset + 1] + 0.0722 * data[offset + 2]) * data[offset + 3] / 255;
    return {gray, width: canvas.width, height: canvas.height, sourceWidth: bitmap.width, sourceHeight: bitmap.height};
  } finally {
    bitmap.close();
  }
}

/** Restore missing geometry on old replay plots without changing the recorded signals. */
export async function restoreReplayStructure(samples: ProfileSample[], signal: AbortSignal): Promise<boolean> {
  const pending = samples.filter(sample => "image" in sample && !sample.alignmentUnavailable &&
    sample.grayLevel != null && (sample.structure?.stripeX == null || sample.structure.stripeY == null));
  if (!pending.length) return true;
  if (typeof createImageBitmap !== "function") return false;
  const measured = new Map<string, ProfileMeasurement>();
  let complete = true;
  for (const sample of pending) {
    if (!("image" in sample)) continue;
    signal.throwIfAborted();
    const key = sample.imageData ?? sample.image;
    try {
      let frame = measured.get(key);
      if (!frame) {
        let blob: Blob;
        if (sample.imageData) {
          const prefix = "data:image/png;base64,";
          if (!sample.imageData.startsWith(prefix)) return false;
          const bytes = Uint8Array.from(atob(sample.imageData.slice(prefix.length)), c => c.charCodeAt(0));
          blob = new Blob([bytes], {type: "image/png"});
        } else {
          const response = await profileResponse(`/${encodeURIComponent(sample.image)}`, signal);
          blob = await response.blob();
        }
        const {gray, width, height} = await pngPixels(blob, signal);
        frame = new ProfileComparison().measure(gray, width, height);
        measured.set(key, frame);
      }
      const old = sample.structure, current = frame.structure;
      // Filenames may be reused. Check the saved signal and all available
      // distribution measurements, allowing for two-decimal storage.
      if (!current || frame.grayLevel !== sample.grayLevel || (old &&
          (old.floor !== current.floor || old.peak !== current.peak ||
            Math.abs(old.brightFraction - current.brightFraction) > 0.00501))) {
        complete = false;
        continue;
      }
      sample.structure = old ? {...old, stripeX: current.stripeX, stripeY: current.stripeY} : current;
    } catch {
      signal.throwIfAborted();
      // A missing or undecodable PNG must not prevent opening a saved plot.
      complete = false;
    }
  }
  return complete;
}

async function fixtureFrame(response: Response, signal: AbortSignal) {
  const blob = await response.blob();
  const [decoded, buffer] = await Promise.all([pngPixels(blob, signal), blob.arrayBuffer()]);
  signal.throwIfAborted();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 8192)
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return {...decoded, imageData: `data:image/png;base64,${btoa(binary)}`};
}

function waitForNextImage(signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, IMAGE_INTERVAL_MS);
    signal.addEventListener("abort", abort, {once: true});
  });
}

export async function replayProfileImages(signal: AbortSignal, onMeasurement: (sample: ProfileSample, gray: Float64Array, width: number, height: number, final:boolean) => void, repeat = 1) {
  const {images, depthsNM, technologyNodeNM} = await (await profileResponse("", signal)).json() as {
    images: string[]; depthsNM?: Record<string, number>; technologyNodeNM?: number;
  };
  if (!images.length) throw new Error("No PNG files found in unitest/Profile.");
  const comparison = new ProfileComparison();
  const repeatCount = Number.isSafeInteger(repeat) ? Math.min(1000, Math.max(1, repeat)) : 1;
  // Repeated cycles reuse decoded frames instead of downloading and decoding every PNG again.
  // Measurements are still taken per cycle because the comparison carries state between frames.
  const decoded = repeatCount > 1 ? new Map<number, ReturnType<typeof fixtureFrame>>() : null;
  const frame = (index: number) => {
    const cached = decoded?.get(index);
    if (cached) return cached;
    const loading = profileResponse(`/${encodeURIComponent(images[index])}`, signal)
      .then(response => fixtureFrame(response, signal));
    // A prefetched frame can fail after Stop; the awaiting loop reports errors, not the prefetch.
    loading.catch(() => {});
    decoded?.set(index, loading);
    return loading;
  };
  let next = frame(0);
  for (let cycle = 0; cycle < repeatCount; cycle++) {
    for (const [index, name] of images.entries()) {
      const {gray, width, height, sourceWidth, sourceHeight, imageData} = await next;
      await onMeasurement({image: name, replayIndex: cycle * images.length + index, recordedDepthNM: depthsNM?.[name] ?? null, technologyNodeNM,
        imageData, imageWidth: sourceWidth, imageHeight: sourceHeight, ...comparison.measure(gray, width, height)}, gray, width, height, index+1 === images.length && cycle+1 === repeatCount);
      if (index + 1 < images.length || cycle + 1 < repeatCount) {
        // Fetch and decode the next frame while the replay interval elapses.
        next = frame((index + 1) % images.length);
        await waitForNextImage(signal);
      }
    }
  }
}

/** Load a simulation-only specimen. Callers must enforce the simulation and test gates. */
export async function loadVirtualProfileSpecimen(signal: AbortSignal) {
  const {images} = await (await profileResponse("", signal)).json() as {images: string[]};
  if (!images.length) throw new Error("No Profile specimen images are available.");
  const frames = await Promise.all(images.map(name => profileResponse(`/${encodeURIComponent(name)}`, signal)
    .then(response => fixtureFrame(response, signal))));
  const comparison = new ProfileComparison();
  return {count: frames.length, measure(pass: number, passesPerFrame: number) {
    const index = Math.min(frames.length - 1, Math.floor(pass / passesPerFrame));
    const frame = frames[index];
    return {frame: index + 1, image: images[index], imageData: frame.imageData, imageWidth: frame.sourceWidth, imageHeight: frame.sourceHeight,
      measurement: comparison.measure(frame.gray, frame.width, frame.height)};
  }};
}
