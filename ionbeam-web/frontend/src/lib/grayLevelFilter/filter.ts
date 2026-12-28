import type {LatticeShapeRequest, ROIRequest, VectorRequest} from "../../types/api";
import {MIN_METAL_RELIEF, profileMetalEvidenceSeries, type ProfileSample} from "../profileGray";
import {liveStatistics, LIVE_FULL_SCALE} from "../liveContrast";
import {millingShapeContains} from "../millingLiveView";
import {dacCodePitch} from "../pixelSize";
import type {MillingFrame} from "../../store/imageSlice";
import {scaleScanSample} from "../scanSamples";

export type ProfileFilterAction = {mode: "open"} | {mode: "skip" | "sputt"; threshold: number};
export interface ProfileFilterPreview {
  pass: number;
  replay?: string;
  previewOnly?: boolean;
  bounds?: ROIRequest;
  action: ProfileFilterAction;
  resolution: number;
  mask: string;
  histogram: number[];
  protectedFraction: number;
  live: {mean: number; sigma: number} | null;
}

export interface ProfileFilterDecision {
  preview: Omit<ProfileFilterPreview, "pass">;
  action: ProfileFilterAction;
  request: Pick<VectorRequest, "feedback_mode" | "profile_gray_mask" | "gray_level_range" | "gray_level_skipped">;
}

function encodeGray(gray: Uint8Array) {
  let binary = "";
  for (let i = 0; i < gray.length; i += 4096)
    binary += String.fromCharCode(...gray.subarray(i, i + 4096));
  return btoa(binary);
}

/** Mirror the service's nearest-sample UQ8.8 lookup in nominal DAC coordinates.
 * Keep blanked samples out of LiveView statistics, even when their ADC is nonzero. */
export function profileBlankLookup(request: VectorRequest) {
  const mask = request.profile_gray_mask;
  if (!mask || !request.gray_level_range) return null;
  const {roi, resolution} = mask;
  const gray = atob(mask.pixels);
  const [low, high] = request.gray_level_range;
  function indices(start: number, end: number) {
    const pitch = dacCodePitch(start, end, resolution);
    const result = new Uint16Array(end - start + 1);
    let i = 0;
    for (let code = 0; code < result.length; code++) {
      while (i + 1 < resolution && 2 * code > Math.floor(i * pitch) + Math.floor((i + 1) * pitch)) i++;
      result[code] = i;
    }
    return result;
  }
  const xs = indices(roi.x_start, roi.x_end), ys = indices(roi.y_start, roi.y_end);
  return (coordinate: number) => {
    const x = xs[(coordinate % 16384) - roi.x_start], y = ys[Math.floor(coordinate / 16384) - roi.y_start];
    const value = gray.charCodeAt(y * resolution + x);
    return (value >= low && value <= high) === request.gray_level_skipped;
  };
}

/** Use only fresh, unblanked preview bins from the dark population. A mixed
 * metal/oxide standard deviation would rise as the metal area grows. */
export function liveBackground(frame: MillingFrame | null, floor: number, upper: number) {
  if (!frame?.passComplete || !frame.completedMeans) return null;
  const unit = LIVE_FULL_SCALE / 255;
  const stats = liveStatistics(frame.completedMeans, frame.counts, [0, (upper - 0.5) * unit]);
  const mean = stats.mean / unit, sigma = stats.deviation / unit;
  if (stats.count < 16 || Math.abs(mean - floor) > MIN_METAL_RELIEF) return null;
  return {mean, sigma};
}

/** One controller per run. Independent profile rasters locate metal and
 * reveal protected pixels that the exposure itself cannot measure. */
export function createProfileGrayFilter(minimumRatio: number) {
  const history: ProfileSample[] = [];
  let threshold: number | undefined;
  let clearing = false;
  let previousArea = 0, previousMean: number | undefined;
  let declines = 0, previousShape: string | undefined;
  let previousMetalLike: boolean | undefined;
  let boundaryArmed = false;

  return (sample: ProfileSample, pixels: Uint16Array, resolution: number, roi: ROIRequest,
    strip: {left: number; right: number}, frame: MillingFrame | null = null,
    shape?: LatticeShapeRequest): ProfileFilterDecision | null => {
    const s = sample.structure;
    const left = Math.round(strip.left * resolution), right = Math.round(strip.right * resolution);
    if (!s || sample.alignmentUnavailable || sample.grayLevel === null ||
        !Number.isFinite(s.floor + s.peak + sample.grayLevel) ||
        pixels.length !== resolution ** 2 || !(0 <= left && left < right && right <= resolution)) return null;

    const shapeKey = JSON.stringify(shape);
    if (shapeKey !== previousShape) {
      // A recipe step can move to another footprint. Its area and signal
      // cannot establish a trend against the last step.
      previousShape = shapeKey;
      history.length = 0;
      threshold = previousMean = undefined;
      previousArea = declines = 0;
      previousMetalLike = undefined;
      boundaryArmed = false;
      clearing = false;
      frame = null;
    }
    history.push(sample);
    if (history.length > 5) history.shift();
    const evidence = profileMetalEvidenceSeries(history, minimumRatio);
    const current = evidence.at(-1)!;
    const transitionJump = previousMetalLike !== undefined && previousMetalLike !== current.metalLike;
    previousMetalLike = current.metalLike;
    // Filter masks are only armed on layer-boundary jumps: oxide to metal,
    // or metal to any non-metal layer (including oxide, via, and DummyM).
    if (transitionJump) boundaryArmed = true;
    // Before the 90th percentile sees a small island, require both the
    // material ratio and the parser's minimum relief above the dark floor.
    // Once a pattern resolves, use its midpoint, including paired X/Y stripes.
    const base = Math.ceil(Math.max(s.floor * minimumRatio, s.floor + MIN_METAL_RELIEF));
    const midpoint = Math.ceil((s.floor + s.peak) / 2);
    const live = liveBackground(frame, s.floor, current.metalLike ? midpoint : base);
    const noiseLimit = live ? Math.ceil(live.mean + 3 * live.sigma) : 0;
    const sparse = Math.max(base, noiseLimit);
    // Leave at least the upper quarter of the resolved relief available,
    // even when a stripe pair is stronger evidence than the brightness ratio.
    const split = Math.max(midpoint, Math.min(noiseLimit, Math.floor(s.peak - current.relief / 4)));
    const gray = Uint8Array.from(pixels, value => scaleScanSample(value));
    const histogram = new Uint32Array(256);
    const footprint = new Uint8Array(gray.length);
    const pitchX = dacCodePitch(roi.x_start, roi.x_end, resolution);
    const pitchY = dacCodePitch(roi.y_start, roi.y_end, resolution);
    let sum = 0, count = 0;
    for (let y = 0; y < resolution; y++) {
      for (let x = left; x < right; x++) {
        if (shape && !millingShapeContains(shape, roi.x_start + Math.floor(x * pitchX),
          roi.y_start + Math.floor(y * pitchY))) continue;
        footprint[y * resolution + x] = 1;
        count++;
        const level = gray[y * resolution + x];
        histogram[level]++;
        sum += level;
      }
    }
    if (!count) return null;
    const mean = sum / count;
    const preview = (action: ProfileFilterAction) => {
      let protectedPixels = 0;
      for (let i = 0; i < footprint.length; i++) {
        if (!footprint[i]) continue;
        if (action.mode !== "open" && (gray[i] >= action.threshold) === (action.mode === "skip")) {
          footprint[i] = 2;
          protectedPixels++;
        }
      }
      return {resolution, bounds: roi, action, mask: encodeGray(footprint), histogram: Array.from(histogram),
        protectedFraction: protectedPixels / count, live};
    };
    // Always compute the historical mask, even before a transition.
    // Only the applied action and request control the next pass.
    if (!boundaryArmed) {
      const cutoff = current.metalLike ? split : sparse;
      const candidate: ProfileFilterAction = cutoff <= 255 && histogram.some((n, level) => n > 0 && level >= cutoff)
        ? {mode: "skip", threshold: cutoff} : {mode: "open"};
      return {action: {mode: "open"}, request: {}, preview: {...preview(candidate), previewOnly: true}};
    }
    const drop = previousMean !== undefined && previousMean - mean >= MIN_METAL_RELIEF;
    const priorThreshold = threshold;
    // A run can begin on a bright sheet. The first darker holes reveal
    // the opposite polarity even before a contrast streak is available.
    if (threshold === undefined && previousMean !== undefined && mean < previousMean && s.peak >= previousMean) {
      // Sparse dark holes can be below the 10th percentile. Look for a
      // separated lower tail while the bright sheet is still present.
      const dark = histogram.findIndex(n => n > 0);
      const floor = previousMean - s.floor >= MIN_METAL_RELIEF ? s.floor : dark;
      if (previousMean - floor >= MIN_METAL_RELIEF && previousMean >= minimumRatio * Math.max(1, floor)) {
        threshold = Math.ceil((floor + previousMean) / 2);
        clearing = true;
      }
    }
    previousMean = mean;
    if (threshold === undefined || (!clearing && current.metalLike)) threshold = current.metalLike ? split : sparse;
    else if (!clearing && live) threshold = Math.max(threshold, noiseLimit);
    let area = 0;
    for (let level = threshold; level <= 255; level++) area += histogram[level];
    if (!area) {
      // No remnant above the held metal threshold. Rearm for the next
      // oxide layer without interpreting a flat dark field as 100% bright.
      threshold = undefined;
      previousArea = declines = 0;
      clearing = false;
      history.splice(0, history.length - 1);
      return {action: {mode: "open"}, request: {}, preview: preview({mode: "open"})};
    }
    declines = threshold === priorThreshold && area < previousArea ? declines + 1 : 0;
    previousArea = area;
    // Confirmations are backdated by the parser. Inspect the current run,
    // never just the last (as yet unconfirmed) observation.
    const confirmed = evidence.some((item, i) => item?.confirmed &&
      evidence.slice(i).every(next => next?.metalLike));
    if (confirmed || drop || declines >= 2 || area === count) clearing = true;
    const action: ProfileFilterAction = {mode: clearing ? "sputt" : "skip", threshold};
    return {
      action, preview: preview(action),
      request: {feedback_mode: "profile_gray_mask", gray_level_range: [threshold, 255],
        gray_level_skipped: !clearing, profile_gray_mask: {roi, resolution, pixels: encodeGray(gray)}},
    };
  };
}
