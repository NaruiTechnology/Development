import {restoreReplayStructure} from "./profileGray";
import {fetchSavedProfile, type ProfileSeries, type SavedProfileRequest, type SavedProfileResponse,
  type SavedProfileResult} from "./profileSeries";
import type {SavedProfileWorkerRequest, SavedProfileWorkerResult} from "../workers/savedProfile.worker";

const REMEMBERED_PLOTS = 8;
/** Last plot read per scope endpoint. A reload of an unchanged plot reuses the same series object. */
const remembered = new Map<string, {version: string; series: ProfileSeries}>();

/** Drop the per-tab saved JSON cache after its Tech Node scope changes. */
export function clearSavedProfileCache() {
  remembered.clear();
}

type Pending = {resolve: (result: SavedProfileResponse) => void; reject: (error: unknown) => void};
let shared: {worker: Worker; pending: Map<number, Pending>} | null = null;
let nextId = 0;

function savedProfileWorker() {
  if (shared) return shared;
  const worker = new Worker(new URL("../workers/savedProfile.worker.ts", import.meta.url), {type: "module"});
  const current = {worker, pending: new Map<number, Pending>()};
  const failAll = (error: Error) => {
    if (shared === current) shared = null;
    worker.terminate();
    current.pending.forEach(item => item.reject(error));
    current.pending.clear();
  };
  worker.onmessage = ({data}: MessageEvent<SavedProfileWorkerResult>) => {
    const item = current.pending.get(data.id);
    if (!item) return;
    current.pending.delete(data.id);
    const result: SavedProfileResult = data.result;
    if ("error" in result) item.reject(new Error(result.error));
    else item.resolve(result);
  };
  worker.onerror = event => failAll(new Error(event.message || "Saved plot worker failed."));
  worker.onmessageerror = () => failAll(new Error("Could not read the saved plot worker response."));
  shared = current;
  return current;
}

function loadInWorker(request: SavedProfileRequest, signal: AbortSignal): Promise<SavedProfileResponse> {
  const {worker, pending} = savedProfileWorker();
  const id = ++nextId;
  return new Promise((resolve, reject) => {
    const settle = () => {
      pending.delete(id);
      signal.removeEventListener("abort", abort);
    };
    function abort() {
      settle();
      const message: SavedProfileWorkerRequest = {id, abort: true};
      try { worker.postMessage(message); } catch { /* the worker is already gone */ }
      reject(signal.reason);
    }
    pending.set(id, {
      resolve: result => { settle(); resolve(result); },
      reject: error => { settle(); reject(error); },
    });
    signal.addEventListener("abort", abort, {once: true});
    try {
      const message: SavedProfileWorkerRequest = {id, request};
      worker.postMessage(message);
    } catch (error) {
      settle();
      reject(error);
    }
  });
}

export async function loadSavedProfile(request: SavedProfileRequest, signal: AbortSignal,
  options: {force?: boolean} = {}): Promise<ProfileSeries | null> {
  signal.throwIfAborted();
  const known = remembered.get(request.endpoint);
  const conditional = known && !options.force ? {...request, version: known.version} : request;
  const result = typeof Worker === "undefined"
    ? await fetchSavedProfile(conditional, signal) : await loadInWorker(conditional, signal);
  signal.throwIfAborted();
  if ("notModified" in result) {
    if (known) return known.series;
    // The server answered for a version this tab no longer holds; read the plot in full.
    return loadSavedProfile({endpoint: request.endpoint, headers: request.headers}, signal);
  }
  // Decode on the main thread where the same canvas path as live replay is available.
  // A 304 can reuse the repaired series, but incomplete repairs must remain retryable.
  const complete = !result.series || await restoreReplayStructure(result.series.samples, signal);
  signal.throwIfAborted();
  remembered.delete(request.endpoint);
  if (complete && result.series && result.version) {
    remembered.set(request.endpoint, {version: result.version, series: result.series});
    if (remembered.size > REMEMBERED_PLOTS) remembered.delete(remembered.keys().next().value!);
  }
  return result.series;
}


export function cachedProfileSamples(endpoint:string) {
  return remembered.get(endpoint)?.series.samples ?? [];
}
