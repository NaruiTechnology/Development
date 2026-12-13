import { millingDacBounds } from "./millingLiveView.js";
import { estimateRevC3ScanTiming } from "./scanTiming.js";
import type { StairRecipeDefaults } from "./stairRecipe.js";
import { buildLatticeRequest, linearDacMap, type DacMap } from "./latticeRequest.js";
import { lookupSpotSize, type LensLookup } from "./lensLookup.js";
import { depthFromDose, dosePerPass, planExposure, pointSpacingUM, type ExposurePlan } from "./exposurePlan.js";
import { stairRects, patternBounds, type RectRoi, type PatternParameters, type PatternRoi, type PatternSpec } from "./processingPatterns.js";
import type { ROIState } from "../store/scanSlice";
import type { LatticeRequest } from "../types/api";
import { transform } from "./scanGeometry.js";
import { resolveStairSteps, stairIncrementUM, stairStepParameters, stairStepsError, type StairStepOverride } from "./stairRecipe.js";

export interface PreparedPatternExposure {
  plan: ExposurePlan;
  lattice: LatticeRequest;
  beamVoltageKV: number;
  beamCurrentPA: number;
  spotSizeNM: number;
  dwellUS: number;
}

export function patternDwell(requestedUS: number, adcHalfPeriod?: number) {
  const sampleUS = estimateRevC3ScanTiming(1, 0, adcHalfPeriod).samplePeriodNs / 1000;
  const conversions = Math.ceil(requestedUS / sampleUS);
  return {conversions, dwellUS: conversions * sampleUS};
}

/** Nominal depth per pass for replay calibration when the original footprint is unavailable. */
export function nominalDepthPerPassNM(parameters: PatternParameters, lookup: LensLookup, removalRate: number,
  adcHalfPeriod?: number): number | null {
  const beamCurrent = Number(parameters.beamCurrent);
  const dwell = Number(parameters.dwell);
  const overlap = Number(parameters.overlap);
  if (![beamCurrent, dwell, removalRate].every(value => Number.isFinite(value) && value > 0) ||
      !Number.isFinite(overlap) || overlap >= 100) return null;
  const voltage = lookup.rows[0]?.beamVoltageKV;
  if (!voltage) return null;
  const spot = lookupSpotSize(lookup, voltage, beamCurrent);
  if (spot.status !== "exact" || spot.spotSizeUM === null) return null;
  const dose = dosePerPass(beamCurrent, patternDwell(dwell, adcHalfPeriod).dwellUS, pointSpacingUM(spot.spotSizeUM, overlap));
  const depth = 1000 * depthFromDose(dose, removalRate);
  return Number.isFinite(depth) && depth > 0 ? depth : null;
}

/** Build a shape-only exposure plan. Scan zoom, ROI-scan state, image resolution, image dwell,
 * and image scan path are deliberately absent from this API. Pattern world coordinates are µm. */
export function preparePatternExposure(spec: PatternSpec, shape: PatternRoi, parameters: Record<string, unknown>,
  lookup: LensLookup, fov: Pick<ROIState, "x_origin" | "x_end" | "y_origin" | "y_end" | "scanGeometry">,
  adcHalfPeriod?: number): PreparedPatternExposure {
  const beamCurrentPA = Number(parameters.beamCurrent);
  const requestedDwellUS = Number(parameters.dwell);
  if (!Number.isFinite(requestedDwellUS) || requestedDwellUS <= 0 || requestedDwellUS > 8192)
    throw new Error(`${spec.caption}: dwell must be between 0 and 8192 µs.`);
  const {conversions, dwellUS} = patternDwell(requestedDwellUS, adcHalfPeriod);
  if (conversions > 65536) throw new Error(`${spec.caption}: dwell exceeds 65536 ADC conversions.`);
  const overlapPct = Number(parameters.overlap);
  // Stair Cut supplies a calibrated dose per step; ordinary patterns use
  // their entered dose. Legacy catalogues without Dose use the catalogue default.
  const dose = Number(parameters.targetDose ?? parameters.dose ?? 1);
  const axis = parameters.axis === "y" ? "y" : "x";
  const beamVoltageKV = lookup.rows[0]?.beamVoltageKV;
  if (!beamVoltageKV) throw new Error("Lens lookup has no beam-voltage reference.");
  const spot = lookupSpotSize(lookup, beamVoltageKV, beamCurrentPA, false);
  if (spot.status !== "exact" || spot.spotSizeUM === null || spot.spotSizeNM === null)
    throw new Error(`${spec.caption}: no exact ${beamCurrentPA} pA spot-size reference at ${beamVoltageKV} kV.`);
  const widthUM = Math.abs(fov.x_end - fov.x_origin), heightUM = Math.abs(fov.y_end - fov.y_origin);
  const plan = planExposure(spec, shape, { beamCurrentPA, spotDiameterUM: spot.spotSizeUM, overlapPct, dwellUS, dose },
    { axis, fieldWidthUM: widthUM, parameters });
  const configuredLoops = Number(parameters.loops ?? 1);
  const loops = Number.isFinite(configuredLoops) ? Math.min(10000, Math.max(1, Math.round(configuredLoops))) : 1;
  // Stair Cut's card-level Loops repeat each recipe step independently of recipe row count.
  if (loops > 1) {
    plan.passes *= loops;
    plan.deliveredDose = plan.dosePerPass * plan.passes;
    plan.beamOnS = plan.count * dwellUS * 1e-6 * plan.passes;
  }
  const map: DacMap = fov.scanGeometry?.enabled
    ? { linear: false, toDac: (x, y) => {
        const [dx, dy] = transform(fov.scanGeometry!.inverse, [x, y]);
        return { x: Math.max(0, Math.min(16383, dx)), y: Math.max(0, Math.min(16383, dy)) };
      } }
    : linearDacMap(fov);
  const lattice = buildLatticeRequest(shape, plan, conversions - 1, map,
    { widthUM, heightUM }, axis, spec.model === "OpenBoxModel" ? Number(parameters.lineWidth ?? 0) : undefined);
  return { plan, lattice, beamVoltageKV, beamCurrentPA, spotSizeNM: spot.spotSizeNM, dwellUS };
}

/** Estimate conversion time from the submitted DAC grid before dwell merging. */
export function latticeBeamOnSeconds(lattice: LatticeRequest, adcHalfPeriod?: number): number {
  const bounds = millingDacBounds(lattice);
  const width = bounds.x_end - bounds.x_start;
  const height = bounds.y_end - bounds.y_start;
  if (width <= 0 || height <= 0) return 0;
  const columns = Math.max(1, Math.round(width / lattice.pitch_x));
  const rows = Math.max(1, Math.round(height / (lattice.pitch_y ?? lattice.pitch_x)));
  const area = (points: [number, number][]) => Math.abs(points.reduce((sum, [x, y], index) => {
    const [nextX, nextY] = points[(index + 1) % points.length];
    return sum + x * nextY - y * nextX;
  }, 0)) / 2;
  const shape = lattice.shape;
  const filledArea = shape.kind === "rect" ? width * height
    : shape.kind === "ellipse" ? Math.PI * (shape.rx * shape.ry - (shape.inner_rx ?? 0) * (shape.inner_ry ?? 0))
    : shape.kind === "frame" ? area(shape.outer) - area(shape.inner) : area(shape.points);
  const cells = Math.round(columns * rows * Math.min(1, Math.max(0, filledArea / (width * height))));
  return cells * lattice.passes * estimateRevC3ScanTiming(1, lattice.dwell, adcHalfPeriod).frameSeconds;
}

export interface PatternExposureStep {
  shape: PatternRoi;
  parameters: PatternParameters;
  caption: string;
  recipeStepIndex?: number;
  requestedDepthUM?: number;
  depthBand?: RectRoi;
  /** Stair cut only: layer material label, depth this step adds, calibrated Sr (um^3/nC). */
  material?: string;
  incrementUM?: number;
  removalRate?: number;
  after?: "view" | "viewPause";
}

/** Stair cut: one nested exposure per enabled step, each with its own recipe (see stairRecipe.ts).
 * Step i exposes the box covering strips i..n, so strip k receives k layers and depths accumulate.
 * Used by simulation and production alike. */
export function stairExposureSteps(shape: PatternRoi, parameters: PatternParameters,
  overrides?: ReadonlyArray<StairStepOverride | null | undefined>, defaultMaterial?: string,
  materialRemovalRates: Readonly<Record<string, number>> = {}, presets?: ReadonlyArray<StairRecipeDefaults>): PatternExposureStep[] {
  const strips = stairRects(shape as RectRoi, parameters);
  const recipe = resolveStairSteps(parameters, overrides, presets).map(step => ({
    ...step,
    material: step.material || defaultMaterial || "",
    removalRate: step.removalRate > 0 ? step.removalRate : materialRemovalRates[step.material || defaultMaterial || ""] ?? 0,
  }));
  const error = stairStepsError(recipe);
  if (error) throw new Error(error);
  const uncalibratedStep = recipe.findIndex(step => step.enabled && !(step.removalRate > 0));
  if (uncalibratedStep >= 0) throw new Error(`Stair cut step ${uncalibratedStep + 1}: calibrated material Sr is required to calculate passes.`);
  const out: PatternExposureStep[] = [];
  strips.forEach((strip, i) => {
    if (!recipe[i].enabled) return;
    const remaining = strips.slice(i);
    const box = { x_start: Math.min(...remaining.map(r => r.x_start)), x_end: Math.max(...remaining.map(r => r.x_end)),
      y_start: Math.min(...remaining.map(r => r.y_start)), y_end: Math.max(...remaining.map(r => r.y_end)) };
    out.push({ shape: box, depthBand: strip, parameters: stairStepParameters(parameters, recipe, i),
      caption: `Step ${i + 1} / ${strips.length}`, recipeStepIndex: i + 1, requestedDepthUM: recipe[i].depth,
      material: recipe[i].material || undefined, incrementUM: stairIncrementUM(recipe, i),
      removalRate: recipe[i].removalRate > 0 ? recipe[i].removalRate : undefined,
      after: recipe[i].after === "none" ? undefined : recipe[i].after });
  });
  return out;
}

/** Hard bound on cleaning lines per pattern (manual: at most 1000 lines in a cleaning cross section). */
export const MAX_CLEANING_LINES = 1000;

/** Cleaning line: one serial single-row lattice per cleaning line, advancing across the ROI by the saved
 * line spacing (parallel to the long edge for `orientation`). Production and simulation share this
 * expansion so the planning lattice, spot counts and time estimate always describe what Run exposes.
 * Throws before any request starts when the spacing is invalid or yields no or too many lines. */
export function cleaningExposureSteps(shape: PatternRoi, parameters: PatternParameters, spotPitchUM: number): PatternExposureStep[] {
  const r = patternBounds(shape), vertical = parameters.orientation === "vertical";
  const spacing = Number(parameters.spacing);
  if (!(spacing > 0) || !Number.isFinite(spacing)) throw new Error("Clean line spacing must be positive.");
  const origin = vertical ? r.x_start : r.y_start, limit = vertical ? r.x_end : r.y_end;
  const length = limit - origin;
  const count = Math.max(0, Math.ceil(length / spacing - 0.5 - 1e-9));
  if (!count) throw new Error("No cleaning lines fit inside the pattern; reduce line spacing.");
  if (count > MAX_CLEANING_LINES) throw new Error(`Cleaning line supports up to ${MAX_CLEANING_LINES} lines; increase line spacing.`);
  // A single lattice row centred on each cleaning line, with no neighbouring-line overlap.
  const width = Math.min(spotPitchUM, spacing, length);
  return Array.from({ length: count }, (_, i) => {
    const center = origin + (i + 0.5) * spacing;
    const half = Math.min(width / 2, center - origin, limit - center);
    return { shape: vertical ? { ...r, x_start: center - half, x_end: center + half }
      : { ...r, y_start: center - half, y_end: center + half },
      parameters: { ...parameters, axis: vertical ? "y" : "x" }, caption: `Line ${i + 1} / ${count}` };
  });
}

/** Step expansion for patterns whose Run is a queue of lattices. Stair cut and Cleaning line expand in
 * production and simulation alike; `simulation` no longer changes the geometry of any pattern.
 * Never changes calibrated depth. */
export function simulationExposureSteps(spec: PatternSpec, shape: PatternRoi, parameters: PatternParameters,
  spacingUM: number, stairOverrides?: ReadonlyArray<StairStepOverride | null | undefined>): PatternExposureStep[] {
  if (spec.model === "StairCutModel") return stairExposureSteps(shape, parameters, stairOverrides);
  if (spec.model === "CleaningLineModel") return cleaningExposureSteps(shape, parameters, spacingUM);
  return [{ shape, parameters, caption: "Pattern exposure" }];
}

/** Planned beam-on time and lattice spots, using the same step expansion as Exposure Start. */
export function plannedPatternExposureMetrics(spec: PatternSpec, shape: PatternRoi, parameters: PatternParameters,
  lookup: LensLookup, fov: Pick<ROIState, "x_origin" | "x_end" | "y_origin" | "y_end" | "scanGeometry">,
  options: {stairPresets?: ReadonlyArray<StairRecipeDefaults>; simulation?: boolean; stairOverrides?: ReadonlyArray<StairStepOverride | null | undefined>; defaultMaterial?: string;
    materialRemovalRates?: Readonly<Record<string, number>>; adcHalfPeriod?: number} = {}):
  {spotCount: number; spotCountExact: boolean; beamOnS: number; passes: number} {
  const stair = spec.model === "StairCutModel", cleaning = spec.model === "CleaningLineModel";
  const selectedSr = options.defaultMaterial ? options.materialRemovalRates?.[options.defaultMaterial] : undefined;
  const plannedParameters = stair ? parameters : { ...parameters, removalRate: selectedSr ?? parameters.removalRate };
  const base = stair ? null : preparePatternExposure(spec, shape, plannedParameters, lookup, fov, options.adcHalfPeriod);
  const steps = stair ? stairExposureSteps(shape, plannedParameters, options.stairOverrides, options.defaultMaterial, options.materialRemovalRates, options.stairPresets)
    : cleaning ? cleaningExposureSteps(shape, plannedParameters, base!.plan.spacingUM)
    : options.simulation ? simulationExposureSteps(spec, shape, plannedParameters, base!.plan.spacingUM)
    : [{shape, parameters: plannedParameters}];
  return steps.reduce<{spotCount: number; spotCountExact: boolean; beamOnS: number; passes: number}>((total, step) => {
    const {plan, lattice} = stair || cleaning || options.simulation
      ? preparePatternExposure(spec, step.shape, step.parameters, lookup, fov, options.adcHalfPeriod)
      : base!;
    return {spotCount: total.spotCount + plan.count, spotCountExact: total.spotCountExact && plan.countExact,
      beamOnS: total.beamOnS + latticeBeamOnSeconds(lattice, options.adcHalfPeriod), passes: total.passes + plan.passes};
  }, {spotCount: 0, spotCountExact: true, beamOnS: 0, passes: 0});
}
