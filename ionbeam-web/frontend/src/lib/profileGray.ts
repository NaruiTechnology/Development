import { scanAuthHeaders } from "./authIdentity";
import { apiUrl } from "./backendUrl";

const MAX_ANALYSIS_SIDE = 512;
const IMAGE_INTERVAL_MS = 1000;
const DEFAULT_STRIP = {left: 0.14, right: 0.86};
const REFERENCE_HISTORY_PAIRS = 5;
const MIN_HISTORY_PAIRS = 3;
const JUMP_NOISE_MULTIPLIER = 3;
const PERSISTENT_NOISE_MULTIPLIER = 2;
const REGION_COLUMNS = 4;

interface ProfileContrast {
  referenceRelativeGray: number | null;
  contrastJump: number | null;
  referenceThreshold: number | null;
}

export interface ProfileMeasurement extends ProfileContrast {
  grayLevel: number | null;
  regions: ProfileContrast[];
  alignmentUnavailable?: true;
}

export type ProfileSample = ProfileMeasurement & (
  {image: string; replayIndex: number; recordedDepthNM: number | null; technologyNodeNM?: number} |
  {pass: number; estimatedDepthNM: number | null});

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return (sorted[middle] + sorted[Math.ceil(sorted.length / 2) - 1]) / 2;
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
    return {
      grayLevel: signalGray === null ? null : this.toLookupGray(signalGray),
      ...compareSignal(whole.signal, previous?.whole.signal, signalGray, reference),
      referenceThreshold,
      regions,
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

async function pngPixels(response: Response, signal: AbortSignal) {
  const bitmap = await createImageBitmap(await response.blob());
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
    const gray = Float64Array.from({length: data.length / 4}, (_, index) => {
      const offset = index * 4;
      return (0.2126 * data[offset] + 0.7152 * data[offset + 1] + 0.0722 * data[offset + 2]) * data[offset + 3] / 255;
    });
    return {gray, width: canvas.width, height: canvas.height};
  } finally {
    bitmap.close();
  }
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

export async function replayProfileImages(signal: AbortSignal, onMeasurement: (sample: ProfileSample) => void) {
  const {images, depthsNM, technologyNodeNM} = await (await profileResponse("", signal)).json() as {
    images: string[]; depthsNM?: Record<string, number>; technologyNodeNM?: number;
  };
  if (!images.length) throw new Error("No PNG files found in ~/Pictures/Screenshots/Profile.");
  const comparison = new ProfileComparison();
  for (const [index, name] of images.entries()) {
    const response = await profileResponse(`/${encodeURIComponent(name)}`, signal);
    const {gray, width, height} = await pngPixels(response, signal);
    onMeasurement({image: name, replayIndex: index, recordedDepthNM: depthsNM?.[name] ?? null, technologyNodeNM,
      ...comparison.measure(gray, width, height)});
    if (index + 1 < images.length) await waitForNextImage(signal);
  }
}
