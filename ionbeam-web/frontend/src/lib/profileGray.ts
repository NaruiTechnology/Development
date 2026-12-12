import { scanAuthHeaders } from "./authIdentity";
import { apiUrl } from "./backendUrl";
import { nearestGrayMaterials, nearestMetalByRatio, type BrightnessMaterial } from "./materialGrayLookup";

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
const MIN_METAL_RELIEF = 12;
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
}

export interface ProfileMeasurement extends ProfileContrast {
  grayLevel: number | null;
  regions: ProfileContrast[];
  structure?: ProfileStructure;
  alignmentUnavailable?: true;
  /** Saved material choices. When omitted, match against the current catalogue. */
  materialMatches?: string[];
  /** Simulation-only fixture used to produce this measurement. */
  fixtureImage?: {name: string; data: string; width?: number; height?: number};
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

function signalStructure(pixels: ArrayLike<number>, width: number, height: number, strip: typeof DEFAULT_STRIP,
  top: number, bottom: number, toGray: (value: number) => number): ProfileStructure | undefined {
  const stride = Math.max(1, Math.ceil(width / MAX_ANALYSIS_SIDE));
  const rowStep = Math.max(1, Math.ceil(height / MAX_ANALYSIS_SIDE));
  const left = Math.round(strip.left * width);
  const right = Math.round(strip.right * width);
  const values: number[] = [];
  for (let y = top; y < bottom; y += rowStep) {
    for (let x = left; x < right; x += stride) values.push(pixels[y * width + x]);
  }
  if (values.length < 16) return undefined;
  values.sort((a, b) => a - b);
  const at = (fraction: number) => values[Math.floor(fraction * (values.length - 1))];
  const floor = at(STRUCTURE_FLOOR_PERCENTILE), peak = at(STRUCTURE_PEAK_PERCENTILE);
  const middle = (floor + peak) / 2;
  let bright = values.length;
  while (bright > 0 && values[bright - 1] >= middle) bright--;
  return {floor: toGray(floor), peak: toGray(peak), brightFraction: (values.length - bright) / values.length};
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
    if (metalOnsets[index] || profileTransitionEvidence(samples, index)) candidates.push(index);
  }
  return candidates;
}

export interface ProfileMetalContrast {
  /** Bright lines relative to the dark floor, peak / floor. */
  ratio: number;
  /** Peak minus floor in gray levels. */
  relief: number;
  /** The ratio reaches the weakest metal and the window holds both a dark and a bright population. */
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
  return metal?.name ?? nearestGrayMaterials(sample?.grayLevel ?? null, materials)?.materials[0]?.name ?? "";
}

export interface ProfileMetalEvidence extends ProfileMetalContrast {
  /** Last frame with a usable metal-contrast measurement. */
  previousMeasuredIndex: number | null;
  /** First metal-like frame after frames that were not. */
  onset: boolean;
  /** Whether the next measured frame supports the contrast. The latest measurement has no follow-up yet. */
  confirmed: boolean;
}

/**
 * Metal layer exposure is the frame where bright metal lines first stand out from the dark dielectric floor.
 * Frames without a measurement (alignment gaps, plots saved earlier) are skipped when looking for the preceding frame.
 */
export function profileMetalEvidence(samples: readonly ProfileSample[], index: number,
  minimumRatio = DEFAULT_METAL_RATIO): ProfileMetalEvidence | null {
  const contrast = profileMetalContrast(samples[index], minimumRatio);
  if (!contrast) return null;
  let previous: ProfileMetalContrast | null = null;
  let previousMeasuredIndex: number | null = null;
  for (let before = index - 1; before >= 0 && !previous; before--) {
    previous = profileMetalContrast(samples[before], minimumRatio);
    if (previous) previousMeasuredIndex = before;
  }
  let next: ProfileMetalContrast | null = null;
  for (let after = index + 1; after < samples.length && !next; after++) next = profileMetalContrast(samples[after], minimumRatio);
  return {...contrast, previousMeasuredIndex, onset: contrast.metalLike && previous?.metalLike === false,
    confirmed: contrast.metalLike && (next === null || next.metalLike)};
}

/**
 * profileMetalEvidence for every frame in one linear pass. Each frame's contrast is computed once and the
 * nearest measured neighbours are carried forward and backward, instead of rescanning per frame on each render.
 */
export function profileMetalEvidenceSeries(samples: readonly ProfileSample[],
  minimumRatio = DEFAULT_METAL_RATIO): (ProfileMetalEvidence | null)[] {
  const contrasts = samples.map(sample => profileMetalContrast(sample, minimumRatio));
  const nextMeasured: (ProfileMetalContrast | null)[] = new Array(samples.length);
  let next: ProfileMetalContrast | null = null;
  for (let index = samples.length - 1; index >= 0; index--) {
    nextMeasured[index] = next;
    next = contrasts[index] ?? next;
  }
  let previous: ProfileMetalContrast | null = null;
  let previousMeasuredIndex: number | null = null;
  return contrasts.map((contrast, index) => {
    if (!contrast) return null;
    const following = nextMeasured[index];
    const evidence: ProfileMetalEvidence = {...contrast, previousMeasuredIndex,
      onset: contrast.metalLike && previous?.metalLike === false,
      confirmed: contrast.metalLike && (following === null || following.metalLike)};
    previous = contrast;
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

export async function replayProfileImages(signal: AbortSignal, onMeasurement: (sample: ProfileSample) => void, repeat = 1) {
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
      onMeasurement({image: name, replayIndex: cycle * images.length + index, recordedDepthNM: depthsNM?.[name] ?? null, technologyNodeNM,
        imageData, imageWidth: sourceWidth, imageHeight: sourceHeight, ...comparison.measure(gray, width, height)});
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
