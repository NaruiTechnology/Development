import type {ROIRequest} from "../types/api";

/** Detector image exactly as displayed in the LiveView window after a pass. */
export interface LiveViewCapture {
  image: string;
  width: number;
  height: number;
  /** Physical bounds of the detector data. */
  bounds: ROIRequest;
  /** Position and size of the movable LiveView window on the canvas. */
  displayBounds: ROIRequest;
}

export interface LiveViewRaster {
  resolution: number;
  gray: Uint8Array;
  valid: Uint8Array;
}

export interface LiveViewCaptureRequest {
  workspace: "scan" | "processing";
  key: string;
  revision: number;
  reply: (capture: LiveViewCapture) => void;
  raster?: (image: LiveViewRaster) => void;
}
export const LIVE_VIEW_CAPTURE_EVENT = "ionbeam:capture-live-view";

/** Wait for the canvas to paint the requested completed frame, never a later one. */
export function requestLiveViewCapture(workspace: "scan" | "processing", key: string, revision: number, timeoutMs = 1000) {
  return requestFrame<LiveViewCapture>(workspace, key, revision, timeoutMs, finish => ({reply: finish}));
}

export function requestLiveViewRaster(workspace: "scan" | "processing", key: string, revision: number) {
  return requestFrame<LiveViewRaster>(workspace, key, revision, 250, finish => ({
    raster: finish, reply: () => finish(null),
  }));
}

function requestFrame<T>(workspace: "scan" | "processing", key: string, revision: number, timeoutMs: number,
  handlers: (finish: (result: T | null) => void) => Pick<LiveViewCaptureRequest, "reply" | "raster">): Promise<T | null> {
  return new Promise(resolve => {
    let done = false;
    let tick = 0;
    const schedule = window.requestAnimationFrame?.bind(window) ?? ((callback: FrameRequestCallback) => window.setTimeout(() => callback(performance.now()), 16));
    const cancel = window.cancelAnimationFrame?.bind(window) ?? window.clearTimeout.bind(window);
    const finish = (result: T | null) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      cancel(tick);
      resolve(result);
    };
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    const request = () => {
      if (done) return;
      window.dispatchEvent(new CustomEvent<LiveViewCaptureRequest>(LIVE_VIEW_CAPTURE_EVENT,
        {detail: {workspace, key, revision, ...handlers(finish)}}));
      if (!done) tick = schedule(request);
    };
    tick = schedule(request);
  });
}
