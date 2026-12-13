import {planExposure, type ExposurePlan} from "./exposurePlan.js";
import {lookupSpotSize, type LensLookup} from "./lensLookup.js";
import {patternDwell} from "./patternExposure.js";
import {recessPreview, type ImagePoint, type NotchEdge} from "./notchEdges.js";
import {patternBounds, type PatternParameters} from "./processingPatterns.js";

/** Most scan lines drawn; a finer lattice is thinned for display only. */
const MAX_DRAWN_LINES = 200;

export interface NotchExposurePreview {
  plan: ExposurePlan;
  dwellUS: number;
  /** Scan lines in image pixels, in scan order and direction. */
  lines: {from: ImagePoint; to: ImagePoint}[];
  totalLines: number;
}

/** Passes over the semicircle recess, planned like a pattern Run from the Parameters card values.
 * This is a display only; nothing is sent to the beam. */
export function planNotchExposure(edge: NotchEdge, end: ImagePoint, umPerPixel: ImagePoint,
  parameters: PatternParameters, lookup: LensLookup, adcHalfPeriod?: number): NotchExposurePreview {
  const recess = recessPreview(edge, end);
  if (!recess) throw new Error("Draw the semicircle first.");
  if (!(umPerPixel.x > 0) || !(umPerPixel.y > 0)) throw new Error("The image scale must be positive.");
  const numbers = recess.path.match(/-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi)!.map(Number);
  const points = Array.from({length: numbers.length / 2}, (_, index): [number, number] =>
    [numbers[2 * index] * umPerPixel.x, numbers[2 * index + 1] * umPerPixel.y]);
  const voltage = lookup.rows[0]?.beamVoltageKV;
  const current = Number(parameters.beamCurrent);
  const spot = voltage ? lookupSpotSize(lookup, voltage, current, false) : null;
  if (!spot || spot.status !== "exact" || spot.spotSizeUM === null)
    throw new Error(`No exact spot-size reference for ${current} pA.`);
  const requestedDwell = Number(parameters.dwell);
  if (!(requestedDwell > 0) || requestedDwell > 8192) throw new Error("Dwell must be between 0 and 8192 µs.");
  const {dwellUS} = patternDwell(requestedDwell, adcHalfPeriod);
  const plan = planExposure({model: "FreeHandModel"}, {points}, {beamCurrentPA: current, spotDiameterUM: spot.spotSizeUM,
    overlapPct: Number(parameters.overlap), dwellUS, dose: Number(parameters.targetDose ?? parameters.dose ?? 1)},
  {axis: parameters.axis === "y" ? "y" : "x"});
  const loops = Number(parameters.loops ?? 1);
  if (Number.isFinite(loops) && loops > 1) {
    plan.passes *= Math.min(10000, Math.round(loops));
    plan.deliveredDose = plan.dosePerPass * plan.passes;
    plan.beamOnS = plan.count * dwellUS * 1e-6 * plan.passes;
  }

  const {lattice} = plan, fastX = lattice.axis === "x";
  const fast = fastX ? 0 : 1, slow = 1 - fast;
  const bounds = patternBounds({points});
  const fastStart = fastX ? bounds.x_start : bounds.y_start;
  const slowStart = fastX ? bounds.y_start : bounds.x_start;
  const fastPitch = fastX ? lattice.pitchX : lattice.pitchY;
  const slowPitch = fastX ? lattice.pitchY : lattice.pitchX;
  const rows = fastX ? lattice.ny : lattice.nx;
  const stride = Math.max(1, Math.ceil(rows / MAX_DRAWN_LINES));
  const lines: NotchExposurePreview["lines"] = [];
  for (let row = 0; row < rows; row += stride) {
    const position = slowStart + (row + 0.5) * slowPitch;
    // The semicircle is convex, so each scan row crosses it once.
    const crossings = points.flatMap((a, index) => {
      const b = points[(index + 1) % points.length];
      if ((a[slow] > position) === (b[slow] > position)) return [];
      return [a[fast] + (b[fast] - a[fast]) * (position - a[slow]) / (b[slow] - a[slow])];
    });
    if (crossings.length < 2) continue;
    const first = Math.ceil((Math.min(...crossings) - fastStart) / fastPitch - 0.5);
    const last = Math.floor((Math.max(...crossings) - fastStart) / fastPitch - 0.5);
    if (last < first) continue;
    const at = (cell: number): ImagePoint => {
      const along = fastStart + (cell + 0.5) * fastPitch;
      return fastX ? {x: along / umPerPixel.x, y: position / umPerPixel.y}
        : {x: position / umPerPixel.x, y: along / umPerPixel.y};
    };
    lines.push(row % 2 ? {from: at(last), to: at(first)} : {from: at(first), to: at(last)});
  }
  if (!plan.count || !lines.length) throw new Error("The semicircle is smaller than the beam spot spacing.");
  return {plan, dwellUS, lines, totalLines: rows};
}
