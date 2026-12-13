import {useEffect, useMemo, useRef} from "react";
import {useAppSelector} from "../store";
import {millingDisplaySamples, millingPreviewCoverage} from "../lib/millingLiveView";
import {liveAutoLevels, liveStatistics, LIVE_FULL_SCALE} from "../lib/liveContrast";
import {levelGray} from "../lib/displayLevels";

type Bounds = {x_start: number; x_end: number; y_start: number; y_end: number};

/** This pattern's live detector frame, shown only inside the semicircle of the profile image. */
export function NotchLiveView({patternKey, path, width, height, bounds}: {
  patternKey: string;
  /** Semicircle outline in profile image pixels. */
  path: string;
  width: number;
  height: number;
  /** Physical extent of the profile image. Null assumes it covers the same area as the live frame. */
  bounds: Bounds | null;
}) {
  const rawFrame = useAppSelector(s => s.image.millingFrame);
  const frame = rawFrame?.key.startsWith(`${patternKey}:`) ? rawFrame : null;
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const coverage = useMemo(() => frame?.lattice && frame.projection ? millingPreviewCoverage(
    frame.lattices ?? [frame.lattice], frame.projection, frame.bounds, Math.min(frame.resolution, 640)) : null,
    [frame?.lattice, frame?.lattices, frame?.projection, frame?.bounds, frame?.resolution]);
  useEffect(() => {
    const context = canvas.current?.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, width, height);
    if (!frame || !frame.valid.some(Boolean)) return;
    const display = coverage ? millingDisplaySamples(frame.valid, frame.changePercent, frame.resolution,
      coverage.mask, coverage.resolution, coverage.radius) : null;
    const edge = display?.resolution ?? frame.resolution;
    const scratch = document.createElement("canvas");
    scratch.width = scratch.height = edge;
    const source = scratch.getContext("2d");
    if (!source) return;
    const statistics = liveStatistics(frame.pixels, frame.valid);
    const levels = liveAutoLevels(statistics, Math.round(LIVE_FULL_SCALE * .12));
    const image = source.createImageData(edge, edge);
    for (let index = 0; index < edge * edge; index++) {
      const owner = display ? display.owners[index] : frame.valid[index] ? index : -1;
      if (owner < 0) continue;
      image.data[4 * index] = image.data[4 * index + 1] = image.data[4 * index + 2] =
        levelGray(frame.pixels[owner], levels.low, levels.high);
      image.data[4 * index + 3] = 255;
    }
    source.putImageData(image, 0, 0);
    const area = bounds ?? frame.bounds;
    const scaleX = width / (area.x_end - area.x_start), scaleY = height / (area.y_end - area.y_start);
    context.save();
    context.clip(new Path2D(path));
    context.imageSmoothingEnabled = false;
    context.drawImage(scratch, (frame.bounds.x_start - area.x_start) * scaleX, (frame.bounds.y_start - area.y_start) * scaleY,
      (frame.bounds.x_end - frame.bounds.x_start) * scaleX, (frame.bounds.y_end - frame.bounds.y_start) * scaleY);
    context.restore();
  }, [frame, frame?.revision, coverage, path, width, height, bounds?.x_start, bounds?.x_end, bounds?.y_start, bounds?.y_end]);
  return <canvas ref={canvas} className="layer-control__live" width={width} height={height} aria-label="Semicircle LiveView" />;
}

/** One line telling the operator what the semicircle is showing. */
export function NotchLiveViewStatus({patternKey, aligned}: {patternKey: string; aligned: boolean}) {
  const pass = useAppSelector(s => s.image.millingFrame?.key.startsWith(`${patternKey}:`) ? s.image.millingFrame.pass : null);
  const complete = useAppSelector(s => s.image.millingFrame?.passComplete ?? false);
  return <small role="status">{pass === null ? "LiveView: waiting for an exposure of this pattern."
    : `LiveView: pass ${pass}${complete ? " complete" : " in progress"}.`}
    {!aligned && " This image has no recorded coordinates, so it is assumed to cover the same area as LiveView."}</small>;
}
