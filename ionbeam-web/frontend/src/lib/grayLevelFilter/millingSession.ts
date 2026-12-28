import type {LatticeShapeRequest, ROIRequest, ServerDefaults} from "../../types/api";
import type {MillingFrame} from "../../store/imageSlice";
import type {ProfileSample} from "../profileGray";
import {createProfileGrayFilter, type ProfileFilterAction, type ProfileFilterDecision} from "./filter";

/** The service must apply gray masks and agree with the client on the production mode. */
export function grayFilterSupported(capabilities: ServerDefaults, isProduction: boolean | undefined): boolean {
  return capabilities.profile_gray_mask === true && typeof capabilities.is_production === "boolean" &&
    capabilities.is_production === isProduction;
}

export interface GrayFilterObservation {
  sample: ProfileSample;
  pixels: Uint16Array;
  resolution: number;
  roi: ROIRequest;
  strip: {left: number; right: number};
  frame: MillingFrame | null;
  /** LiveView image shown with the preview. */
  replay?: string;
}

/** Gray level filter for one milling run. Each profile capture decides the mask of the next pass only. */
export function createMillingGrayFilter(minimumRatio: number) {
  const evaluate = createProfileGrayFilter(minimumRatio);
  let observed: GrayFilterObservation | null = null;
  let applied: ProfileFilterAction | undefined;
  return {
    /** Keep a capture for the next pass. */
    observe(observation: GrayFilterObservation) { observed = observation; },
    /** A missed capture must never reuse an earlier mask. */
    discard() { observed = null; },
    /** Consume the pending capture. Null means no usable mask, and the caller must not mill. */
    take(shape?: LatticeShapeRequest): ProfileFilterDecision | null {
      const next = observed;
      observed = null;
      applied = undefined;
      if (!next) return null;
      const {sample, pixels, resolution, roi, strip, frame, replay} = next;
      const decision = evaluate(sample, pixels, resolution, roi, strip, frame, shape);
      if (!decision) return null;
      applied = decision.action;
      return replay ? {...decision, preview: {...decision.preview, replay}} : decision;
    },
    /** Action of the pass in progress, recorded with its profile sample. */
    get applied() { return applied; },
  };
}
