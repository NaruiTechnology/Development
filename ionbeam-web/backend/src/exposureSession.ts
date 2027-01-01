import { WebSocket } from "ws";
import {randomUUID} from "node:crypto";
import { config } from "./config";

/** One authenticated browser connection for a run. Requests are strictly serial;
 * losing either connection ends the session and never replays a segment. */
export function handleExposureSession(client: WebSocket): void {
  const sessionId = randomUUID();
  const startedAt = Date.now();
  let segments = 0, bytes = 0;
  let upstream: WebSocket | null = null;
  let completed = false;
  let profileRun: string | undefined;
  let lastPongAt = Date.now();
  const fail = (detail: string) => {
    console.warn("[exposure-session] failed", {sessionId, segments, bytes, elapsedMs: Date.now() - startedAt, detail});
    if (client.readyState === WebSocket.OPEN) {
      client.send(JSON.stringify({event: "error", detail}));
      client.close(1011, "exposure-session-failed");
    }
    upstream?.terminate();
  };
  // Transport liveness is distinct from acquisition progress. A responsive
  // browser must still enforce its dwell-aware acquisition deadline.
  const heartbeat = setInterval(() => {
    // Large detector frames can delay a pong behind queued socket data.
    // Allow the same liveness window as the browser instead of dropping an
    // otherwise healthy acquisition after one ten-second interval.
    if (Date.now() - lastPongAt > 35_000) {
      console.warn("[exposure-session] heartbeat timeout", {
        sessionId, segments, bytes, elapsedMs: Date.now() - startedAt,
        lastPongAgeMs: Date.now() - lastPongAt,
      });
      client.terminate();
      return;
    }
    if (client.readyState !== WebSocket.OPEN) return;
    client.ping();
    if (client.readyState === WebSocket.OPEN)
      client.send(JSON.stringify({event: "heartbeat"}));
  }, 10_000);
  heartbeat.unref();
  client.on("pong", () => { lastPongAt = Date.now(); });
  client.on("close", (code, reason) => {
    clearInterval(heartbeat); upstream?.terminate();
    if (profileRun) {
      void fetch(config.proxyTargetHttp + "/scan/beam/release?run=" + encodeURIComponent(profileRun), {
        method: "POST", signal: AbortSignal.timeout(10000),
        headers: config.glasgowToken ? {Authorization: "Bearer " + config.glasgowToken} : {},
      }).catch(error => console.warn("[exposure-session] profile cleanup failed", error));
    }
    console.info("[exposure-session] closed", {sessionId, segments, bytes, elapsedMs: Date.now() - startedAt,
      code, reason: reason.toString(), completed});
  });
  client.on("error", () => { clearInterval(heartbeat); upstream?.terminate(); });
  client.on("message", (raw, binary) => {
    if (upstream) { fail("Exposure session received overlapping requests"); return; }
    let envelope;
    try { if (binary) throw new Error(); envelope = JSON.parse(raw.toString()); }
    catch { fail("Invalid exposure request"); return; }
    const {kind, request} = envelope ?? {};
    if (!request || request.continuous === true ||
        !(kind === "vector" && request.pattern === "lattice" ||
          kind === "raster" && request.exposure_view === true)) {
      fail("Exposure session accepts finite lattice exposures and View frames only"); return;
    }
    if (typeof request.profile_beam_run === "string") profileRun = request.profile_beam_run;
    completed = false;
    segments++;
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let handshakeAttempts = 0;
    const maxHandshakeAttempts = 2;
    const connectUpstream = () => {
      handshakeAttempts++;
      const source = new WebSocket(`${config.proxyTargetWs}/scan/${kind}/stream`, {
        headers: config.glasgowToken ? {Authorization: `Bearer ${config.glasgowToken}`} : {},
        handshakeTimeout: 15_000,
      });
      upstream = source;
      let opened = false;
      let retryScheduled = false;
      const retryBeforeRequest = (message: string): boolean => {
        if (opened || retryScheduled || handshakeAttempts >= maxHandshakeAttempts) return false;
        retryScheduled = true;
        console.warn("[exposure-session] retrying upstream handshake", {
          sessionId, attempt: handshakeAttempts, message,
        });
        const retryTimer = setTimeout(() => {
          if (upstream === source && client.readyState === WebSocket.OPEN) connectUpstream();
        }, 250);
        retryTimer.unref();
        source.terminate();
        return true;
      };

      source.on("open", () => {
        opened = true;
        if (client.readyState !== WebSocket.OPEN) { source.terminate(); return; }
        source.send(JSON.stringify(request));
      });
      source.on("message", (data, isBinary) => {
        if (upstream !== source || client.readyState !== WebSocket.OPEN) return;
        if (isBinary) bytes += Array.isArray(data) ? data.reduce((sum, chunk) => sum + chunk.length, 0) : data.byteLength;
        if (!isBinary) {
          let message;
          try { message = JSON.parse(data.toString()); }
          catch { fail("Invalid exposure service response"); return; }
          if (message.event === "done") {
            // The service sends done after the generator releases the device.
            // The next request can proceed while this connection closes.
            upstream = null;
            completed = true;
            source.close(1000, "exposure-complete");
            closeTimer = setTimeout(() => source.terminate(), 2000);
            closeTimer.unref();
            client.send(data.toString());
            return;
          }
          if (message.event === "error") {
            fail(String(message.detail ?? message.message ?? message.code ?? "Exposure failed")); return;
          }
        }
        client.send(data, {binary: isBinary});
      });
      source.on("error", error => {
        if (upstream !== source || retryScheduled) return;
        if (retryBeforeRequest(error.message)) return;
        console.warn("[exposure-session] upstream error", {sessionId, message: error.message});
        fail("Exposure service connection failed; the segment was not replayed");
      });
      source.on("close", (_code, reason) => {
        clearTimeout(closeTimer);
        if (retryScheduled || upstream !== source) return;
        if (client.readyState === WebSocket.OPEN &&
            retryBeforeRequest(reason.toString() || "upstream closed during handshake")) {
          return;
        } else if (client.readyState === WebSocket.OPEN) {
          upstream = null;
          fail("Exposure service disconnected before completion; the segment was not replayed");
        } else {
          upstream = null;
        }
      });
    };
    connectUpstream();
  });
}
