/// <reference lib="webworker" />
import {ProfileComparison, type ProfileMeasurement} from "../lib/profileGray";
import {scaleScanSample} from "../lib/scanSamples";

type Request =
  | {id: number; mode: "gap"}
  | {id: number; mode: "measure"; pixels: ArrayBuffer; width: number; height: number; strip: {left: number; right: number}};
type Result = {id: number; measurement?: ProfileMeasurement; error?: string};

const scope = self as DedicatedWorkerGlobalScope;
const comparison = new ProfileComparison(scaleScanSample);
scope.addEventListener("message", (event: MessageEvent<Request>) => {
  const request = event.data;
  try {
    const measurement = request.mode === "gap" ? comparison.alignmentGap()
      : comparison.measure(new Uint16Array(request.pixels), request.width, request.height, request.strip);
    const result: Result = {id: request.id, measurement};
    scope.postMessage(result);
  } catch (error) {
    const result: Result = {id: request.id, error: error instanceof Error ? error.message : String(error)};
    scope.postMessage(result);
  }
});
export {};
