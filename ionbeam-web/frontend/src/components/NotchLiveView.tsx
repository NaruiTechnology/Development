import {useLayoutEffect, useMemo, useRef, useState, type PointerEvent} from "react";
import {useAppSelector} from "../store";
import {millingDisplaySamples, millingPreviewCoverage} from "../lib/millingLiveView";
import type {MillingFrame} from "../store/imageSlice";
import {liveAutoLevels, liveStatistics, LIVE_FULL_SCALE} from "../lib/liveContrast";
import {levelGray} from "../lib/displayLevels";

type Bounds = {x_start: number; x_end: number; y_start: number; y_end: number};

// Both canvases consume the same detector buffers. Redux updates the typed arrays
// in place, so their identity alone cannot identify a new batch of samples.
const images = new WeakMap<Uint16Array, {revision: number; canvas: HTMLCanvasElement}>();

function useLiveFrame(patternKey: string) {
  const frame = useAppSelector(s => {
    const current = s.image.millingFrame;
    return current?.key.startsWith(`${patternKey}:`) ? current : null;
  });
  const revision = useAppSelector(s => s.image.millingFrame?.revision ?? -1);
  const coverage = useMemo(() => frame?.lattice && frame.projection ? millingPreviewCoverage(
    frame.lattices ?? [frame.lattice], frame.projection, frame.bounds, Math.min(frame.resolution, 640)) : null,
    [frame?.lattice, frame?.lattices, frame?.projection, frame?.bounds, frame?.resolution]);
  const previous = useRef<MillingFrame | null>(null);
  const ready = frame?.valid.some(Boolean);
  // Keep the last matching image through a same-geometry pass reset.
  const visible = ready ? frame : frame && previous.current?.key === frame.key &&
    previous.current.referenceKey === frame.referenceKey ? previous.current : null;
  useLayoutEffect(() => { previous.current = visible; }, [visible]);
  return {frame: visible, coverage, revision};
}

/** Detector frame as a gray image spanning frame.bounds. */
function liveFrameImage(frame: MillingFrame, coverage: ReturnType<typeof millingPreviewCoverage> | null) {
  const cached = images.get(frame.pixels);
  if (cached?.revision === frame.revision) return cached.canvas;
  // valid includes earlier passes. Hold that image until the first batch, then
  // rebuild coverage from this pass so repeated values still reveal the sweep.
  const measured = !frame.aggregate && frame.counts.some(Boolean) ? frame.counts : frame.valid;
  const display = coverage ? millingDisplaySamples(measured, frame.changePercent, frame.resolution,
    coverage.mask, coverage.resolution, coverage.radius) : null;
  const edge = display?.resolution ?? frame.resolution;
  const scratch = document.createElement("canvas");
  scratch.width = scratch.height = edge;
  const source = scratch.getContext("2d");
  if (!source) return null;
  const statistics = liveStatistics(frame.pixels, measured);
  const levels = liveAutoLevels(statistics, Math.round(LIVE_FULL_SCALE * .12));
  const image = source.createImageData(edge, edge);
  for (let index = 0; index < edge * edge; index++) {
    const owner = display ? display.owners[index] : measured[index] ? index : -1;
    if (owner < 0) continue;
    image.data[4 * index] = image.data[4 * index + 1] = image.data[4 * index + 2] =
      levelGray(frame.pixels[owner], levels.low, levels.high);
    image.data[4 * index + 3] = 255;
  }
  source.putImageData(image, 0, 0);
  images.set(frame.pixels, {revision: frame.revision, canvas: scratch});
  return scratch;
}

/** This pattern's live detector frame, shown only inside the semicircle of the profile image. */
export function NotchLiveView({patternKey, path, width, height, bounds, viewZoom = 1, offsetX = 0, offsetY = 0}: {
  viewZoom?: number;
  offsetX?: number;
  offsetY?: number;
  patternKey: string;
  path: string;
  width: number;
  height: number;
  bounds: Bounds | null;
}) {
  const {frame, coverage, revision} = useLiveFrame(patternKey);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  useLayoutEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, width, height);
    if (!frame) return;
    const scratch = liveFrameImage(frame, coverage);
    if (!scratch) return;
    // Magnify detector pixels about the ROI center inside the fixed outline.
    const area = bounds ?? frame.bounds;
    const scaleX = width * viewZoom / (area.x_end - area.x_start), scaleY = height * viewZoom / (area.y_end - area.y_start);
    context.save();
    context.clip(new Path2D(path));
    context.imageSmoothingEnabled = false;
    context.drawImage(scratch, offsetX + (frame.bounds.x_start - area.x_start) * scaleX,
      offsetY + (frame.bounds.y_start - area.y_start) * scaleY, (frame.bounds.x_end - frame.bounds.x_start) * scaleX,
      (frame.bounds.y_end - frame.bounds.y_start) * scaleY);
    context.restore();
  }, [frame, revision, coverage, path, width, height, bounds, viewZoom, offsetX, offsetY]);
  return <canvas ref={canvas} className="layer-control__live" width={width} height={height} aria-label="Semicircle LiveView" />;
}

/** Longer side of the enlarged semicircle's own pixels. */
const INSET_EDGE = 320;

/** Keep display placement independent of the profile drawing and detector updates. */
function useInsetDrag(visible: boolean) {
  const figure = useRef<HTMLElement | null>(null);
  const drag = useRef<{id: number; x: number; y: number} | null>(null);
  const [position, setPosition] = useState<{left: number; top: number} | null>(null);
  const clamp = (element: HTMLElement, left: number, top: number) => {
    const parent = element.parentElement!;
    return {left: Math.max(0, Math.min(left, parent.clientWidth - element.offsetWidth)),
      top: Math.max(0, Math.min(top, parent.clientHeight - element.offsetHeight))};
  };
  const down = (event: PointerEvent<HTMLElement>) => {
    if (event.button !== 0 || drag.current) return;
    event.stopPropagation();
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    drag.current = {id: event.pointerId, x: event.clientX - rect.left, y: event.clientY - rect.top};
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const move = (event: PointerEvent<HTMLElement>) => {
    const active = drag.current;
    if (!active || active.id !== event.pointerId) return;
    event.stopPropagation();
    const rect = event.currentTarget.parentElement!.getBoundingClientRect();
    setPosition(clamp(event.currentTarget, event.clientX - rect.left - active.x, event.clientY - rect.top - active.y));
  };
  const finish = (event: PointerEvent<HTMLElement>) => {
    if (drag.current?.id !== event.pointerId) return;
    event.stopPropagation();
    drag.current = null;
  };
  const placed = position !== null;
  useLayoutEffect(() => {
    if (!visible) {
      drag.current = null;
      return;
    }
    const element = figure.current;
    if (!element || !placed || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setPosition(old => {
      if (!old || !element.parentElement) return old;
      const next = clamp(element, old.left, old.top);
      return old.left === next.left && old.top === next.top ? old : next;
    }));
    observer.observe(element);
    observer.observe(element.parentElement!);
    return () => observer.disconnect();
  }, [placed, visible]);
  return {ref: figure, style: position ? {...position, right: "auto", transform: "none"} : undefined,
    onPointerDown: down, onPointerMove: move, onPointerUp: finish, onPointerCancel: finish, onLostPointerCapture: finish};
}

/** The semicircle LiveView enlarged, over the side of the profile canvas away from the recess. */
export function NotchLiveInset({patternKey, points, width, height, bounds, viewZoom = 1, profileZoom = 1}: {
  profileZoom?: number;
  patternKey: string;
  /** Semicircle vertices in profile image pixels. */
  points: number[][];
  width: number;
  height: number;
  bounds: Bounds | null;
  viewZoom?: number;
}) {
  const {frame, coverage, revision} = useLiveFrame(patternKey);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const placement = useInsetDrag(!!frame);
  const xs = points.map(([x]) => x), ys = points.map(([, y]) => y);
  const left = Math.min(...xs), top = Math.min(...ys);
  const boxWidth = Math.max(...xs) - left, boxHeight = Math.max(...ys) - top;
  const scale = INSET_EDGE / Math.max(boxWidth, boxHeight);
  const insetWidth = Math.max(1, Math.round(boxWidth * scale)), insetHeight = Math.max(1, Math.round(boxHeight * scale));
  useLayoutEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, insetWidth, insetHeight);
    context.beginPath();
    points.forEach(([x, y], index) => context[index ? "lineTo" : "moveTo"]((x - left) * scale, (y - top) * scale));
    context.closePath();
    const image = frame ? liveFrameImage(frame, coverage) : null;
    context.save();
    context.clip();
    if (frame && image) {
      const area = bounds ?? frame.bounds;
      const scaleX = width / (area.x_end - area.x_start), scaleY = height / (area.y_end - area.y_start);
      context.imageSmoothingEnabled = false;
      context.drawImage(image, ((frame.bounds.x_start - area.x_start) * scaleX - left) * scale,
        ((frame.bounds.y_start - area.y_start) * scaleY - top) * scale,
        (frame.bounds.x_end - frame.bounds.x_start) * scaleX * scale,
        (frame.bounds.y_end - frame.bounds.y_start) * scaleY * scale);
    }
    context.restore();
    context.strokeStyle = "#ff3030";
    context.lineWidth = 3;
    context.stroke();
  }, [frame, revision, coverage, points, width, height, bounds, insetWidth, insetHeight, left, top, scale]);
  if (!frame) return null;
  // Magnify the complete ROI like LiveView, including the outline.
  const displayWidth = boxWidth * profileZoom * viewZoom;
  const side = left + boxWidth / 2 > width / 2 ? "left" : "right";
  return <figure {...placement} className={`layer-control__inset layer-control__inset--${side}`}>
    <figcaption>Semicircle LiveView · {viewZoom}×{frame.pass > 0 && ` · Pass ${frame.pass}`}</figcaption>
    <canvas ref={canvas} style={{width: displayWidth}} width={insetWidth} height={insetHeight} aria-label="Enlarged semicircle LiveView" />
  </figure>;
}

/** One line telling the operator what the semicircle is showing. */
export function NotchLiveViewStatus({patternKey, aligned}: {patternKey: string; aligned: boolean}) {
  const pass = useAppSelector(s => s.image.millingFrame?.key.startsWith(`${patternKey}:`) ? s.image.millingFrame.pass : null);
  const complete = useAppSelector(s => s.image.millingFrame?.passComplete ?? false);
  return <small role="status">{pass === null ? "LiveView: waiting for an exposure of this pattern."
    : `LiveView: pass ${pass}${complete ? " complete" : " in progress"}.`}
    {!aligned && " This image has no recorded coordinates, so it is assumed to cover the same area as LiveView."}</small>;
}
