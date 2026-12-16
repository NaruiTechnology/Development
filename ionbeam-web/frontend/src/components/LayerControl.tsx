import {useEffect, useRef, useState} from "react";
import {applyGrayLut, grayHistogram, grayLevelLut, resolveLevels} from "../lib/displayLevels";
import {sharpenGrayImage} from "../lib/sharpenGray";
import {useTranslation} from "../i18n";
import type {GrayEndpointProgress} from "../lib/profileEndpoint";
import {HelpPopover} from "./HelpPopover";
import {Icon} from "./Icon";
import {NumberStepperInput} from "./NumberStepperField";
function profileScaleBar(extentUM: number | null, pixelWidth: number) {
  if (!extentUM || !Number.isFinite(extentUM) || extentUM <= 0 || !pixelWidth) return null;
  const target = extentUM * 0.2;
  const magnitude = 10 ** Math.floor(Math.log10(target));
  const ratio = target / magnitude;
  const lengthUM = magnitude * (ratio >= 5 ? 5 : ratio >= 2 ? 2 : 1);
  return {pixelWidth: pixelWidth * lengthUM / extentUM, label: `${Number(lengthUM.toPrecision(3))} µm`};
}

export function LayerControl({image, captureStatus, captureKey,
  zoom, onZoomChange, scaleExtentUM,
  busy, playing, tolerance, extraPasses, doseGuard, guardValid, edited, saved,
  playIndex, sampleCount, playbackResult, syntheticDose, samePattern,
  onToleranceChange, onExtraPassesChange, onDoseGuardChange, onTogglePlayback, onReset}: {
  image: string | null;
  captureStatus: string;
  captureKey: string;
  zoom: number;
  onZoomChange: (zoom: number) => void;
  scaleExtentUM: number | null;
  busy: boolean;
  playing: boolean;
  tolerance: number;
  extraPasses: number;
  doseGuard: string;
  guardValid: boolean;
  edited: boolean;
  saved: boolean;
  playIndex: number;
  sampleCount: number;
  playbackResult: GrayEndpointProgress | null;
  syntheticDose: boolean;
  samePattern: boolean;
  onToleranceChange: (value: number) => void;
  onExtraPassesChange: (value: number) => void;
  onDoseGuardChange: (value: string) => void;
  onTogglePlayback: () => void;
  onReset: () => void;
}) {
  const {t} = useTranslation();
  const disabled = playing || busy;
  return <div className="layer-control">
    <ProfileImage key={captureKey} image={image} status={captureStatus}
      zoom={zoom} onZoomChange={onZoomChange} scaleExtentUM={scaleExtentUM} />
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

function ProfileImage({image, status, zoom, onZoomChange, scaleExtentUM}: {
  image: string | null; status: string;
  scaleExtentUM: number | null;
  zoom: number; onZoomChange: (zoom: number) => void;
}) {
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [size, setSize] = useState({width: 0, height: 0});
  const [zoomValue, setZoomValue] = useState(zoom);
  const [imageWidthUM, setImageWidthUM] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setSize({width: 0, height: 0});
    setError("");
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
        const display = context.getImageData(0, 0, width, height);
        applyGrayLut(display.data, grayLevelLut(resolveLevels(grayHistogram(display.data), {mode: "auto"}, 255 * 256)));
        sharpenGrayImage(display.data, width, height, 50);
        context.putImageData(display, 0, 0);
        setSize({width, height});
      }
      catch {setError("The profile image could not be read.");}
    };
    bitmap.onerror = () => {if (active) setError("The profile image could not be loaded.");};
    bitmap.src = image;
    return () => {active = false;};
  }, [image]);
  useEffect(() => setZoomValue(zoom), [zoom]);
  const scaleBar = size.width > 0 ? profileScaleBar(scaleExtentUM ?? Number(imageWidthUM), size.width) : null;
  return <div className="layer-control__image">
    {image && <>
      <label className="layer-control__zoom">Zoom <input aria-label="Profile image zoom" type="range" min={1} max={8} step={0.25}
        value={zoomValue} onChange={event => { const nextZoom = Number(event.target.value); setZoomValue(nextZoom); onZoomChange(nextZoom); }} /> <output>{zoomValue}×</output></label>
      <div className="layer-control__viewport"><div className="layer-control__canvas-wrap"
        style={{width: size.width ? `${size.width * zoomValue}px` : "100%"}}>
        <canvas ref={canvas} aria-label="Profile image" style={{width: size.width ? `${size.width * zoomValue}px` : "100%"}} />
        {scaleBar && <svg className="layer-control__overlay" viewBox={`0 0 ${size.width} ${size.height}`}>
          <g aria-label={`Scale bar: ${scaleBar.label}`}>
            <path d={`M ${size.width - 14 - scaleBar.pixelWidth} ${size.height - 14} h ${scaleBar.pixelWidth} M ${size.width - 14 - scaleBar.pixelWidth} ${size.height - 20} v 6 M ${size.width - 14} ${size.height - 20} v 6`}
              fill="none" stroke="#101820" strokeWidth={2} vectorEffect="non-scaling-stroke" />
            <path d={`M ${size.width - 14 - scaleBar.pixelWidth} ${size.height - 14} h ${scaleBar.pixelWidth} M ${size.width - 14 - scaleBar.pixelWidth} ${size.height - 20} v 6 M ${size.width - 14} ${size.height - 20} v 6`}
              fill="none" stroke="#fff" strokeWidth={0.75} vectorEffect="non-scaling-stroke" />
            <text x={size.width - 14 - scaleBar.pixelWidth / 2} y={size.height - 25} textAnchor="middle" fill="#fff" stroke="#101820"
              strokeWidth={1.5} paintOrder="stroke" fontSize={6.5} fontWeight={600}>{scaleBar.label}</text>
          </g>
        </svg>}
      </div></div>
      {!scaleExtentUM && <label className="layer-control__scale-field">Image width (µm) <input className="input" type="number" min={0} step="any"
        aria-label="Profile image width in micrometres" value={imageWidthUM} onChange={event => setImageWidthUM(event.target.value)} /></label>}
    </>}
    {status && <small role="status">{status}</small>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
