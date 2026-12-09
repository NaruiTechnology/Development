import {fetchSavedProfileSeries, type ProfileSeries, type SavedProfileRequest, type SavedProfileResult} from "./profileSeries";

export async function loadSavedProfile(request: SavedProfileRequest, signal: AbortSignal): Promise<ProfileSeries | null> {
  signal.throwIfAborted();
  if (typeof Worker === "undefined") return fetchSavedProfileSeries(request, signal);

  const worker = new Worker(new URL("../workers/savedProfile.worker.ts", import.meta.url), {type: "module"});
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener("abort", abort);
      worker.terminate();
    };
    const fail = (error: unknown) => {
      cleanup();
      reject(error);
    };
    const abort = () => fail(signal.reason);
    worker.onmessage = ({data}: MessageEvent<SavedProfileResult>) => {
      cleanup();
      if ("error" in data) reject(new Error(data.error));
      else resolve(data.series);
    };
    worker.onerror = event => fail(new Error(event.message || "Saved plot worker failed."));
    worker.onmessageerror = () => fail(new Error("Could not read the saved plot worker response."));
    signal.addEventListener("abort", abort, {once: true});
    try {
      worker.postMessage(request);
    } catch (error) {
      fail(error);
    }
  });
}
