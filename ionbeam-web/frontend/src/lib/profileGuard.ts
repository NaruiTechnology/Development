import {profileMetalEvidenceSeries, profileTransitionEvidence, type ProfileSample} from "./profileGray";

export const guardDefaults = {enabled:true, baseline:5, warning:10, flat:20, changing:20, extension:10,
  adaptive:true, manual:true};
export type GuardConfig = typeof guardDefaults;
export type Quality = "VALID" | "PARTIAL" | "NO_STRUCTURE_DETECTED" | "NO_VALID_TRANSITION" |
  "IMAGE_QUALITY_FAILURE" | "OPERATOR_ABORTED" | "RUN_ERROR";
export type Decision = {pass:number; direction:"Oxide → Metal" | "Metal → Oxide"; source:"automatic" | "manual"};
export interface GuardReport {
  config: GuardConfig;
  pass:number; valid:number; since:number; limit:number; warning:number; threshold:number;
  variation:number; corrected:number; changing:boolean; repeated:number;
  candidates:number[]; rejected:number[]; transitions:Decision[]; extensions:number[];
  quality?:Quality; reason?:string;
}
export function guardStorageKey(key:string) {
  return "ionbeam:profileGuard:" + JSON.stringify(JSON.parse(key).slice(0,3));
}
export function guardSettings(key:string):GuardConfig {
  const config = {...guardDefaults};
  try {
    const raw = JSON.parse(window.localStorage.getItem(guardStorageKey(key)) ?? "{}");
    for (const k of ["enabled","adaptive","manual"] as const)
      if (typeof raw[k] === "boolean") config[k] = raw[k];
    for (const k of ["baseline","warning","flat","changing","extension"] as const)
      if (Number.isSafeInteger(raw[k]) && raw[k] > 0 && raw[k] <= 10000) config[k] = raw[k];
  } catch { /* No browser storage. */ }
  return config;
}

function spread(values:(number|null|undefined)[]) {
  const finite = values.filter((v):v is number => typeof v === "number" && Number.isFinite(v));
  return finite.length ? Math.max(...finite)-Math.min(...finite) : 0;
}
export function guardBindable(report?:GuardReport) {
  return !report || report.quality === "VALID" || report.quality === "PARTIAL" && report.transitions.length > 0;
}

/** Count completed, measured passes. Pass zero is reference evidence only. */
export function createProfileGuard(config:GuardConfig, ratio:number, prior?:GuardReport) {
  const r:GuardReport = {config, pass:0, valid:0, since:0, limit:config.flat, warning:config.warning,
    threshold:2, variation:0, corrected:0, changing:false, repeated:0,
    candidates:[], rejected:[], transitions:[], extensions:[]};
  let window:ProfileSample[] = [], positions:number[] = [], missed=0;
  let established:boolean|undefined, extended:number|undefined, previous:Uint16Array|undefined;
  let approvedUntil:number|undefined;
  const noise:number[] = [];
  const snapshot = ():GuardReport => ({...r, candidates:[...r.candidates], rejected:[...r.rejected],
    transitions:[...r.transitions], extensions:[...r.extensions]});
  function limits() {
    const expected = prior?.quality === "VALID" ? prior.transitions[r.transitions.length]?.pass : undefined;
    const previousPass = r.transitions.at(-1)?.pass ?? 0;
    const interval = expected === undefined ? undefined : expected - previousPass;
    // A calibrated run can warn sooner, never grant additional exposure.
    r.limit = extended ?? (r.changing ? config.changing : config.flat);
    r.warning = Math.min(config.warning, r.limit, config.adaptive && interval && interval > 0
      ? Math.max(config.baseline, Math.ceil(interval * 1.25)) : Infinity);
  }
  function confirm(pass:number, metal:boolean, source:Decision["source"]) {
    r.transitions.push({pass, direction:metal ? "Oxide → Metal" : "Metal → Oxide", source});
    established = metal;
    r.since = 0;
    r.changing = false;
    r.variation = r.corrected = 0;
    extended = approvedUntil = undefined;
    window = window.slice(-1);
    positions = positions.slice(-1);
    limits();
  }
  return {
    snapshot,
    imageFailure(reason:string) { r.reason = reason; },
    observe(sample:ProfileSample, pixels?:Uint16Array) {
      r.pass = "pass" in sample ? sample.pass : sample.replayIndex;
      // Missing frames cannot stretch an operator-approved pass budget.
      if (approvedUntil !== undefined && r.pass >= approvedUntil) r.limit = r.since;
      if (pixels) {
        r.repeated = previous && previous.length === pixels.length && pixels.every((v,i)=>v === previous![i])
          ? r.repeated+1 : 0;
        previous = pixels;
        if (pixels.every(v=>v === 0) || pixels.every(v=>v >= 65532)) r.reason = "saturated";
      }
      if (sample.alignmentUnavailable || sample.grayLevel == null || !Number.isFinite(sample.grayLevel) || !sample.structure) {
        window = []; positions = [];
        if (r.pass && ++missed >= 3) r.reason = "missing";
        return snapshot();
      }
      missed = 0;
      if (r.pass) { r.valid++; r.since++; }
      window.push(sample); positions.push(r.pass);
      if (window.length > 10) {window.shift(); positions.shift();}
      const s = sample.structure;
      if (config.adaptive && noise.length < config.baseline && sample.referenceThreshold != null &&
          Number.isFinite(sample.referenceThreshold)) {
        noise.push(sample.referenceThreshold);
        r.threshold = Math.max(2, [...noise].sort((a,b)=>a-b)[Math.floor(noise.length/2)]);
      }
      r.variation = spread(window.map(v=>v.grayLevel));
      r.corrected = spread(window.map(v=>v.referenceRelativeGray));
      const activity = Math.max(r.variation,r.corrected,
        ...sample.regions.map((_,i)=>spread(window.map(v=>v.regions[i]?.referenceRelativeGray))),
        ...(["floor","peak","stripeX","stripeY"] as const).map(k=>spread(window.map(v=>v.structure?.[k]))));
      const evidence = profileMetalEvidenceSeries(window, ratio);
      const last = evidence.at(-1);
      const changed = last && evidence.at(-2) && last.metalLike !== evidence.at(-2)!.metalLike;
      const jump = window.length > 1 && profileTransitionEvidence(window,window.length-1);
      const moving = activity >= r.threshold || (s.peak-s.floor >= r.threshold &&
        spread(window.map(v=>v.structure?.brightFraction)) >= 0.05);
      if (r.pass && (moving || changed || jump)) {
        r.changing = true;
        if (changed || jump || !r.candidates.length || r.candidates.at(-1)! <= (r.transitions.at(-1)?.pass ?? 0))
          r.candidates.push(r.pass);
      }
      // No entry is inferred from the initial layer. Require a sustained opposite state.
      const recent = evidence.slice(-3);
      if (recent.length === 3 && last && recent.every(e=>e?.metalLike === last.metalLike) &&
          (!last.metalLike || recent[0]?.confirmed)) {
        if (established === undefined) established = last.metalLike;
        else if (last.metalLike !== established) confirm(positions.at(-3)!,last.metalLike,"automatic");
      }
      limits();
      if (approvedUntil !== undefined && r.pass >= approvedUntil) r.limit = r.since;
      return snapshot();
    },
    extend(choice?:{pass:number; action:"metal"|"oxide"|"reject"}) {
      if (choice && config.manual && r.candidates.includes(choice.pass) && !r.rejected.includes(choice.pass) &&
          choice.pass > (r.transitions.at(-1)?.pass ?? 0)) {
        if (choice.action === "reject") r.rejected.push(choice.pass);
        else confirm(choice.pass,choice.action === "metal","manual");
      }
      r.extensions.push(r.pass);
      approvedUntil = r.pass + config.extension;
      extended = r.since + config.extension;
      limits();
      return snapshot();
    },
    finish(stopped:boolean, failed:boolean) {
      const unresolved = r.changing ? "NO_VALID_TRANSITION" : "NO_STRUCTURE_DETECTED";
      r.quality = r.reason ? "IMAGE_QUALITY_FAILURE" : failed ? "RUN_ERROR" : stopped ? "OPERATOR_ABORTED" :
        !r.transitions.length ? unresolved :
        r.since >= r.limit || r.transitions.some(t=>t.source === "manual") || missed ? "PARTIAL" : "VALID";
      return snapshot();
    },
  };
}
