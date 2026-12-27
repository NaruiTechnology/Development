import {FrameStrip, type FrameStripProps} from "./FrameStrip";
import {useEffect, useRef, useState, type ReactNode} from "react";
import {applyGrayLut, grayHistogram, grayLevelLut, resolveLevels} from "../lib/displayLevels";
import {sharpenGrayImage} from "../lib/sharpenGray";
import {useTranslation} from "../i18n";
import {RecessHelp} from "./RecessHelp";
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

export function LayerControl({filmstrip, onFrameActivity, image, captureStatus,
  zoom, onZoomChange, scaleExtentUM,
  busy, percent, passes, onPercentChange, enabled, dose, adjustment, effective, hardware, onEnabledChange, onReset, hasValueChanges, showRecessControls, saveAction, imageExpanded, imageCardId, onToggleImage}: {
  image: string | null;
  captureStatus: string;
  onFrameActivity: (active: boolean) => void;
  zoom: number;
  onZoomChange: (zoom: number) => void;
  scaleExtentUM: number | null;
  busy: boolean;
  percent: number;
  passes: number | null;
  onPercentChange: (value: number) => void;
  enabled: boolean;
  dose: number | null;
  adjustment: string;
  effective: number | null;
  hardware: boolean;
  onEnabledChange: (value: boolean) => void;
  onReset: () => void;
  hasValueChanges: boolean;
  showRecessControls: boolean;
  saveAction?: ReactNode;
  filmstrip: FrameStripProps;
  imageExpanded?: boolean;
  imageCardId?: string;
  onToggleImage?: () => void;
}) {
  const {t} = useTranslation();
  const disabled = busy || !enabled;
  const hint = [t("processing.customPatterns.recessHint"), adjustment].filter(Boolean).join(" ");
  return <div className="layer-control">
    <section className="layer-control__saved-card" aria-label={t("processing.customPatterns.profileViewSavedImage")}>
      <button type="button" className="layer-control__saved-title" aria-expanded={!!imageExpanded} aria-controls={imageCardId} onClick={onToggleImage}>{t("processing.customPatterns.profileViewSavedImage")}<Icon name="chevronDown" /></button>
      <div id={imageCardId} hidden={!imageExpanded}>
        {imageExpanded && <ProfileImage onFrameActivity={onFrameActivity} filmstrip={filmstrip} image={image} status={captureStatus}
          zoom={zoom} onZoomChange={onZoomChange} scaleExtentUM={scaleExtentUM} />}
      </div>
    </section>
    {showRecessControls && <section className="profile-gray__controller-fields layer-control__recess-controls" aria-label={t("processing.customPatterns.recessEnable")}>
      <div className="recess-switch">
        <label className="checkbox vacuum-switch app-switch recess-toggle">
          <input type="checkbox" role="switch" disabled={busy} checked={enabled}
            onChange={event => onEnabledChange(event.target.checked)} />
          <span className="vacuum-switch__track"><span className="vacuum-switch__thumb" /></span>
          {t("processing.customPatterns.recessEnable")}
        </label>
        <RecessHelp />
      </div>
      <label title={hint}><span>{t("processing.customPatterns.profileRecessPercent")}</span> <NumberStepperInput className="profile-gray__controller-spinner" ariaLabel={t("processing.customPatterns.profileRecessPercent")}
        value={percent} disabled={disabled} resetOnBlur min={0} max={100}
        onValueChange={value => {
          const parsed = Number(value);
          if (!value.trim() || !Number.isFinite(parsed)) return;
          onPercentChange(Math.max(0, Math.min(100, parsed)));
        }} /></label>
      <label title={hint}><span>{t("processing.customPatterns.profileRecessPasses")}</span>
        <output aria-disabled={disabled} aria-label="#Ex_Passes">{enabled ? passes ?? "—" : "—"}</output></label>
      <label title={hint}><span>Dose (nC/µm²)</span>
        <output aria-disabled={disabled} aria-label="Dose (nC/µm²)">{enabled && dose != null ? dose.toFixed(2) : "—"}</output></label>
      {enabled && <div className="recess-summary" role="status">
        <span>{t("processing.customPatterns.recessEffective")} <strong>{effective == null ? "—" : effective.toFixed(1) + "%"}</strong></span>
        {adjustment && <span>{adjustment}</span>}
        {hardware && <strong>{t("processing.customPatterns.recessLocked")}</strong>}
      </div>}
      {hasValueChanges && <button type="button" className="btn profile-gray__controller-reset-btn" disabled={busy} onClick={onReset}>
        <Icon name="refresh" />{t("processing.customPatterns.profileReset")}
      </button>}
      {saveAction}
    </section>}
  </div>;
}

function ProfileImage({image, onFrameActivity, status, zoom, onZoomChange, scaleExtentUM, filmstrip}: {
  filmstrip: FrameStripProps;
  image: string | null; status: string; onFrameActivity: (active: boolean) => void;
  scaleExtentUM: number | null;
  zoom: number; onZoomChange: (zoom: number) => void;
}) {
  const {t} = useTranslation();
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [size, setSize] = useState({width: 0, height: 0});
  const zoomValue = zoom;
  const [scrolling, setScrolling] = useState(false);
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(scrollTimer.current), []);
  function onScrollActivity() {
    setScrolling(true);
    clearTimeout(scrollTimer.current);
    scrollTimer.current = setTimeout(() => setScrolling(false), 600);
  }
  const viewport = useRef<HTMLDivElement>(null);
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
      try {
        context.drawImage(bitmap, 0, 0, width, height);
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
  }, [image, filmstrip.selected]);
  useEffect(() => setImageWidthUM(""), [filmstrip.selected]);
  useEffect(() => {
    const node = viewport.current;
    if (!node) return;
    node.scrollLeft = (node.scrollWidth - node.clientWidth) / 2;
    node.scrollTop = (node.scrollHeight - node.clientHeight) / 2;
  }, [size, zoomValue]);
  const aspect = size.width ? size.width / size.height : 1;
  const width = `min(${100 * zoomValue}cqw, ${124 * aspect * zoomValue}px)`;
  const scaleBar = size.width > 0 ? profileScaleBar(scaleExtentUM ?? Number(imageWidthUM), size.width) : null;
  const active = scrolling || (!!image && !size.width && !error);
  useEffect(() => {
    onFrameActivity(active);
    return () => onFrameActivity(false);
  }, [active, onFrameActivity]);
  return <div className="layer-control__image">
    <label className="layer-control__zoom">
      {t("processing.profileImageZoom")} <input aria-label={t("processing.profileImageZoom")} type="range" min={1} max={8} step={0.25}
        disabled={!image} value={zoomValue} onChange={event => onZoomChange(Number(event.target.value))} /> <output>{zoomValue}×</output>
    </label>
    <FrameStrip {...filmstrip} onScrollActivity={onScrollActivity}>
      {image ? <div ref={viewport} className="layer-control__viewport"><div className="layer-control__canvas-wrap"
        style={{width}}>
        <canvas ref={canvas} aria-label="Profile image" style={{width: "100%"}} />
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
      </div></div> : <span>—</span>}
    </FrameStrip>
    {image && !scaleExtentUM && <label className="layer-control__scale-field">Image width (µm) <input className="input" type="number" min={0} step="any"
        aria-label="Profile image width in micrometres" value={imageWidthUM} onChange={event => setImageWidthUM(event.target.value)} /></label>}
    {status && <small role="status">{status}</small>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
