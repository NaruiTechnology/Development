import {useEffect, useId, useRef, useState, type PointerEvent} from "react";
import {useAppSelector} from "../store";
import {applyGrayLut, grayHistogram, grayLevelLut, resolveLevels} from "../lib/displayLevels";
import {sharpenGrayImage} from "../lib/sharpenGray";
import {useTranslation} from "../i18n";
import {detectNotchEdges, recessPreview, type ImagePoint, type NotchEdge, type NotchRect} from "../lib/notchEdges";
import type {GrayEndpointProgress} from "../lib/profileEndpoint";
import {HelpPopover} from "./HelpPopover";
import {Icon} from "./Icon";
import {NumberStepperInput} from "./NumberStepperField";
import {useCustomPatternMatchState} from "./CustomPatternsCard";
import {LoadingSpinner} from "./LoadingSpinner";
import type {ProfileNotchDrawing} from "../lib/profileSeries";
import {planNotchExposure} from "../lib/notchExposure";
import {NotchLiveInset, NotchLiveView, NotchLiveViewStatus} from "./NotchLiveView";
import type {LensLookup} from "../lib/lensLookup";
import type {PatternParameters} from "../lib/processingPatterns";

export interface NotchExposureInputs {
  parameters: PatternParameters;
  lookup: LensLookup;
  adcHalfPeriod?: number;
  /** Pattern instance whose live detector frames are shown in the semicircle. */
  patternKey: string;
  /** Magnification selected by the shared LiveView zoom spinner. */
  viewZoom: number;
  /** Physical extent of the profile image; fixture images have none. */
  bounds: {x_start: number; x_end: number; y_start: number; y_end: number} | null;
  /** Calibrated main-canvas width used when a saved profile has no recorded bounds. */
  scaleExtentUM?: number | null;
}

function profileScaleBar(extentUM: number | null, pixelWidth: number) {
  if (!extentUM || !Number.isFinite(extentUM) || extentUM <= 0 || !pixelWidth) return null;
  const target = extentUM * 0.2;
  const magnitude = 10 ** Math.floor(Math.log10(target));
  const ratio = target / magnitude;
  const lengthUM = magnitude * (ratio >= 5 ? 5 : ratio >= 2 ? 2 : 1);
  return {pixelWidth: pixelWidth * lengthUM / extentUM, label: `${Number(lengthUM.toPrecision(3))} µm`};
}

export function LayerControl({image, captureStatus, captureKey,
  notchDrawing, onNotchDrawingChange,
  zoom, onZoomChange, exposure,
  saving, saveStatus, saveError,
  busy, playing, tolerance, extraPasses, doseGuard, guardValid, edited, saved, canSave,
  playIndex, sampleCount, playbackResult, syntheticDose, samePattern,
  onToleranceChange, onExtraPassesChange, onDoseGuardChange, onSave, onTogglePlayback, onReset}: {
  image: string | null;
  captureStatus: string;
  captureKey: string;
  notchDrawing: ProfileNotchDrawing | null;
  onNotchDrawingChange: (drawing: ProfileNotchDrawing | null) => void;
  zoom: number;
  onZoomChange: (zoom: number) => void;
  exposure?: NotchExposureInputs | null;
  saving: boolean;
  saveStatus: "success" | "failed" | null;
  saveError: string | null;
  busy: boolean;
  playing: boolean;
  tolerance: number;
  extraPasses: number;
  doseGuard: string;
  guardValid: boolean;
  edited: boolean;
  saved: boolean;
  canSave: boolean;
  playIndex: number;
  sampleCount: number;
  playbackResult: GrayEndpointProgress | null;
  syntheticDose: boolean;
  samePattern: boolean;
  onToleranceChange: (value: number) => void;
  onExtraPassesChange: (value: number) => void;
  onDoseGuardChange: (value: string) => void;
  onSave: () => void;
  onTogglePlayback: () => void;
  onReset: () => void;
}) {
  const {t} = useTranslation();
  const disabled = playing || busy;
  return <div className="layer-control">
    <ProfileDrawing key={captureKey} image={image} status={captureStatus}
      notchDrawing={notchDrawing} onNotchDrawingChange={onNotchDrawingChange} zoom={zoom} onZoomChange={onZoomChange} exposure={exposure} />
    <div className="profile-gray__controller-fields">
      <label><span>{t("processing.customPatterns.profileDoseTolerance")}</span> <NumberStepperInput className="profile-gray__controller-spinner" ariaLabel={t("processing.customPatterns.profileDoseTolerance")}
        value={tolerance} disabled={disabled} min={0} max={100}
        onValueChange={value => {
          const parsed = Number(value);
          if (!value.trim() || !Number.isFinite(parsed)) return;
          onToleranceChange(Math.max(0, Math.min(100, parsed)));
        }} /></label>
      <label><span>{t("processing.customPatterns.profileControllerExtraPasses")}</span> <NumberStepperInput className="profile-gray__controller-spinner" ariaLabel={t("processing.customPatterns.profileControllerExtraPasses")}
        value={extraPasses} disabled={disabled} min={0} max={1000} step={1}
        onValueChange={value => { const parsed = Number(value); if (value.trim() && Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 1000) onExtraPassesChange(parsed); }} /></label>
      <div className="profile-gray__guard-field">
        <div className="profile-gray__guard-heading"><span>{t("processing.customPatterns.profileControllerGuard")}</span>
          <HelpPopover title={t("processing.customPatterns.profileControllerGuard")} ariaLabel={t("processing.customPatterns.profileGuardHelpAria")} size="fit">
            <p>{t("processing.customPatterns.profileGuardHelpIntro")}</p>
            <p>{t("processing.customPatterns.profileGuardHelpFormula")}</p>
            <div className="dwell-help__table-wrap"><table className="dwell-help__table">
              <caption>{t("processing.customPatterns.profileGuardHelpExample")}</caption>
              <thead><tr><th scope="col">{t("processing.customPatterns.profileGuardHelpEntry")}</th><th scope="col">{t("processing.customPatterns.profileGuardHelpLimit")}</th></tr></thead>
              <tbody><tr><td>{t("processing.customPatterns.profileGuardHelpBlank")}</td><td>13.5</td></tr>
                <tr><td>12</td><td>12</td></tr><tr><td>16</td><td>13.5</td></tr></tbody>
            </table></div>
            <p>{t("processing.customPatterns.profileGuardHelpBehavior")}</p>
            <p>{t("processing.customPatterns.profileGuardHelpUnits")}</p>
            <p>{t("processing.customPatterns.profileGuardHelpScope")}</p>
          </HelpPopover>
        </div>
        <NumberStepperInput className="profile-gray__controller-spinner"
          value={doseGuard} disabled={disabled} min={0} step={0.01} invalid={!guardValid}
          ariaLabel={t("processing.customPatterns.profileControllerGuard")} onValueChange={onDoseGuardChange} />
      </div>
    </div>
    {!guardValid && <small role="alert">{t("processing.customPatterns.profileControllerGuardInvalid")}</small>}
    <fieldset className="profile-gray__controller-buttons">
      <legend>{t("processing.customPatterns.profileControllerGroup")}</legend>
      <div>
        <button type="button" className={`btn profile-gray__controller-save-btn${saving ? " profile-gray__controller-save-btn--saving" : saveStatus ? ` profile-gray__controller-save-btn--${saveStatus}` : ""}`}
          disabled={!canSave || disabled || saving} onClick={onSave}>
          {saving ? <><LoadingSpinner inline size={18} ariaLabel={t("settings.admin.customPatterns.saving")} />{t("settings.admin.customPatterns.saving")}</>
            : <><Icon name="save" />{t("processing.customPatterns.profileControllerSave")}</>}
        </button>
        <button type="button" className="btn" disabled={!guardValid || busy} onClick={onTogglePlayback}>
          <Icon name={playing ? "pause" : "play"} />
          {playing ? t("processing.customPatterns.profilePausePlayback") : playIndex ? t("processing.customPatterns.profileReplayButton") : t("processing.customPatterns.profilePlay")}
        </button>
        <button type="button" className="btn" onClick={onReset}>
          <Icon name="refresh" />{t("processing.customPatterns.profileReset")}
        </button>
      </div>
    </fieldset>
    {saveError && <p role="alert">{saveError}</p>}
    <small>{t(edited ? "processing.customPatterns.profileControllerUnsaved" : saved ? "processing.customPatterns.profileControllerSaved" : "processing.customPatterns.profileControllerDraft")}</small>
    <span role="status" className={playIndex ? "profile-gray__replay-status" : undefined}>{t("processing.customPatterns.profileStatus", {
      sample: playIndex,
      total: sampleCount,
      result: playbackResult?.result === "tracking" ? t("processing.customPatterns.profileTracking") : playbackResult?.result ?? t("processing.customPatterns.profileTracking"),
      reason: playbackResult?.reason ? `: ${playbackResult.reason}` : "",
      matched: playbackResult?.next ?? 0,
    })}</span>
    <small>{t(syntheticDose ? "processing.customPatterns.profileSyntheticDose" : "processing.customPatterns.profileSavedDose")} {t("processing.customPatterns.profilePlaybackOffline")}</small>
    {!samePattern && <small>{t("processing.customPatterns.profileProvenance")}</small>}
  </div>;
}

function ProfileDrawing({image, status, notchDrawing, onNotchDrawingChange, zoom, onZoomChange, exposure}: {
  exposure?: NotchExposureInputs | null;
  image: string | null; status: string; notchDrawing: ProfileNotchDrawing | null;
  onNotchDrawingChange: (drawing: ProfileNotchDrawing | null) => void;
  zoom: number; onZoomChange: (zoom: number) => void;
}) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const pixels = useRef<ImageData | null>(null);
  const drag = useRef<{pointerId: number; origin: ImagePoint; moved: boolean} | null>(null);
  const [size, setSize] = useState({width: 0, height: 0});
  const [sharpness, setSharpness] = useState(50);
  const displayReady = useRef(false);
  const [notch, setNotch] = useState<NotchRect | null>(null);
  const [edges, setEdges] = useState<NotchEdge[]>([]);
  const [edge, setEdge] = useState<NotchEdge | null>(null);
  const [end, setEnd] = useState<ImagePoint | null>(null);
  const [mode, setMode] = useState<"notch" | "edge" | "recess">("notch");
  const [zoomValue, setZoomValue] = useState(zoom);
  const [showPasses, setShowPasses] = useState(true);
  const [showLive, setShowLive] = useState(true);
  const [pass, setPass] = useState(1);
  const livePass = useAppSelector(state => {
    const frame = state.image.millingFrame;
    return exposure && frame?.key.startsWith(`${exposure.patternKey}:`) ? frame.pass : 0;
  });
  useEffect(() => {
    if (showLive && livePass > 0) setPass(livePass);
  }, [showLive, livePass]);
  const [imageWidthUM, setImageWidthUM] = useState("");
  const [error, setError] = useState("");
  const customMatch = useCustomPatternMatchState();
  useEffect(() => {
    let active = true;
    pixels.current = null; displayReady.current = false; drag.current = null; setSize({width: 0, height: 0}); setNotch(notchDrawing?.notch ?? null); setEdges([]); setEdge(notchDrawing?.edge ?? null); setEnd(notchDrawing?.end ?? null); setMode(notchDrawing ? "recess" : "notch"); setSharpness(50); setError("");
    if (!image) return;
    const bitmap = new Image();
    bitmap.onload = () => {
      if (!active || !canvas.current) return;
      const scale = Math.min(1, 1024 / Math.max(bitmap.naturalWidth, bitmap.naturalHeight));
      const width = Math.max(1, Math.round(bitmap.naturalWidth * scale)), height = Math.max(1, Math.round(bitmap.naturalHeight * scale));
      const target = canvas.current;
      target.width = width; target.height = height;
      const context = target.getContext("2d", {willReadFrequently: true});
      if (!context) {setError("The image canvas is unavailable."); return;}
      context.drawImage(bitmap, 0, 0, width, height);
      try {
        pixels.current = context.getImageData(0, 0, width, height);
        if (notchDrawing) setEdges(detectNotchEdges(pixels.current.data, width, height, notchDrawing.notch));
        const display = new ImageData(new Uint8ClampedArray(pixels.current.data), width, height);
        applyGrayLut(display.data, grayLevelLut(resolveLevels(grayHistogram(display.data), {mode: "auto"}, 255 * 256)));
        sharpenGrayImage(display.data, width, height, sharpness);
        context.putImageData(display, 0, 0);
        displayReady.current = true;
        setSize({width, height});
      }
      catch {setError("The profile image could not be read.");}
    };
    bitmap.onerror = () => {if (active) setError("The profile image could not be loaded.");};
    bitmap.src = image;
    return () => {active = false;};
  }, [image]);
  useEffect(() => {
    const source = pixels.current;
    const context = canvas.current?.getContext("2d");
    if (!source || !context || !displayReady.current) return;
    const display = new ImageData(new Uint8ClampedArray(source.data), source.width, source.height);
    applyGrayLut(display.data, grayLevelLut(resolveLevels(grayHistogram(display.data), {mode: "auto"}, 255 * 256)));
    sharpenGrayImage(display.data, display.width, display.height, sharpness);
    context.putImageData(display, 0, 0);
  }, [sharpness, size]);
  useEffect(() => {
    setNotch(notchDrawing?.notch ?? null);
    setEdge(notchDrawing?.edge ?? null);
    setEnd(notchDrawing?.end ?? null);
    setMode(notchDrawing ? "recess" : "notch");
    if (notchDrawing && pixels.current) setEdges(detectNotchEdges(pixels.current.data, size.width, size.height, notchDrawing.notch));
    else if (!notchDrawing) setEdges([]);
  }, [notchDrawing, size.width, size.height]);
  useEffect(() => setZoomValue(zoom), [zoom]);
  const point = (event: PointerEvent<SVGSVGElement>): ImagePoint => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {x: Math.max(0, Math.min(size.width, (event.clientX - rect.left) * size.width / rect.width)),
      y: Math.max(0, Math.min(size.height, (event.clientY - rect.top) * size.height / rect.height))};
  };
  const box = (a: ImagePoint, b: ImagePoint): NotchRect => ({x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y)});
  const selectEdge = (selected: NotchEdge, region: NotchRect) => {
    const dx = region.x + region.width / 2 - selected.x;
    const dy = region.y + region.height / 2 - selected.y;
    const radius = Math.max(3, Math.min(region.width, region.height) / 2);
    const offset = dx * selected.nx + dy * selected.ny < 0 ? -radius : radius;
    const nextEnd = {x: selected.x + offset * selected.nx, y: selected.y + offset * selected.ny};
    setEdge(selected);
    setEnd(nextEnd);
    onNotchDrawingChange({notch: region, edge: selected, end: nextEnd});
    setMode("recess");
    setError("");
  };
  const down = (event: PointerEvent<SVGSVGElement>) => {
    if (event.button !== 0 || drag.current) return;
    const p = point(event);
    if (mode === "edge") {
      const tolerance = 36 * size.width / event.currentTarget.getBoundingClientRect().width;
      const alternatives = edges.filter(candidate => !edge || Math.hypot(candidate.x - edge.x, candidate.y - edge.y) > Math.max(4, size.width / 240));
      const candidates = alternatives.length ? alternatives : edges;
      const nearest = candidates.reduce<NotchEdge | null>((best, candidate) =>
        Math.hypot(candidate.x - p.x, candidate.y - p.y) < Math.hypot((best?.x ?? Infinity) - p.x, (best?.y ?? Infinity) - p.y) ? candidate : best, null);
      if (!notch || !nearest || Math.hypot(nearest.x - p.x, nearest.y - p.y) > tolerance) {setError("Click a yellow edge candidate inside the notch rectangle."); return;}
      selectEdge(nearest, notch);
    }
    drag.current = {pointerId: event.pointerId, origin: p, moved: false};
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const move = (event: PointerEvent<SVGSVGElement>) => {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const p = point(event);
    active.moved ||= p.x !== active.origin.x || p.y !== active.origin.y;
    if (mode === "notch") setNotch(box(active.origin, p));
    if (mode === "recess" && active.moved && edge && recessPreview(edge, p)) setEnd(p);
  };
  const up = (event: PointerEvent<SVGSVGElement>) => {
    const active = drag.current;
    if (!active || active.pointerId !== event.pointerId) return;
    drag.current = null;
    const p = point(event);
    if (mode === "notch") {
      const next = box(active.origin, p);
      if (!pixels.current || next.width < 4 || next.height < 4) {
        setNotch(null);
        setError("Draw a larger rectangle around the notch.");
        return;
      }
      setNotch(next);
      const found = detectNotchEdges(pixels.current.data, size.width, size.height, next);
      setEdges(found);
      const center = {x: next.x + next.width / 2, y: next.y + next.height / 2};
      const distance = (candidate: ImagePoint) => Math.hypot(candidate.x - center.x, candidate.y - center.y);
      const closest = found.reduce<NotchEdge | undefined>((best, candidate) =>
        !best || distance(candidate) < distance(best) ? candidate : best, undefined);
      const tall = next.height > next.width;
      selectEdge(closest ?? {...center, nx: tall ? 1 : 0, ny: tall ? 0 : 1, strength: 0}, next);
    } else if (mode === "recess" && (active.moved || p.x !== active.origin.x || p.y !== active.origin.y)) {
      if (!edge || !recessPreview(edge, p)) {
        setEnd(notchDrawing?.end ?? end);
        return;
      }
      setEnd(p);
      if (notch) onNotchDrawingChange({notch, edge, end: p});
    }
  };
  const cancel = (event: PointerEvent<SVGSVGElement>) => {
    if (drag.current?.pointerId === event.pointerId) drag.current = null;
  };
  const clipId = useId();
  const preview = edge && end ? recessPreview(edge, end) : null;
  const bounds = exposure?.bounds;
  const liveZoom = showLive && exposure ? exposure.viewZoom : 1;
  // Only the live detector image follows the spinner. The plan stays in profile pixels.
  const offset = (axis: number) => {
    const values = preview?.points.map(point => point[axis]) ?? [0];
    return (1 - liveZoom) * (Math.min(...values) + Math.max(...values)) / 2;
  };
  const offsetX = offset(0), offsetY = offset(1);
  const profileImageWidthUM = bounds
    ? Math.abs(bounds.x_end - bounds.x_start)
    : exposure?.scaleExtentUM ?? Number(imageWidthUM);
  const umPerCanvasPixel = size.width > 0 && Number.isFinite(profileImageWidthUM) && profileImageWidthUM > 0
    ? profileImageWidthUM / size.width
    : null;
  const notchSizeLabel = preview
    ? umPerCanvasPixel !== null
      ? `R ${(preview.radius * umPerCanvasPixel).toFixed(2)} µm\nØ ${(preview.radius * 2 * umPerCanvasPixel).toFixed(2)} µm`
      : "R — µm\nØ — µm"
    : "";
  const notchSizeChipWidth = Math.min(160, Math.max(100, size.width - 16));
  const notchSizeChipX = notch
    ? Math.max(8, Math.min(size.width - notchSizeChipWidth - 8, notch.x + notch.width / 2 - notchSizeChipWidth / 2))
    : Math.max(8, (size.width - notchSizeChipWidth) / 2);
  const notchSizeChipY = notch
    ? Math.min(notch.y + notch.height + 6, size.height - 38)
    : 8;
  let passes: ReturnType<typeof planNotchExposure> | null = null, passError = "";
  const umPerPixel = bounds ? {x: Math.abs(bounds.x_end - bounds.x_start) / size.width, y: Math.abs(bounds.y_end - bounds.y_start) / size.height}
    : umPerCanvasPixel ? {x: umPerCanvasPixel, y: umPerCanvasPixel} : null;
  const scaleBar = size.width > 0 ? profileScaleBar(profileImageWidthUM, size.width) : null;
  if (showPasses && exposure && edge && end && size.width && umPerPixel) {
    try { passes = planNotchExposure(edge, end, umPerPixel, exposure.parameters, exposure.lookup, exposure.adcHalfPeriod, zoomValue); }
    catch (failure) { passError = failure instanceof Error ? failure.message : String(failure); }
  }
  const shownPass = passes ? Math.min(pass, passes.plan.passes) : 1;
  const isLayerProfileMatch = customMatch.pattern?.id === -1;
  const matchSucceeded = isLayerProfileMatch && customMatch.status === "complete" && customMatch.matches.length > 0;
  const matchFailed = isLayerProfileMatch && (customMatch.status === "error" ||
    (customMatch.status === "complete" && customMatch.matches.length === 0));
  const startPatternMatch = () => {
    const source = canvas.current;
    if (!source || !size.width || customMatch.status === "matching") return;
    window.dispatchEvent(new CustomEvent("ionbeam:layer-profile-match", {detail: {imageData: source.toDataURL("image/png")}}));
  };
  return <div className="layer-control__drawing">
    {image && <>
      {size.width > 0 && <p>{mode === "notch" ? "Drag a rectangle around the notch."
        : mode === "edge" ? "Click a yellow edge candidate inside the rectangle to switch edges."
          : edge?.strength === 0 ? "No edge detected. Drag to resize the preview centered in the rectangle."
            : "Drag to adjust the recess radius and side."}</p>}
      <label className="layer-control__zoom">Zoom <input aria-label="Profile image zoom" type="range" min={1} max={8} step={0.25}
        value={zoomValue} onChange={event => { const nextZoom = Number(event.target.value); setZoomValue(nextZoom); onZoomChange(nextZoom); }} /> <output>{zoomValue}×</output></label>
      <div className="layer-control__view"><div className="layer-control__viewport"><div className="layer-control__canvas-wrap"
        style={{width: size.width ? `${size.width * zoomValue}px` : "100%"}}>
        <canvas ref={canvas} aria-label="Profile image" style={{width: size.width ? `${size.width * zoomValue}px` : "100%"}} />
        {showLive && exposure && preview && size.width > 0 && <NotchLiveView patternKey={exposure.patternKey}
          path={preview.path} viewZoom={liveZoom} offsetX={offsetX} offsetY={offsetY} width={size.width} height={size.height} bounds={exposure.bounds} />}
        {size.width > 0 && <svg className="layer-control__overlay" viewBox={`0 0 ${size.width} ${size.height}`}
          aria-label="Notch and recess drawing" onPointerDown={down} onPointerMove={move} onPointerUp={up}
          onPointerCancel={cancel} onLostPointerCapture={cancel}>
          {notch && <rect x={notch.x} y={notch.y} width={notch.width} height={notch.height} fill="none" stroke="#ffd43b" strokeWidth={Math.max(1, size.width / 500)} />}
          {mode === "edge" && edges.map((candidate, index) => <circle key={index} cx={candidate.x} cy={candidate.y}
            r={Math.max(4, size.width / 160)} fill="#ffe45c" stroke="#07101c" strokeWidth={Math.max(1, size.width / 640)} />)}
          {edge && <circle cx={edge.x} cy={edge.y} r={Math.max(3, size.width / 180)} fill="#ff3030" />}
          {preview && <path d={preview.path} fill={showLive && exposure ? "none" : "rgba(255,0,0,.25)"} stroke="#ff3030" strokeWidth={2} vectorEffect="non-scaling-stroke" />}
          {preview && <defs><clipPath id={clipId}><path d={preview.path} /></clipPath></defs>}
          {passes && <g clipPath={`url(#${clipId})`} pointerEvents="none">
            <g className="layer-control__passes" pointerEvents="none" stroke="#4dabf7"
              opacity={0.15 + 0.35 * shownPass / passes.plan.passes}>
              {passes.lines.map(({from, to}, index) => {
                const length = Math.hypot(to.x - from.x, to.y - from.y) || 1;
                const head = Math.max(1, size.width / 200), ux = (to.x - from.x) / length, uy = (to.y - from.y) / length;
                return <path key={index} fill="none" strokeWidth={1} vectorEffect="non-scaling-stroke"
                  d={`M ${from.x} ${from.y} L ${to.x} ${to.y} M ${to.x - head * (ux + uy)} ${to.y - head * (uy - ux)} L ${to.x} ${to.y} L ${to.x - head * (ux - uy)} ${to.y - head * (uy + ux)}`} />;
              })}
            </g>
            <g className="layer-control__spot-lattice" aria-label="Exposure spot lattice" pointerEvents="none">
              {passes.spots.map((spot, index) => <circle key={index} cx={spot.x} cy={spot.y} r={1.65 / zoomValue}
                fill="#ffeb3b" fillOpacity={0.95} stroke="#111827" strokeWidth={0.55} vectorEffect="non-scaling-stroke" />)}
            </g>
          </g>}
          {preview && <g className="layer-control__notch-size-overlay" role="status" aria-label={notchSizeLabel} pointerEvents="none">
            {notchSizeLabel.split("\n").map((line, index) => <text key={index}
              x={notchSizeChipX + notchSizeChipWidth / 2} y={notchSizeChipY + 8 + index * 8}
              textAnchor="middle" fill="#fff" stroke="#101820" strokeWidth={1.5} paintOrder="stroke"
              fontSize={6.5} fontFamily="ui-monospace, monospace" fontWeight={400} opacity={0.6}>{line}</text>)}
          </g>}
          {scaleBar && <g pointerEvents="none" aria-label={`Scale bar: ${scaleBar.label}`}>
            <path d={`M ${size.width - 14 - scaleBar.pixelWidth} ${size.height - 14} h ${scaleBar.pixelWidth} M ${size.width - 14 - scaleBar.pixelWidth} ${size.height - 20} v 6 M ${size.width - 14} ${size.height - 20} v 6`}
              fill="none" stroke="#101820" strokeWidth={2} vectorEffect="non-scaling-stroke" />
            <path d={`M ${size.width - 14 - scaleBar.pixelWidth} ${size.height - 14} h ${scaleBar.pixelWidth} M ${size.width - 14 - scaleBar.pixelWidth} ${size.height - 20} v 6 M ${size.width - 14} ${size.height - 20} v 6`}
              fill="none" stroke="#fff" strokeWidth={0.75} vectorEffect="non-scaling-stroke" />
            <text x={size.width - 14 - scaleBar.pixelWidth / 2} y={size.height - 25} textAnchor="middle" fill="#fff" stroke="#101820"
              strokeWidth={1.5} paintOrder="stroke" fontSize={6.5} fontWeight={600}>{scaleBar.label}</text>
          </g>}
        </svg>}
      </div></div>
        {showLive && exposure && preview && size.width > 0 && <NotchLiveInset patternKey={exposure.patternKey}
          points={preview.points} profileZoom={zoomValue} width={size.width} height={size.height} bounds={exposure.bounds} viewZoom={exposure.viewZoom} />}
      </div>
      {exposure && !bounds && !exposure.scaleExtentUM && <label className="layer-control__scale-field">Image width (µm) <input className="input" type="number" min={0} step="any"
        aria-label="Profile image width in micrometres" value={imageWidthUM} onChange={event => setImageWidthUM(event.target.value)} /></label>}
      <div className="layer-control__drawing-actions">
        <button type="button" className={`btn layer-control__match-btn${matchSucceeded ? " layer-control__match-btn--success" : matchFailed ? " layer-control__match-btn--failed" : ""}`}
          disabled={!size.width || customMatch.status === "matching"} onClick={startPatternMatch}>
          {customMatch.status === "matching" ? <><LoadingSpinner inline size={14} ariaLabel="Matching profile image" />Matching…</> : <><Icon name="search" />Match</>}
        </button>
        <button type="button" className="btn" disabled={!size.width} onClick={() => {drag.current = null; setMode("notch"); setNotch(null); setEdges([]); setEdge(null); setEnd(null); onNotchDrawingChange(null); setError("");}}><Icon name="refresh" />Redraw</button>
        <button type="button" className="btn layer-control__edge-btn" disabled={edges.length < 2}
          title={edges.length < 2 ? "Available when at least two edge candidates are detected inside the notch rectangle." : "Select a different detected edge inside the notch rectangle."}
          onClick={() => {drag.current = null; setMode("edge"); setError("");}}><Icon name="target" />Choose another edge</button>
      </div>
      {exposure && preview && <div className="layer-control__exposure">
        <label className="checkbox layer-control__toggle"><input type="checkbox" aria-label="Show LiveView in semicircle" checked={showLive} onChange={event => setShowLive(event.target.checked)} /> LiveView in semicircle</label>
        {showLive && <NotchLiveViewStatus patternKey={exposure.patternKey} aligned={!!exposure.bounds} />}
        <label className="checkbox layer-control__toggle"><input type="checkbox" checked={showPasses} onChange={event => setShowPasses(event.target.checked)} /> Show exposure passes</label>
        {showPasses && <>
          {passError && <p role="alert">{passError}</p>}
          {passes && <>
            <label className="layer-control__pass-field">Pass <input className="layer-control__pass-slider" type="range" aria-label="Exposure pass" min={1} max={passes.plan.passes} step={1} value={shownPass}
              onChange={event => setPass(Number(event.target.value))} /> <output>{shownPass} / {passes.plan.passes}</output></label>
            <small>Dose after this pass {(passes.plan.dosePerPass * shownPass).toPrecision(3)} of {passes.plan.deliveredDose.toPrecision(3)} nC/µm² · {passes.plan.count.toLocaleString()} spots per pass · spot {(passes.plan.spotDiameterUM * 1000).toPrecision(3)} nm, spacing {(passes.plan.spacingUM * 1000).toPrecision(3)} nm · dwell {passes.dwellUS.toPrecision(3)} µs · beam on {passes.plan.beamOnS.toPrecision(3)} s</small>
            {passes.totalLines > passes.lines.length && <small>Showing {passes.lines.length} of {passes.totalLines.toLocaleString()} scan lines.</small>}
            <small>Display only. Nothing is sent to the beam.</small>
          </>}
        </>}
      </div>}
    </>}
    {status && <small role="status">{status}</small>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
