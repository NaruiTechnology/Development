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

/** Reference-derived gray boundaries for the future production controller.
 * This deliberately has no metal or Link interpretation. */
export interface GrayBoundary {pass: number; dose: number; direction: number}
export interface GrayEndpointReference {patternKey: string; boundaries: GrayBoundary[]}
export interface GrayEndpointProgress {next: number; lastEventPass: number; confirmedPass?: number; result: "tracking" | "target" | "hold"; reason?: string}

/** Reject legacy, replay, incomplete or ambiguous references instead of guessing. */
export function buildGrayEndpointReference(document: import("./profileSeries").ProfileDocument,
  patternKey: string): GrayEndpointReference {
  if (!document.patternKey || document.patternKey !== patternKey) throw new Error("Reference pattern is missing or does not match.");
  let previous = -1;
  for (const sample of document.samples) {
    if (!("pass" in sample) || sample.cumulativeDose == null || !Number.isFinite(sample.cumulativeDose) ||
        sample.cumulativeDose < previous || sample.alignmentUnavailable)
      throw new Error("Reference needs ordered dose values and usable pass measurements.");
    previous = sample.cumulativeDose;
  }
  const boundaries: GrayBoundary[] = [];
  for (let index = 1; index + 1 < document.samples.length; index++) {
    const sample = document.samples[index];
    if (!("pass" in sample)) continue;
    const evidence = profileTransitionEvidence(document.samples, index);
    if (!evidence?.confirmed) continue;
    const key = `pass:${sample.pass}` as const;
    const before = document.transitionSettings?.[`${key}:before`];
    const after = document.transitionSettings?.[`${key}:after`];
    // Link semantics are unresolved. Exclude the entire ambiguous boundary.
    if (before?.action === "link" || after?.action === "link" || after?.selected === false) continue;
    const direction = Math.sign(sample.contrastJump ?? 0);
    if (!direction || !sample.cumulativeDose) throw new Error("Reference boundary has no usable direction or dose.");
    boundaries.push({pass: sample.pass, dose: sample.cumulativeDose, direction});
  }
  if (!boundaries.length) throw new Error("Reference has no confirmed selected gray boundaries.");
  return {patternKey, boundaries};
}

/** Pure decision core. A hold is terminal until an explicit re-anchoring design exists. */
export function grayEndpointStep(reference: GrayEndpointReference, target: number, tolerance: number,
  state: GrayEndpointProgress, samples: readonly ProfileSample[], extraPasses = 0, doseGuard: number | null = null): GrayEndpointProgress {
  if (state.result !== "tracking") return state;
  if (!Number.isInteger(target) || target < 0 || target >= reference.boundaries.length ||
      !Number.isFinite(tolerance) || tolerance < 0 || tolerance > 1 || !Number.isSafeInteger(extraPasses) || extraPasses < 0 ||
      (doseGuard !== null && (!Number.isFinite(doseGuard) || doseGuard <= 0)))
    return {...state, result: "hold", reason: "Invalid target or tolerance"};
  const latest = samples.at(-1);
  if (!latest || !("pass" in latest) || latest.cumulativeDose == null || !Number.isFinite(latest.cumulativeDose))
    return {...state, result: "hold", reason: "Dose unavailable"};
  if (latest.alignmentUnavailable) return {...state, result: "hold", reason: "Alignment unavailable"};
  const expected = reference.boundaries[state.next];
  const ceiling = Math.min(reference.boundaries[target].dose * (1 + tolerance), doseGuard ?? Infinity);
  if (latest.cumulativeDose > ceiling) return {...state, result: "hold", reason: "Dose guard"};
  if (state.confirmedPass !== undefined) return latest.pass - state.confirmedPass >= extraPasses
    ? {...state, result: "target"} : state;
  if (!expected) return {...state, result: "hold", reason: "No expected boundary"};
  const index = samples.length - 2;
  const candidate = samples[index];
  const evidence = index > 0 ? profileTransitionEvidence(samples, index) : null;
  if (candidate && "pass" in candidate && candidate.pass > state.lastEventPass && evidence?.confirmed) {
    const dose = candidate.cumulativeDose;
    const direction = Math.sign(candidate.contrastJump ?? 0);
    if (dose == null || direction !== expected.direction || dose < expected.dose * (1 - tolerance) ||
        dose > expected.dose * (1 + tolerance))
      return {...state, result: "hold", reason: "Unexpected boundary"};
    const next = state.next + 1;
    if (state.next === target) return {next, lastEventPass: candidate.pass, confirmedPass: latest.pass,
      result: extraPasses === 0 ? "target" : "tracking"};
    return {next, lastEventPass: candidate.pass, result: "tracking"};
  }
  if (latest.cumulativeDose > expected.dose * (1 + tolerance))
    return {...state, result: "hold", reason: "Expected boundary missing"};
  return state;
}

/** Convert an existing plot into an offline controller replay. Missing dose is
 * represented by sample indices only for this preview; it is never used for a live run. */
export function prepareProfilePlayback(document: import("./profileSeries").ProfileDocument, patternKey: string) {
  const useSyntheticDose = document.samples.some(sample => !("pass" in sample) ||
    sample.cumulativeDose == null || !Number.isFinite(sample.cumulativeDose)) ||
    document.samples.every(sample => "pass" in sample && sample.cumulativeDose === 0);
  const settings: NonNullable<import("./profileSeries").ProfileDocument["transitionSettings"]> = {};
  const samples: ProfileSample[] = document.samples.map((sample, index) => {
    const pass = "pass" in sample ? sample.pass : index;
    const oldKey: `pass:${number}` | `frame:${number}` = "pass" in sample ? `pass:${sample.pass}` : `frame:${sample.replayIndex}`;
    for (const side of ["before", "after"] as const) {
      const choice = document.transitionSettings?.[`${oldKey}:${side}`] ?? document.transitionSettings?.[oldKey];
      if (choice) settings[`pass:${pass}:${side}`] = choice;
    }
    return {pass, estimatedDepthNM: null,
      cumulativeDose: useSyntheticDose ? index : ("pass" in sample ? sample.cumulativeDose : null),
      grayLevel: sample.grayLevel, referenceRelativeGray: sample.referenceRelativeGray,
      contrastJump: sample.contrastJump, referenceThreshold: sample.referenceThreshold, regions: sample.regions,
      ...(sample.alignmentUnavailable ? {alignmentUnavailable: true as const} : {})};
  });
  return {samples, syntheticDose: useSyntheticDose,
    reference: buildGrayEndpointReference({patternKey, samples, transitionSettings: settings}, patternKey)};
}
