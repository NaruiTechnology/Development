import type {LatticeShapeRequest, ROIRequest, VectorRequest} from "../../types/api";
import {MIN_METAL_RELIEF, profileMetalEvidenceSeries, profileTransitionEvidence, type ProfileSample} from "../profileGray";
import {liveStatistics, LIVE_FULL_SCALE} from "../liveContrast";
import {millingShapeContains} from "../millingLiveView";
import {dacCodePitch} from "../pixelSize";
import type {MillingFrame} from "../../store/imageSlice";
import {scaleScanSample} from "../scanSamples";

export type ProfileFilterAction = {mode: "open"} | {mode: "skip" | "sputt"; threshold: number};
export interface ProfileFilterPreview {
  pass: number;
  replay?: string;
  liveView?: boolean;
  completedImage?: string;
  guarded?: boolean;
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

/** Smallest share of the footprint that counts as metal appearing or receding. */
const MIN_AREA_CHANGE = 0.02;

/** One controller per run. Independent profile rasters locate metal and
 * reveal protected pixels that the exposure itself cannot measure. */
export function createProfileGrayFilter(minimumRatio: number) {
  const history: ProfileSample[] = [];
  let threshold: number | undefined;
  let receding = false;
  let previousGray: Uint8Array | undefined, previousShape: string | undefined;
  let previousValid: Uint8Array | undefined;
  let previousMetalLike: boolean | undefined;
  let boundaryArmed = false;
  let gap = false, released = false;

  return (sample: ProfileSample, pixels: Uint16Array, resolution: number, roi: ROIRequest,
    strip: {left: number; right: number}, frame: MillingFrame | null = null,
    shape?: LatticeShapeRequest, valid?: Uint8Array): ProfileFilterDecision | null => {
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
      threshold = previousGray = undefined;
      previousMetalLike = undefined;
      boundaryArmed = gap = released = receding = false;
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
    // Parsing rules: a gray drop that leaves metal opens a dielectric gap (Via
    // or Oxide). Once the frames after it confirm that boundary, mill the whole
    // pattern until the next metal structure.
    // Metal below a gap is a new layer: nothing carries over from the one above.
    if (current.metalLike && gap) {
      threshold = undefined;
      receding = false;
    }
    if (current.metalLike) gap = released = false;
    else if (transitionJump && sample.contrastJump !== null && sample.referenceThreshold !== null &&
        sample.contrastJump <= -sample.referenceThreshold) gap = true;
    if (gap && history.some((_, i) => !evidence[i]?.metalLike && profileTransitionEvidence(history, i)?.confirmed))
      released = true;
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
    let count = 0;
    for (let y = 0; y < resolution; y++) {
      for (let x = left; x < right; x++) {
        if (valid && !valid[y * resolution + x]) continue;
        if (shape && !millingShapeContains(shape, roi.x_start + Math.floor(x * pitchX),
          roi.y_start + Math.floor(y * pitchY))) continue;
        footprint[y * resolution + x] = 1;
        count++;
        histogram[gray[y * resolution + x]]++;
      }
    }
    if (!count) return null;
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
    const earlier = previousGray?.length === gray.length ? previousGray : undefined;
    const earlierValid = previousValid;
    previousValid = valid;
    previousGray = gray;
    // Always compute the historical mask, even before a transition.
    // Only the applied action and request control the next pass.
    if (!boundaryArmed) {
      const cutoff = current.metalLike ? split : sparse;
      const candidate: ProfileFilterAction = cutoff <= 255 && histogram.some((n, level) => n > 0 && level >= cutoff)
        ? {mode: "skip", threshold: cutoff} : {mode: "open"};
      return {action: {mode: "open"}, request: {}, preview: {...preview(candidate), previewOnly: true}};
    }
    if (released) return {action: {mode: "open"}, request: {}, preview: preview({mode: "open"})};
    if (threshold === undefined || (!receding && current.metalLike)) threshold = current.metalLike ? split : sparse;
    else if (!receding && live) threshold = Math.max(threshold, noiseLimit);
    let area = 0;
    for (let level = threshold; level <= 255; level++) area += histogram[level];
    if (!area) {
      // No remnant above the held metal threshold. Rearm for the next
      // oxide layer without interpreting a flat dark field as 100% bright.
      threshold = undefined;
      receding = false;
      history.splice(0, history.length - 1);
      return {action: {mode: "open"}, request: {}, preview: preview({mode: "open"})};
    }
    // Compare both captures at one split. Growing metal is emerging from the
    // oxide: Skip it and mill around it. Receding metal is being cleared: Sputt
    // the remainder. A smaller change keeps the last direction.
    if (earlier) {
      let delta = 0, overlap = 0;
      for (let i = 0; i < footprint.length; i++) {
        if (!footprint[i] || (earlierValid && !earlierValid[i])) continue;
        delta += Number(gray[i] >= threshold) - Number(earlier[i] >= threshold);
        overlap++;
      }
      const change = overlap ? delta / overlap : 0;
      if (Math.abs(change) >= MIN_AREA_CHANGE) receding = change < 0;
    }
    // In the gap below a metal layer the bright rims stay protected.
    const mode = receding && !gap ? "sputt" : "skip";
    const action: ProfileFilterAction = {mode, threshold};
    return {
      action, preview: preview(action),
      request: {feedback_mode: "profile_gray_mask", gray_level_range: [threshold, 255],
        gray_level_skipped: mode === "skip", profile_gray_mask: {roi, resolution, pixels: encodeGray(gray)}},
    };
  };
}
