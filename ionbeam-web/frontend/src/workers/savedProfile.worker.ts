/// <reference lib="webworker" />
import {fetchSavedProfileSeries, type SavedProfileRequest, type SavedProfileResult} from "../lib/profileSeries";

const scope = self as DedicatedWorkerGlobalScope;
scope.onmessage = async ({data}: MessageEvent<SavedProfileRequest>) => {
  let result: SavedProfileResult;
  try {
    result = {series: await fetchSavedProfileSeries(data)};
  } catch (error) {
    result = {error: error instanceof Error ? error.message : String(error)};
  }
  scope.postMessage(result);
};
