import type {ProfileMeasurement} from "./profileGray";

type ProfileStrip = {left: number; right: number};
type Request =
  | {id: number; mode: "gap"}
  | {id: number; mode: "measure"; pixels: ArrayBuffer; width: number; height: number; strip: ProfileStrip};
type RequestPayload =
  | {mode: "gap"}
  | {mode: "measure"; pixels: ArrayBuffer; width: number; height: number; strip: ProfileStrip};
type Result = {id: number; measurement?: ProfileMeasurement; error?: string};

/** Runs sequential layer-profile comparisons off the UI thread. */
export function createProfileAnalyzer() {
  if (typeof Worker === "undefined") return null;
  const worker = new Worker(new URL("../workers/profileAnalysis.worker.ts", import.meta.url), {type: "module"});
  const pending = new Map<number, {resolve: (measurement: ProfileMeasurement) => void; reject: (error: Error) => void}>();
  let nextId = 0;
  const failPending = (error: Error) => {
    pending.forEach(item => item.reject(error));
    pending.clear();
  };
  worker.onmessage = (event: MessageEvent<Result>) => {
    const item = pending.get(event.data.id);
    if (!item) return;
    pending.delete(event.data.id);
    if (event.data.error || !event.data.measurement) item.reject(new Error(event.data.error ?? "Profile analysis failed."));
    else item.resolve(event.data.measurement);
  };
  worker.onerror = event => failPending(new Error(event.message || "Profile analysis worker failed."));
  const send = (request: RequestPayload, transfer: Transferable[] = []) => new Promise<ProfileMeasurement>((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, {resolve, reject});
    try { worker.postMessage({...request, id}, transfer); }
    catch (error) {
      pending.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
  return {
    measure(pixels: Uint16Array, width: number, height: number, strip: ProfileStrip) {
      const copy = pixels.slice();
      return send({mode: "measure", pixels: copy.buffer, width, height, strip}, [copy.buffer]);
    },
    alignmentGap() { return send({mode: "gap"}); },
    terminate() {
      worker.terminate();
      failPending(new Error("Profile analysis worker stopped."));
    },
  };
}
