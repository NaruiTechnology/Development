/// <reference lib="webworker" />
import {fetchSavedProfile, type SavedProfileRequest, type SavedProfileResult} from "../lib/profileSeries";

/** One worker serves every saved-plot load; each request can be aborted on its own. */
export type SavedProfileWorkerRequest = {id: number; request: SavedProfileRequest} | {id: number; abort: true};
export type SavedProfileWorkerResult = {id: number; result: SavedProfileResult};

const scope = self as DedicatedWorkerGlobalScope;
const active = new Map<number, AbortController>();
scope.onmessage = async ({data}: MessageEvent<SavedProfileWorkerRequest>) => {
  if ("abort" in data) {
    active.get(data.id)?.abort();
    active.delete(data.id);
    return;
  }
  const controller = new AbortController();
  active.set(data.id, controller);
  let result: SavedProfileResult;
  try {
    result = await fetchSavedProfile(data.request, controller.signal);
  } catch (error) {
    result = {error: error instanceof Error ? error.message : String(error)};
  }
  if (controller.signal.aborted) return;
  active.delete(data.id);
  const message: SavedProfileWorkerResult = {id: data.id, result};
  scope.postMessage(message);
};
