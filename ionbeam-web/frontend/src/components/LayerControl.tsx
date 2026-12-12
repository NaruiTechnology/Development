import {useEffect, useRef, useState, type PointerEvent} from "react";
import {useTranslation} from "../i18n";
import {detectNotchEdges, recessPreview, type ImagePoint, type NotchEdge, type NotchRect} from "../lib/notchEdges";
import type {GrayEndpointProgress} from "../lib/profileEndpoint";
import {HelpPopover} from "./HelpPopover";
import {Icon} from "./Icon";
import {NumberStepperInput} from "./NumberStepperField";

export function LayerControl({image, captureStatus, captureKey,
  busy, playing, tolerance, extraPasses, doseGuard, guardValid, edited, saved, canSave,
  playIndex, sampleCount, playbackResult, syntheticDose, samePattern,
  onToleranceChange, onExtraPassesChange, onDoseGuardChange, onSave, onTogglePlayback, onReset}: {
  image: string | null;
  captureStatus: string;
  captureKey: string;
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
    <ProfileDrawing key={captureKey} image={image} status={captureStatus} />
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
        <button type="button" className="btn" disabled={!canSave || disabled} onClick={onSave}><Icon name="save" />{t("processing.customPatterns.profileControllerSave")}</button>
        <button type="button" className="btn" disabled={!guardValid || busy} onClick={onTogglePlayback}>
          <Icon name={playing ? "pause" : "play"} />
          {playing ? t("processing.customPatterns.profilePausePlayback") : playIndex ? t("processing.customPatterns.profileReplayButton") : t("processing.customPatterns.profilePlay")}
        </button>
        <button type="button" className="btn" onClick={onReset}>
          <Icon name="refresh" />{t("processing.customPatterns.profileReset")}
        </button>
      </div>
    </fieldset>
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

function ProfileDrawing({image, status}: {
  image: string | null; status: string;
}) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const pixels = useRef<ImageData | null>(null);
  const start = useRef<ImagePoint | null>(null);
  const [size, setSize] = useState({width: 0, height: 0});
  const [notch, setNotch] = useState<NotchRect | null>(null);
  const [edges, setEdges] = useState<NotchEdge[]>([]);
  const [edge, setEdge] = useState<NotchEdge | null>(null);
  const [end, setEnd] = useState<ImagePoint | null>(null);
  const [mode, setMode] = useState<"notch" | "edge" | "recess">("notch");
  const [zoom, setZoom] = useState(1);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    pixels.current = null; start.current = null; setSize({width: 0, height: 0}); setNotch(null); setEdges([]); setEdge(null); setEnd(null); setMode("notch"); setZoom(1); setError("");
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
      try { pixels.current = context.getImageData(0, 0, width, height); setSize({width, height}); }
      catch {setError("The profile image could not be read.");}
    };
    bitmap.onerror = () => {if (active) setError("The profile image could not be loaded.");};
    bitmap.src = image;
    return () => {active = false;};
  }, [image]);
  const point = (event: PointerEvent<SVGSVGElement>): ImagePoint => {
    const rect = event.currentTarget.getBoundingClientRect();
    return {x: Math.max(0, Math.min(size.width, (event.clientX - rect.left) * size.width / rect.width)),
      y: Math.max(0, Math.min(size.height, (event.clientY - rect.top) * size.height / rect.height))};
  };
  const box = (a: ImagePoint, b: ImagePoint): NotchRect => ({x: Math.min(a.x, b.x), y: Math.min(a.y, b.y),
    width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y)});
  const down = (event: PointerEvent<SVGSVGElement>) => {
    if (event.button !== 0) return;
    const p = point(event);
    if (mode === "edge") {
      const tolerance = 18 * size.width / event.currentTarget.getBoundingClientRect().width;
      const nearest = edges.reduce<NotchEdge | null>((best, candidate) =>
        Math.hypot(candidate.x - p.x, candidate.y - p.y) < Math.hypot((best?.x ?? Infinity) - p.x, (best?.y ?? Infinity) - p.y) ? candidate : best, null);
      if (!nearest || Math.hypot(nearest.x - p.x, nearest.y - p.y) > tolerance) {setError("Click one of the highlighted edge candidates."); return;}
      setEdge(nearest); setEnd(null); setMode("recess"); setError(""); return;
    }
    start.current = mode === "notch" ? p : edge;
    if (start.current) event.currentTarget.setPointerCapture(event.pointerId);
  };
  const move = (event: PointerEvent<SVGSVGElement>) => {
    if (!start.current) return;
    const p = point(event);
    if (mode === "notch") setNotch(box(start.current, p));
    if (mode === "recess") setEnd(p);
  };
  const up = (event: PointerEvent<SVGSVGElement>) => {
    if (!start.current) return;
    const p = point(event);
    if (mode === "notch") {
      const next = box(start.current, p);
      setNotch(next); setEdge(null); setEnd(null);
      const found = pixels.current && next.width >= 4 && next.height >= 4
        ? detectNotchEdges(pixels.current.data, size.width, size.height, next) : [];
      setEdges(found); setMode(found.length ? "edge" : "notch");
      setError(found.length ? "" : "No edge candidates found. Draw a larger or higher-contrast notch area.");
    } else if (mode === "recess") setEnd(p);
    start.current = null;
  };
  const preview = edge && end ? recessPreview(edge, end) : null;
  return <div className="layer-control__drawing">
    {image && <>
      <label className="layer-control__zoom">Zoom <input aria-label="Profile image zoom" type="range" min={1} max={8} step={0.25}
        value={zoom} onChange={event => setZoom(Number(event.target.value))} /> <output>{zoom}×</output></label>
      <div className="layer-control__viewport"><div className="layer-control__canvas-wrap"
        style={{width: `min(${zoom * 100}%, ${size.width * zoom}px)`}}>
        <canvas ref={canvas} aria-label="Profile image" />
        {size.width > 0 && <svg className="layer-control__overlay" viewBox={`0 0 ${size.width} ${size.height}`}
          aria-label="Notch and recess drawing" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => {start.current = null;}}>
          {notch && <rect x={notch.x} y={notch.y} width={notch.width} height={notch.height} fill="none" stroke="#ffd43b" strokeWidth={Math.max(1, size.width / 500)} />}
          {mode === "edge" && edges.map((candidate, index) => <circle key={index} cx={candidate.x} cy={candidate.y} r={Math.max(2, size.width / 240)} fill="#ffd43b" />)}
          {edge && <circle cx={edge.x} cy={edge.y} r={Math.max(3, size.width / 180)} fill="#ff3030" />}
          {preview && <path d={preview.path} fill="rgba(255,0,0,.25)" stroke="#ff3030" strokeWidth={Math.max(1, size.width / 400)} />}
        </svg>}
      </div></div>
      <div className="layer-control__drawing-actions">
        <button type="button" className="btn" disabled={!size.width} onClick={() => {setMode("notch"); setNotch(null); setEdges([]); setEdge(null); setEnd(null); setError("");}}>Redraw notch</button>
        <button type="button" className="btn" disabled={!edges.length} onClick={() => {setMode("edge"); setEdge(null); setEnd(null); setError("");}}>Choose another edge</button>
      </div>
    </>}
    {status && <small role="status">{status}</small>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
