import {memo, useEffect, useLayoutEffect, useRef} from "react";
import {useTranslation} from "../i18n";
import type {ProfileFilterPreview} from "../lib/grayLevelFilter";

const protect = "#ffb45c";
const millColor = (preview: ProfileFilterPreview) => preview.replay || preview.liveView ? "#990033" : "#36cbb4";

export const FilterMask = memo(function FilterMask({preview, label}: {preview: ProfileFilterPreview; label?: string}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const mill = millColor(preview);
  const {mask, resolution} = preview;
  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    const image = ctx.createImageData(resolution, resolution);
    const bytes = atob(mask);
    const colors = [0, parseInt(mill.slice(1), 16), parseInt(protect.slice(1), 16)];
    for (let i = 0; i < bytes.length; i++) {
      const value = bytes.charCodeAt(i);
      if (!value) continue;
      const color = colors[value];
      image.data[i * 4] = color >> 16;
      image.data[i * 4 + 1] = (color >> 8) & 255;
      image.data[i * 4 + 2] = color & 255;
      image.data[i * 4 + 3] = 255;
    }
    ctx.putImageData(image, 0, 0);
    // Keep subpixel guard edges visible at preview size without changing mask data.
    if (!label || !preview.guarded || !canvas.current) return;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width;
      if (!width) return;
      ctx.putImageData(image, 0, 0);
      const size = Math.ceil(resolution / width);
      if (size <= 1) return;
      ctx.fillStyle = protect;
      for (let i = 0; i < bytes.length; i++) {
        if (bytes.charCodeAt(i) !== 2) continue;
        const x = i % resolution, y = Math.floor(i / resolution);
        ctx.fillRect(Math.min(x, resolution - size), Math.min(y, resolution - size), size, size);
      }
    });
    observer.observe(canvas.current);
    return () => observer.disconnect();
  }, [mask, resolution, mill, label, preview.guarded]);
  return <canvas ref={canvas} width={resolution} height={resolution} role={label ? "img" : undefined} aria-label={label} />;
});

/** The selection is at profile raster resolution. It is not a dose map. */
export const ProfileGrayPreview = memo(function ProfileGrayPreview({preview, zoom = 1}: {preview: ProfileFilterPreview; zoom?: number}) {
  const viewport = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node) return;
    node.scrollLeft = (node.scrollWidth - node.clientWidth) / 2;
    node.scrollTop = (node.scrollHeight - node.clientHeight) / 2;
  }, [zoom]);
  const {t} = useTranslation();
  const mill = millColor(preview);
  const {action, pass, histogram, live, protectedFraction} = preview;
  const max = Math.max(1, ...histogram);
  const percent = (fraction: number) => (100 * fraction).toLocaleString(undefined, {maximumFractionDigits: 1}) + "%";
  const label = action.mode === "open" ? preview.guarded ? t("processing.profileCreation.guardOnly") : t("processing.profileCreation.grayOpen") :
    t(action.mode === "skip" ? "roi.grayScale.confirm.mode.skip" : "roi.grayScale.confirm.mode.spot") + " " + action.threshold + "–255";
  return <section className="profile-filter-preview" aria-label={t("processing.profileCreation.grayFilter")}>
    <strong role="status">{preview.replay ? t("processing.profileCreation.simMask", {pass}) : t("processing.customPatterns.profilePass", {pass})} · {preview.previewOnly ? t("processing.profileCreation.previewOnly") : action.mode === "skip" ? "Ox → M" : action.mode === "sputt" ? "M → Ox" : ""} {label}</strong>
    {preview.guarded && action.mode === "open" && <span>{t("processing.profileCreation.guardOnlyNote")}</span>}
    <div className="profile-filter-preview__plot" style={{gridTemplateColumns: `${32 * Math.min(zoom, 2)}% minmax(0, 1fr)`}}>
      <div ref={viewport} className="profile-filter-preview__viewport" tabIndex={zoom > 2 ? 0 : undefined}>
        <div style={{width: `${100 * Math.max(1, zoom / 2)}%`}}>
          <FilterMask preview={preview} label={t("processing.profileCreation.grayMap")} />
        </div>
      </div>
      <div>
        {histogram.some(Boolean) ? <>
          <span>{t("processing.profileCreation.histogram", {low: histogram.findIndex(Boolean), high: histogram.length - 1 - [...histogram].reverse().findIndex(Boolean)})}</span>
          <svg viewBox="0 0 256 60" preserveAspectRatio="none" role="img" aria-label={t("processing.customPatterns.profileGrayLevel")}>
            {histogram.map((n, gray) => {
              if (!n) return null;
              const height = Math.max(3, 57 * Math.sqrt(n / max));
              const blank = action.mode !== "open" && (gray >= action.threshold) === (action.mode === "skip");
              return <rect key={gray} x={Math.min(253, Math.max(0, gray - 1))} y={60 - height} width={3} height={height} fill={blank ? protect : "#ff5268"}/>;
            })}
            {action.mode !== "open" && <path d={`M${action.threshold},0 v60`} stroke="currentColor" strokeWidth="1" strokeDasharray="4 2"/>}
          </svg>
        </> : t("processing.profileCreation.noHistogram")}
        <div className="profile-filter-preview__axis"><span>0</span><span>128</span><span>255</span></div>
      </div>
    </div>
    <div className="profile-filter-preview__key">
      <span><b style={{color: mill}}>■</b> {t("processing.profileCreation.grayMill")} {percent(1 - protectedFraction)}</span>
      <span><b style={{color: protect}}>■</b> {t("processing.profileCreation.grayProtect")} {percent(protectedFraction)}</span>
    </div>
    {live && <span>LiveView · μ {live.mean.toFixed(1)} · σ {live.sigma.toFixed(1)} · μ + 3σ {Math.ceil(live.mean + 3 * live.sigma)}</span>}
  </section>;
});
