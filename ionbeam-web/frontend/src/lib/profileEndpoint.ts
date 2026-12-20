import {profileTransitionEvidence, type ProfileSample} from "./profileGray";

export interface SimulationEndpointConfig { targetFrame: number; passesPerFrame: number; extraPasses: number }
export interface SimulationEndpointState { confirmedPass: number | null; result: "tracking" | "target" | "guard"; }

/** Simulation prototype: an image-derived gray boundary in the selected frame window.
 * Frame numbers are fixture coordinates, not a validated production layer map. */
export function simulationEndpointStep(config: SimulationEndpointConfig, state: SimulationEndpointState,
  samples: readonly ProfileSample[], pass: number): SimulationEndpointState {
  if (state.result !== "tracking") return state;
  const targetPass = (config.targetFrame - 1) * config.passesPerFrame;
  const guard = Math.ceil(targetPass * 1.35) + config.passesPerFrame;
  if (pass > guard) return {...state, result: "guard"};
  if (state.confirmedPass !== null) return pass - state.confirmedPass >= config.extraPasses
    ? {...state, result: "target"} : state;
  // Evidence can only be confirmed after a subsequent measurement.
  const index = samples.length - 2;
  const candidate = samples[index];
  if (index >= 1 && candidate && "pass" in candidate && candidate.pass >= targetPass &&
      candidate.pass <= guard && profileTransitionEvidence(samples, index)?.confirmed) {
    return {confirmedPass: pass, result: config.extraPasses === 0 ? "target" : "tracking"};
  }
  return state;
}

/** Use the original sample indices so replay images and sparse live passes stay aligned. */
export function profileBoundaries(samples: readonly ProfileSample[]) {
  return samples.flatMap((sample, index) => {
    if (!index || index + 1 >= samples.length || sample.alignmentUnavailable ||
        !profileTransitionEvidence(samples, index)?.confirmed) return [];
    return [{index, pass: "pass" in sample ? sample.pass : index,
      dose: "pass" in sample ? sample.cumulativeDose : undefined}];
  });
}

export function recessEquivalentPasses(percent: number, startNM: number | null, endNM: number | null,
  depthPerPassNM: number | null, passSpan: number): number | null {
  if (percent === 0) return 0;
  if (!(percent > 0 && percent <= 100) || !(passSpan > 0)) return null;
  const thickness = startNM !== null && endNM !== null ? endNM - startNM : null;
  if (thickness !== null && !(thickness > 0)) return null;
  // Without a calibration, use the observed pass span (one pass per replay frame).
  const fullPasses = thickness !== null && depthPerPassNM !== null && depthPerPassNM > 0
    ? thickness / depthPerPassNM : passSpan;
  return Number((fullPasses * percent / 100).toPrecision(12));
}

export function recessPassCount(...args: Parameters<typeof recessEquivalentPasses>) {
  const equivalent = recessEquivalentPasses(...args);
  if (equivalent === null) return null;
  const passes = Math.ceil(equivalent);
  return Number.isSafeInteger(passes) ? passes : null;
}

export {recessSchedule, recessPreview} from "../../../backend/src/recessPlan";
