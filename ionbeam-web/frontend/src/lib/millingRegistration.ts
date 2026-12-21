import type { LatticeRequest, ROIRequest, ServerDefaults } from "../types/api";
import { millingDacBounds, projectedDac, type MillingProjection } from "./millingLiveView.js";
import { dacCodePitch } from "./pixelSize.js";
import { lineEndpoints, lineRoi, MODEL_REGISTRY, patternBounds, type PatternRoi } from "./processingPatterns.js";
import { transform } from "./scanGeometry.js";

import { DAC_MAX } from "./roiDac.js";

export const DEFAULT_MILLING_DRIFT_LIMIT_UM = 2;
type RegistrationCapabilities = Pick<ServerDefaults, "milling_drift_registration" | "milling_registration_resolutions">;

export function millingRegistrationOptions(capabilities: RegistrationCapabilities | null): number[] {
  if (capabilities?.milling_drift_registration !== true) return [];
  // Older services advertise registration without a list and accept only 512.
  const advertised = capabilities.milling_registration_resolutions ?? [512];
  if (!Array.isArray(advertised)) return [];
  return [...new Set(advertised)]
    .filter(size => Number.isSafeInteger(size) && size > 1 && size <= 2048);
}

export function millingRegistrationSelection(options: number[], preferred: number | null): number | undefined {
  return preferred !== null && options.includes(preferred) ? preferred : options[0];
}

export function registrationPitch(resolution: number): number {
  return dacCodePitch(0, DAC_MAX, resolution);
}

/** Smallest square raster containing every unmasked pixel, on the full-field DAC grid. */
export function registrationRaster(resolution: number, mask: Uint8Array, crop: boolean) {
  let x = 0, y = 0, size = resolution;
  const pitch = registrationPitch(resolution);
  if (crop && Number.isInteger(pitch)) {
    let left = resolution, right = -1, top = resolution, bottom = -1;
    for (let index = 0; index < mask.length; index++) {
      if (!mask[index]) continue;
      const column = index % resolution, row = Math.floor(index / resolution);
      left = Math.min(left, column); right = Math.max(right, column);
      top = Math.min(top, row); bottom = Math.max(bottom, row);
    }
    if (right >= left && bottom >= top) {
      size = Math.max(right - left + 1, bottom - top + 1);
      x = Math.min(left, resolution - size);
      y = Math.min(top, resolution - size);
    }
  }
  return {x, y, size, roi: size === resolution ? {x_start: 0, x_end: DAC_MAX, y_start: 0, y_end: DAC_MAX} : {
    x_start: x * pitch, x_end: (x + size) * pitch - 1,
    y_start: y * pitch, y_end: (y + size) * pitch - 1,
  }};
}

export function placeRegistrationSamples(samples: Uint16Array, resolution: number,
  raster: Pick<ReturnType<typeof registrationRaster>, "x" | "y" | "size">): Uint16Array {
  if (raster.size === resolution) return samples;
  const frame = new Uint16Array(resolution ** 2);
  for (let row = 0; row < raster.size; row++) {
    frame.set(samples.subarray(row * raster.size, (row + 1) * raster.size),
      (row + raster.y) * resolution + raster.x);
  }
  return frame;
}

function paddedBounds(bounds: ROIRequest, limitUm: number): ROIRequest {
  return {
    x_start: bounds.x_start - limitUm, x_end: bounds.x_end + limitUm,
    y_start: bounds.y_start - limitUm, y_end: bounds.y_end + limitUm,
  };
}

export function millingRegistrationBounds(roi: PatternRoi, field: MillingProjection, limitUm = DEFAULT_MILLING_DRIFT_LIMIT_UM): ROIRequest | null {
  const bounds = patternBounds(roi);
  if (!Object.values(bounds).every(Number.isFinite) || bounds.x_end < bounds.x_start || bounds.y_end < bounds.y_start)
    return null;
  const padded = paddedBounds(bounds, limitUm);
  const corners = [padded.x_start, padded.x_end].flatMap(x =>
    [padded.y_start, padded.y_end].map(y => worldToDac(field, x, y)));
  if (corners.some(point => point.some(v => !Number.isFinite(v) || v < -1e-7 || v > DAC_MAX + 1e-7))) return null;
  return bounds;
}

/** Largest centered reduction accepted by the same calibrated check used at Start.
 * A line keeps its configured width, just as it does in setPatternRoi. */
export function fitMillingRoi(roi: PatternRoi, field: MillingProjection, limitUm: number,
  model: string, lineWidth = 0.5): PatternRoi | null {
  if (!Number.isFinite(limitUm) || limitUm < 0 || millingRegistrationBounds(roi, field, limitUm)) return null;
  const b = patternBounds(roi);
  const cx = (b.x_start + b.x_end) / 2, cy = (b.y_start + b.y_end) / 2;
  const resize = (scale: number): PatternRoi => {
    if ("radius" in roi) return {...roi, radius: roi.radius * scale};
    if ("r_outer" in roi) return {...roi, r_inner: roi.r_inner * scale, r_outer: roi.r_outer * scale};
    const x = (v: number) => cx + (v - cx) * scale;
    const y = (v: number) => cy + (v - cy) * scale;
    if ("points" in roi) {
      if (model === "LineModel") {
        const [a, b] = lineEndpoints(roi);
        return lineRoi([x(a[0]), y(a[1])], [x(b[0]), y(b[1])], lineWidth);
      }
      return {points: roi.points.map(([px, py]) => [x(px), y(py)])};
    }
    return {x_start: x(roi.x_start), x_end: x(roi.x_end), y_start: y(roi.y_start), y_end: y(roi.y_end)};
  };
  // Nested bounds make the fit monotone even for a rotated or skewed field.
  let low = 0, high = 1;
  try {
    for (let i = 0; i < 32; i++) {
      const mid = (low + high) / 2;
      if (millingRegistrationBounds(resize(mid), field, limitUm)) low = mid;
      else high = mid;
    }
    if (!low) return null;
    const result = MODEL_REGISTRY[model].validateRoi(resize(low));
    return millingRegistrationBounds(result, field, limitUm) ? result : null;
  } catch {
    // No non-degenerate reduction can be committed for this shape.
    return null;
  }
}

function worldToDac(field: MillingProjection, x: number, y: number): [number, number] {
  if (field.scanGeometry?.enabled) return transform(field.scanGeometry.inverse, [x, y]);
  return [
    (x - Math.min(field.x_origin, field.x_end)) * DAC_MAX / Math.abs(field.x_end - field.x_origin),
    (y - Math.min(field.y_origin, field.y_end)) * DAC_MAX / Math.abs(field.y_end - field.y_origin),
  ];
}

export function millingReferenceCoordinate(point: {x: number; y: number}, field: MillingProjection): {x: number; y: number} {
  const [x, y] = worldToDac(field, point.x, point.y);
  return {x: x / DAC_MAX, y: y / DAC_MAX};
}

function maxDacShift(field: MillingProjection, limitUm: number): [number, number] {
  const zero = worldToDac(field, 0, 0);
  const diagonal = worldToDac(field, limitUm, limitUm);
  const cross = worldToDac(field, limitUm, -limitUm);
  return [Math.max(Math.abs(diagonal[0] - zero[0]), Math.abs(cross[0] - zero[0])),
    Math.max(Math.abs(diagonal[1] - zero[1]), Math.abs(cross[1] - zero[1]))];
}

/** Trim only optional reference pixels, once per run. The calibrated drift
 * envelope can span both DAC axes even for horizontal reference strips. */
export function profileCaptureRoi(requested: ROIRequest, pattern: ROIRequest,
  field: MillingProjection, limitUm: number): ROIRequest | null {
  if (!limitUm) return requested;
  // Accepted corrections are integer DAC codes within the physical limit.
  const [x, y] = maxDacShift(field, limitUm + 1e-9).map(Math.floor);
  const roi = {
    x_start: Math.max(requested.x_start, x), x_end: Math.min(requested.x_end, DAC_MAX - x),
    y_start: Math.max(requested.y_start, y), y_end: Math.min(requested.y_end, DAC_MAX - y),
  };
  return roi.x_start <= pattern.x_start && roi.x_end >= pattern.x_end &&
    roi.y_start <= pattern.y_start && roi.y_end >= pattern.y_end ? roi : null;
}

export function registrationRadius(field: MillingProjection, axis: 0 | 1, resolution: number, limitUm = DEFAULT_MILLING_DRIFT_LIMIT_UM): number {
  const maxRadius = resolution / 2 + 2;
  return Math.min(maxRadius, Math.max(3, Math.ceil(maxDacShift(field, limitUm)[axis] / registrationPitch(resolution)) + 2));
}

export function encodeRegistrationFrame(samples: Uint16Array, mask: Uint8Array): string {
  const parts: string[] = [];
  for (let i = 0; i < samples.length; i += 4096) {
    const bytes = new Uint8Array(Math.min(4096, samples.length - i) * 2);
    const view = new DataView(bytes.buffer);
    for (let j = 0; j < bytes.length / 2; j++) {
      if (mask[i + j]) view.setUint16(j * 2, samples[i + j], true);
    }
    parts.push(String.fromCharCode(...bytes));
  }
  return btoa(parts.join(""));
}

export function registrationMask(bounds: ROIRequest, field: MillingProjection, resolution: number, limitUm = DEFAULT_MILLING_DRIFT_LIMIT_UM,
  selection?: {x: number; y: number; radius: number} | null): {pixels: Uint8Array; encoded: string} | null {
  if (selection && (![selection.x, selection.y, selection.radius].every(Number.isFinite) || selection.x < 0 || selection.x > 1 ||
      selection.y < 0 || selection.y > 1 || selection.radius <= 0 || selection.radius > 0.25)) return null;
  const trackingRadius = selection
    ? selection.radius + Math.hypot(...maxDacShift(field, limitUm)) / DAC_MAX
    : 0;
  if (selection && (trackingRadius > 0.5 || selection.x - trackingRadius < 0 || selection.x + trackingRadius > 1 ||
      selection.y - trackingRadius < 0 || selection.y + trackingRadius > 1)) return null;
  const padded = paddedBounds(bounds, limitUm);
  const pitch = registrationPitch(resolution);
  const pixels = new Uint8Array(resolution ** 2);
  let included = 0, selected = 0;
  // Test the physical bounds at the actual raster DAC positions, including
  // when calibration rotates or shears the field.
  for (let y = 0; y < resolution; y++) {
    for (let x = 0; x < resolution; x++) {
      if (selection) {
        const dx = (x + 0.5) / resolution - selection.x;
        const dy = (y + 0.5) / resolution - selection.y;
        // The drift allowance constrains placement, but must not add pixels
        // outside the user-selected feature to the matching reference.
        if (dx * dx + dy * dy > selection.radius * selection.radius) continue;
        selected++;
      }
      const [wx, wy] = projectedDac(x * pitch, y * pitch, field);
      const outsidePattern = wx < padded.x_start - 1e-9 || wx > padded.x_end + 1e-9 ||
        wy < padded.y_start - 1e-9 || wy > padded.y_end + 1e-9;
      if (outsidePattern) {
        pixels[y * resolution + x] = 1;
        included++;
      }
    }
  }
  // A manually selected feature can be a small fraction of the full raster.
  // Require that the whole selection stays outside the padded milling ROI.
  if (selection ? selected < pixels.length * 0.002 || included < selected * 0.98 : included < pixels.length / 5) return null;
  const chunks: string[] = [];
  for (let i = 0; i < pixels.length; i += 8192) chunks.push(String.fromCharCode(...pixels.subarray(i, i + 8192)));
  return {pixels, encoded: btoa(chunks.join(""))};
}

export function millingDriftUM([dx, dy]: [number, number], field: MillingProjection): [number, number] {
  const origin = projectedDac(0, 0, field);
  const shifted = projectedDac(dx, dy, field);
  return [shifted[0] - origin[0], shifted[1] - origin[1]];
}

export function millingOffset(measured: [number, number], field: MillingProjection, limitUm = DEFAULT_MILLING_DRIFT_LIMIT_UM): [number, number] | null {
  const dac: [number, number] = [Math.round(measured[0]), Math.round(measured[1])];
  const withinMargin = (offset: [number, number]) =>
    millingDriftUM(offset, field).every(v => Number.isFinite(v) && Math.abs(v) <= limitUm + 1e-9);
  return withinMargin(measured) && withinMargin(dac) ? dac : null;
}

export function latticeFitsWithOffset(lattice: LatticeRequest, [dx, dy]: [number, number]): boolean {
  const b = millingDacBounds(lattice);
  return b.x_start + dx >= 0 && b.x_end + dx <= DAC_MAX && b.y_start + dy >= 0 && b.y_end + dy <= DAC_MAX;
}
