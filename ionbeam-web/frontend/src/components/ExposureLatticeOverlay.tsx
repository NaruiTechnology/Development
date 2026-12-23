import { memo, useEffect, useMemo, useRef } from "react";
import { useAppSelector } from "../store";
import { selectExposurePreview, type ExposurePhase, type MillingMatchReport, type MillingProgress } from "../store/exposureSlice";
import { useTranslation, type TranslationKey } from "../i18n";
import { imageWorldBounds, viewportBounds, worldToCanvasX, worldToCanvasY } from "../lib/roiGeometry";
import { patternBounds, US_PER_MS } from "../lib/processingPatterns";
import { sampleExposureLattice, exposureTraceFraction, exposureHeadFraction } from "../lib/exposurePreview";
import { orientCanvas } from "../lib/canvasOrientation";
import { exposureViewScanRegions, squareExposureViewRegions } from "../lib/processingScanRegions";
import type { WorkflowProgress } from "../lib/processingWorkflows";
import type { StreamTransforms } from "../store/scanSlice";

import { grayLevelLut, ROI_GRAY_SAMPLE_SCALE, type ResolvedLevels } from "../lib/displayLevels";
import { EightPoleRuntimeInfo } from "./EightPoleRuntimeInfo";

type Project = (x: number, y: number) => { x: number; y: number };
const COLORS = ["#fbbf24", "#fb923c", "#f472b6", "#a78bfa", "#4ade80"];

// Thin only the marker layer. Keep the full path and head in traversal order.
function spacedMarkers<T extends {x: number; y: number}>(points: T[]) {
  const spacing = 5;
  const buckets = new Map<string, T>();
  return points.filter(point => {
    const col = Math.floor(point.x / spacing), row = Math.floor(point.y / spacing);
    for (let x = col - 1; x <= col + 1; x++) {
      for (let y = row - 1; y <= row + 1; y++) {
        const other = buckets.get(`${x},${y}`);
        if (other && Math.abs(other.x - point.x) < spacing && Math.abs(other.y - point.y) < spacing) return false;
      }
    }
    buckets.set(`${col},${row}`, point);
    return true;
  });
}

const ExposureStep = memo(function ExposureStep({ node, index, depthRank, depthCount, project, budget }: {
  node: WorkflowProgress; index: number; depthRank: number; depthCount: number; project: Project; budget: number;
}) {
  const e = node.exposure!;
  const spots = useMemo(() => sampleExposureLattice(e.model, e.shape, e.plan.lattice, budget, e.parameters),
    [e.model, e.shape, e.plan.lattice, e.parameters, budget]);
  const passSamples = e.passSamples ?? e.receivedSamples ?? 0;
  const fraction = exposureTraceFraction(passSamples, e.plan.count,
    node.status === "completed" || e.passComplete === true);
  const color = COLORS[index % COLORS.length];
  const circle = "cx" in e.shape && ("radius" in e.shape || "r_outer" in e.shape) ? e.shape : null;
  const projectSpot = useMemo<Project>(() => circle
    ? (x, y) => {
      const center = project(circle.cx, circle.cy);
      const xUnit = project(circle.cx + 1, circle.cy);
      const pixelsPerWorldUnit = Math.hypot(xUnit.x - center.x, xUnit.y - center.y);
      return { x: center.x + (x - circle.cx) * pixelsPerWorldUnit,
        y: center.y + (y - circle.cy) * pixelsPerWorldUnit };
    }
    : project, [circle, project]);
  const points = useMemo(() => spots.map(p => ({ ...projectSpot(p.x, p.y), order: p.order, connect: p.connect })), [spots, projectSpot]);
  const path = useMemo(() => points.map(p => `${p.connect ? "L" : "M"}${p.x},${p.y}`).join(" "), [points]);
  const markers = useMemo(() => spacedMarkers(points), [points]);
  const markerPath = (active: boolean) => markers.filter(p => (p.order <= fraction) === active)
    .map(p => `M${p.x - 1.5},${p.y}a1.5,1.5 0 1,0 3,0a1.5,1.5 0 1,0 -3,0`).join("");
  const pending = markerPath(false), painted = markerPath(true);
  const traced = points.filter(p => p.order <= fraction);
  const headFraction = exposureHeadFraction(passSamples, e.plan.count);
  const headPoints = points.filter(p => p.order <= headFraction);
  const last = headPoints[headPoints.length - 1];
  const b = patternBounds(e.depthBand ?? e.shape);
  const corners = [[b.x_start,b.y_start], [b.x_end,b.y_start], [b.x_end,b.y_end], [b.x_start,b.y_end]]
    .map(([x,y]) => project(x,y));
  const gray = Math.round(225 - 170 * depthRank / depthCount);
  const center = project((b.x_start+b.x_end)/2, (b.y_start+b.y_end)/2);
  return <g pointerEvents="none" data-exposure-step={node.id}>
    {e.requestedDepthUM !== undefined && <polygon points={corners.map(p=>`${p.x},${p.y}`).join(" ")}
      fill={`rgb(${gray},${gray},${gray})`} fillOpacity={node.status === "upcoming" ? 0.25 : 0.78}
      stroke="#cbd5e1" strokeWidth={0.6} vectorEffect="non-scaling-stroke" />}
    <path d={path} fill="none" stroke="#22d3ee" strokeWidth={0.8} opacity={0.5} vectorEffect="non-scaling-stroke" />
    <path d={traced.map(p => `${p.connect ? "L" : "M"}${p.x},${p.y}`).join(" ")}
      fill="none" stroke={color} strokeWidth={0.65} opacity={0.6} vectorEffect="non-scaling-stroke" />
    {pending && <path data-exposure-spots="pending" d={pending} fill="none" stroke="#ffeb3b"
      strokeWidth={0.85} opacity={0.6} vectorEffect="non-scaling-stroke" />}
    {painted && <path data-exposure-spots="active" d={painted} fill="none" stroke="#ffeb3b"
      strokeWidth={1.4} vectorEffect="non-scaling-stroke" />}
    {node.status === "current" && last && <circle cx={last.x} cy={last.y} r={3.5}
      fill="none" stroke="white" strokeWidth={1.25} vectorEffect="non-scaling-stroke" />}
    {e.requestedDepthUM !== undefined && <text x={center.x} y={center.y} textAnchor="middle"
      fill="white" stroke="#111827" strokeWidth={2.5} paintOrder="stroke" fontSize={11}>
      {depthRank} · {e.requestedDepthUM.toFixed(2)} µm
    </text>}
  </g>;
});

export function ExposureLatticeGeometry({ project }: { project: Project }) {
  const nodes = useAppSelector(selectExposurePreview);
  const steps = nodes.filter(n => n.exposure);
  const budget = Math.max(4, Math.floor(3000 / Math.max(1, steps.length)));
  const counts = new Map<string, number>(), ranks = new Map<string, number>();
  for (const step of steps) {
    const key = step.id.split(":")[0];
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return <g>{steps.map((n,i) => {
    const key = n.id.split(":")[0], rank = (ranks.get(key) ?? 0) + 1;
    ranks.set(key, rank);
    return <ExposureStep key={n.id} node={n} index={i} depthRank={rank}
      depthCount={counts.get(key)!} project={project} budget={budget} />;
  })}</g>;
}

/** Independent overlay: exposure detector values never replace the acquired image. */
export function ExposureLatticeOverlay({ transforms: displayTransforms }: {
  transforms?: {rotate90: boolean; xflip: boolean; yflip: boolean};
}) {
  const roi = useAppSelector(s => s.scan.roi);
  const configuredTransforms = useAppSelector(s => s.scan.streamTransforms);
  const transforms = displayTransforms ?? configuredTransforms;
  const bounds = imageWorldBounds(roi);
  const project: Project = (wx,wy) => {
    let x = (wx-bounds.x_origin)/(bounds.x_end-bounds.x_origin);
    let y = (wy-bounds.y_origin)/(bounds.y_end-bounds.y_origin);
    if (transforms.rotate90) [x,y] = [1-y,x];
    if (transforms.xflip) x=1-x;
    if (transforms.yflip) y=1-y;
    return {x:x*640,y:y*640};
  };
  return <svg className="exposure-lattice-overlay" viewBox="0 0 640 640" preserveAspectRatio="none"
    aria-hidden="true"><ExposureLatticeGeometry project={project} /></svg>;
}

/** Separate raster canvas for the on-the-fly View frames; the exposure image and its trace stay intact below it. */
export function ExposureViewCanvasOverlay({ transforms, processingViewport = false, displayLevels }: {
  transforms?: StreamTransforms; processingViewport?: boolean;
  displayLevels?: ResolvedLevels;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const frames = useAppSelector(s => s.image.exposureViewFrames);
  const roi = useAppSelector(s => s.scan.roi);
  const specs = useAppSelector(s => s.processing.specs);
  const instances = useAppSelector(s => s.processing.instances);
  const viewZoom = useAppSelector(s => s.exposure.viewZoom);
  const viewPhase = useAppSelector(s => s.exposure.viewPhase);
  const viewActive = viewPhase === "queued" || viewPhase === "scanning";
  const scanBounds = useMemo(() => squareExposureViewRegions(
    exposureViewScanRegions(specs, instances, roi).regions, viewZoom, roi),
    [specs, instances, roi, viewZoom]);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.width = 640; canvas.height = 640;
    const context = canvas.getContext("2d");
    if (!context) return;
    context.clearRect(0, 0, 640, 640);
    const field = imageWorldBounds(roi);
    const viewport = viewportBounds(roi);
    const worldWidth = field.x_end - field.x_origin, worldHeight = field.y_end - field.y_origin;
    if ((!frames.length && !viewActive) || !worldWidth || !worldHeight) return;
    const projectX = (x: number) => processingViewport ? worldToCanvasX(x, field, viewport) : (x - field.x_origin) / worldWidth * 640;
    const projectY = (y: number) => processingViewport ? worldToCanvasY(y, field, viewport) : (y - field.y_origin) / worldHeight * 640;
    const lut = displayLevels ? grayLevelLut(displayLevels) : null;
    for (const frame of frames) {
      let low = 65535, high = 0;
      for (const value of frame.pixels) { if (value < low) low = value; if (value > high) high = value; }
      const span = Math.max(1, high - low);
      const scratch = document.createElement("canvas");
      scratch.width = scratch.height = frame.resolution;
      const scratchContext = scratch.getContext("2d");
      if (!scratchContext) continue;
      const image = scratchContext.createImageData(frame.resolution, frame.resolution);
      for (let i = 0; i < frame.pixels.length; i++) {
        const gray = lut
          ? lut[Math.max(0, Math.min(255, Math.round(frame.pixels[i] / ROI_GRAY_SAMPLE_SCALE)))]
          : Math.max(0, Math.min(255, Math.round((frame.pixels[i] - low) * 255 / span)));
        const offset = i * 4;
        image.data[offset] = image.data[offset + 1] = image.data[offset + 2] = gray;
        image.data[offset + 3] = 220;
      }
      scratchContext.putImageData(image, 0, 0);
      const x = projectX(frame.bounds.x_start);
      const y = projectY(frame.bounds.y_start);
      const width = projectX(frame.bounds.x_end) - x;
      const height = projectY(frame.bounds.y_end) - y;
      context.drawImage(scratch, x, y, width, height);
    }
    const paths = frames.length ? frames.map(frame => frame.bounds) : scanBounds;
    context.save();
    context.strokeStyle = "rgba(34, 211, 238, 0.9)";
    context.lineWidth = 1;
    for (const bounds of paths) {
      const x0 = projectX(bounds.x_start);
      const y0 = projectY(bounds.y_start);
      const width = projectX(bounds.x_end) - x0;
      const height = projectY(bounds.y_end) - y0;
      context.beginPath();
      context.rect(x0, y0, width, height);
      context.stroke();
    }
    context.restore();
    if (!processingViewport && transforms) orientCanvas(canvas, transforms);
  }, [frames, roi, transforms, viewActive, scanBounds, processingViewport, displayLevels]);
  if (!frames.length && !viewActive) return null;
  return <canvas ref={canvasRef} className="exposure-view-canvas" width={640} height={640}
    aria-label="View scan overlay for pattern ROIs" />;
}

/** Sample-weighted progress across every pattern and pass in the exposure run. */
export function ExposureLatticeProgress() {
  const { t } = useTranslation();
  const progress = useAppSelector(s => s.exposure.progress);
  const hasPattern = useAppSelector(s => Object.values(s.processing.instances).some(instance => instance.roi !== null));
  if (!hasPattern) return null;
  let total = 0, received = 0;
  for (const node of progress) {
    if (!node.exposure) continue;
    const expected = node.exposure.plan.count * node.exposure.plan.passes;
    if (!(expected > 0)) continue;
    total += expected;
    received += node.status === "completed" ? expected
      : Math.max(0, Math.min(expected, node.exposure.receivedSamples ?? 0));
  }
  const percent = total > 0 ? Math.min(100, received / total * 100) : 0;
  return <div className="progress exposure-lattice-progress" role="progressbar"
    aria-label={`${t("canvas.scanParams.exposureLattice")} · ${t("canvas.meta.progress")}`}
    aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)}>
    <span style={{width: `${percent}%`}} />
  </div>;
}

function MillingProgressMessage({ progress, phase }: {progress: MillingProgress; phase: ExposurePhase}) {
  const { t, fmt } = useTranslation();
  const { match, recentCorrections } = progress;
  const seconds = (ms: number) => fmt(ms / 1000, {maximumFractionDigits: 2});
  const signed = (n: number, digits: number) => fmt(n, {signDisplay: "exceptZero", maximumFractionDigits: digits});
  const percent = (n: number) => fmt(n, {style: "percent", maximumFractionDigits: 1});
  const status = phase === "completed" ? t("processing.exposure.status.completed")
    : phase === "stopped" ? t("processing.exposure.status.stopped")
    : phase === "stopping" ? t("processing.advanced.progressStopping")
    : phase === "paused" ? t("processing.advanced.progressPaused")
    : phase === "error" ? null
    : t(`processing.advanced.progress.${progress.stage}`, {captured: progress.captured, frames: progress.frames});
  const matchQuality = (record: MillingMatchReport) => record.correlation !== undefined && record.threshold !== undefined && record.matchedFrames !== undefined
    ? t("processing.advanced.matchQuality", {score: percent(record.correlation), threshold: percent(record.threshold / 100), matched: record.matchedFrames, frames: progress.frames})
    : t("processing.advanced.matchFound");
  const trackingMode = (record: MillingMatchReport) => record.trackedAxes.length === 2
    ? null : t("processing.advanced.axisOnly", {axis: record.trackedAxes[0]?.toUpperCase(), blocked: (record.trackedAxes[0] === "x" ? "Y" : "X")});
  const drift = (record: MillingMatchReport) => t("processing.advanced.driftDetected", {
    pass: fmt(record.pass), x: signed(record.drift.um[0], 6), y: signed(record.drift.um[1], 6),
    dx: signed(record.drift.dac[0], 3), dy: signed(record.drift.dac[1], 3),
  });
  const correction = (record: MillingMatchReport) => {
    const shift = record.correction;
    if (!shift) return null;
    return t(shift.applied ? "processing.advanced.correctionApplied" : "processing.advanced.correctionMeasured", {
      pass: fmt(record.pass), x: signed(shift.um[0], 6), y: signed(shift.um[1], 6),
      dx: signed(shift.dac[0], 0), dy: signed(shift.dac[1], 0),
    });
  };

  return <section className="exposure-lattice-message exposure-lattice-message--view">
    <div className="milling-message__live" role="status">
      <strong>{t("processing.advanced.progressTitle")}{progress.pass > 0 && ` · ${t("processing.advanced.progressPass", {pass: fmt(progress.pass), total: fmt(progress.totalPasses)})}`}</strong>
      {status && <span>{status}</span>}
      <EightPoleRuntimeInfo />
      {progress.referenceReady && <span>{t("processing.advanced.referenceReady", {frames: progress.frames})}</span>}
      {progress.rasterSize && <span>{t("processing.advanced.captureSize", {size: progress.rasterSize})}</span>}
      {progress.timing && <span>{t("processing.advanced.cycleTiming", {
        total: seconds(progress.timing.cycleMs), capture: seconds(progress.timing.captureMs),
        match: seconds(progress.timing.matchMs), exposure: seconds(progress.timing.exposureMs),
        other: seconds(progress.timing.otherMs),
      })}</span>}
      {match && <span>{t(match.pass ? "processing.advanced.passMatch" : "processing.advanced.referenceMatch", {pass: fmt(match.pass)})} · {matchQuality(match)}{trackingMode(match) && ` · ${trackingMode(match)}`}</span>}
      {match && match.pass > 0 && <span className="exposure-lattice-message__data">{drift(match)}</span>}
      {match && match.pass > 0 && match.correction && <span className={match.correction.applied ? "exposure-lattice-message__correction--applied" : undefined}>{correction(match)}</span>}
    </div>
    {recentCorrections.length > 0 && <details>
      <summary>{t("processing.advanced.recentCorrections", {count: recentCorrections.length})}</summary>
      <ul className="milling-message__history">
        {recentCorrections.map(record => <li key={record.pass}>
          {drift(record)}<br />
          {record.correction && <span className={record.correction.applied ? "exposure-lattice-message__correction--applied" : undefined}>{correction(record)}</span>}
          {record.correction && " · "}{matchQuality(record)}{trackingMode(record) && ` · ${trackingMode(record)}`}
        </li>)}
      </ul>
    </details>}
  </section>;
}

export function ExposureLatticeMessage() {
  const { t } = useTranslation();
  const progress = useAppSelector(selectExposurePreview);
  const { error, phase, millingProgress, viewPhase, viewError, viewReceivedSamples, viewReceivedChunks, viewExpectedSamples } = useAppSelector(s => s.exposure);
  const hasPattern = useAppSelector(s => Object.values(s.processing.instances).some(instance => instance.roi !== null));
  if (!hasPattern && !millingProgress && !error) return null;
  const steps = progress.filter(n => n.exposure);
  const viewing = viewPhase === "queued" || viewPhase === "scanning";
  const node = steps.find(n => n.status === "current") ?? [...steps].reverse().find(n => n.status !== "upcoming") ?? steps[0];
  const errorMessage = error && (
    <div className="exposure-lattice-message exposure-lattice-message--error" role="alert">
      <strong>{t("canvas.scanParams.exposureLattice")} · {t("processing.exposure.status.error")}</strong>
      <span>{error}</span>
    </div>
  );
  // The one-time View scan has its own message pane while it is queued or scanning: it reports the
  // data chunks as they arrive. Completed/stopped Views are drawn on the canvas and need no pane.
  const viewMessage = (viewing || viewPhase === "error") && (
    <div className={`exposure-lattice-message exposure-lattice-message--view${viewPhase === "error" ? " exposure-lattice-message--error" : ""}`}
      role={viewPhase === "error" ? "alert" : "status"} aria-live="polite">
      <span>{t(`processing.exposure.viewStatus.${viewPhase}` as TranslationKey)}</span>
      <EightPoleRuntimeInfo />
      {viewPhase === "scanning" && viewExpectedSamples > 0 && <span className="exposure-lattice-message__data">
        {viewReceivedSamples >= viewExpectedSamples
          ? t("processing.exposure.viewFinishing", {samples: viewExpectedSamples.toLocaleString()})
          : viewReceivedChunks
          ? t("processing.exposure.viewData", {samples: viewReceivedSamples.toLocaleString(), expected: viewExpectedSamples.toLocaleString(), chunks: viewReceivedChunks.toLocaleString()})
          : t("processing.exposure.viewWaitingData", {expected: viewExpectedSamples.toLocaleString()})}
      </span>}
      {viewError && <span>{viewError}</span>}
    </div>
  );
  const millingMessage = millingProgress && <MillingProgressMessage progress={millingProgress} phase={phase} />;
  if (!node?.exposure || viewing) return <>{errorMessage}{millingMessage}{viewMessage}</>;
  const e = node.exposure, p = e.plan;
  const index = steps.indexOf(node)+1;
  return <>
    {errorMessage}
    {millingMessage}
    {viewMessage}
    <div className="exposure-lattice-message exposure-lattice-message--pattern" role="status" aria-live="polite">
    <strong>{t("canvas.scanParams.exposureLattice")} · {node.pattern} · {node.caption} · {t(`processing.exposure.status.${node.status}` as TranslationKey)}</strong>
    <span>{e.beamCurrentPA} pA · Ø {(p.spotDiameterUM*1000).toFixed(1)} nm · {t("processing.exposure.pitch")} {(p.spacingUM*1000).toFixed(2)} nm · OL {p.overlapPct}% · {Number((e.dwellUS / US_PER_MS).toPrecision(15))} ms · {p.lattice.axis.toUpperCase()} · {p.countExact ? "" : "≈"}{p.count.toLocaleString()} {t("processing.exposure.spots")} · {p.passes} {t("processing.exposure.passes")}</span>
    <EightPoleRuntimeInfo />
    {e.requestedDepthUM !== undefined && <span>Material {e.material ?? "—"} · Depth {e.requestedDepthUM.toFixed(3)} µm · Layer {e.incrementUM?.toFixed(3) ?? "—"} µm · Sr {e.removalRate ? `${e.removalRate.toPrecision(4)} µm³/nC` : "not calibrated"}</span>}
    {e.lineSpacingUM !== undefined && <span>{t("processing.exposure.lineSpacing")} {e.lineSpacingUM.toFixed(4)} µm</span>}
    <span className="exposure-lattice-message__legend">
      <span style={{color:"#22d3ee"}}>○ {t("processing.exposure.path")}</span>
      <span style={{color:COLORS[(index-1)%COLORS.length]}}>○ {t("processing.exposure.trace")}</span>
      <span>○ {t("processing.exposure.head")}</span>
      <span>{t("processing.exposure.schematic")}</span>
      {steps.some(n=>n.exposure?.requestedDepthUM !== undefined) && <span>{t("processing.exposure.depth")}</span>}
    </span>
    </div>
  </>;
}
