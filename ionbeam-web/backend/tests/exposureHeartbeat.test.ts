import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { WebSocket, WebSocketServer } from "ws";
import { config } from "../src/config";
import { handleExposureSession } from "../src/exposureSession";

test("exposure heartbeat tolerates a delayed pong but terminates an unresponsive client", (t) => {
  let now = 0;
  let tick: () => void = () => {};
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "setInterval", (callback: () => void) => {
    tick = callback;
    return { unref() {} };
  });
  t.mock.method(globalThis, "clearInterval", () => {});
  t.mock.method(console, "info", () => {});
  t.mock.method(console, "warn", () => {});
  const client = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    pings: 0,
    terminations: 0,
    send() {},
    ping() { this.pings++; },
    terminate() { this.terminations++; },
  });
  handleExposureSession(client as unknown as WebSocket);
  now = 10_000; tick();
  now = 20_000; tick();
  now = 30_000; tick();
  assert.equal(client.terminations, 0, "one delayed pong must not abort the exposure");
  assert.equal(client.pings, 3);
  client.emit("pong");
  now = 40_000; tick();
  now = 60_000; tick();
  assert.equal(client.terminations, 0, "the delayed pong renews the liveness window");
  now = 70_000; tick();
  assert.equal(client.terminations, 1, "a dead client is still terminated");
  client.emit("close", 1006, Buffer.alloc(0));
});

test("exposure starts the next request while the completed upstream socket is closing", {timeout: 5000}, async () => {
  const source = new WebSocketServer({host: "127.0.0.1", port: 0});
  await once(source, "listening");
  const address = source.address();
  assert.ok(address && typeof address !== "string");
  const original = config.proxyTargetWs;
  config.proxyTargetWs = `ws://127.0.0.1:${address.port}`;
  const client = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN,
    send(data: string) { this.emit("sent", JSON.parse(data)); },
    ping() {},
  });
  let requests = 0;
  let first: WebSocket | undefined;
  source.on("connection", socket => {
    socket.once("message", () => {
      requests++;
      socket.send(JSON.stringify({event: "done", chunks: requests}));
      if (requests === 1) {
        first = socket;
        socket.pause();
      }
    });
  });
  handleExposureSession(client as unknown as WebSocket);
  const request = Buffer.from(JSON.stringify({kind: "raster", request: {exposure_view: true}}));
  try {
    const firstDone = once(client, "sent");
    client.emit("message", request, false);
    assert.deepEqual((await firstDone)[0], {event: "done", chunks: 1});
    assert.equal(first?.readyState, WebSocket.OPEN);
    const secondDone = once(client, "sent");
    client.emit("message", request, false);
    assert.deepEqual((await secondDone)[0], {event: "done", chunks: 2});
    assert.equal(first?.readyState, WebSocket.OPEN, "the previous close handshake is still pending");
  } finally {
    client.emit("close", 1000, Buffer.alloc(0));
    for (const socket of source.clients) socket.terminate();
    await new Promise<void>(resolve => source.close(() => resolve()));
    config.proxyTargetWs = original;
  }
});
