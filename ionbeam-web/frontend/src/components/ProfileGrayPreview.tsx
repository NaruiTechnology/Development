import {memo, useEffect, useRef} from "react";
import {useTranslation} from "../i18n";
import type {ProfileFilterPreview} from "../lib/profileGrayFilter";

const protect = "#ffb45c";

/** The selection is at profile raster resolution. It is not a dose map. */
export const ProfileGrayPreview = memo(function ProfileGrayPreview({preview}: {preview: ProfileFilterPreview}) {
  const {t} = useTranslation();
  const mill = preview.replay ? "#990033" : "#36cbb4";
  const canvas = useRef<HTMLCanvasElement>(null);
  const {action, mask, pass, histogram, resolution, live, protectedFraction} = preview;
  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    const bytes = atob(mask);
    ctx.clearRect(0, 0, resolution, resolution);
    for (let i = 0; i < bytes.length; i++) {
      const value = bytes.charCodeAt(i);
      if (!value) continue;
      ctx.fillStyle = value === 1 ? mill : protect;
      ctx.fillRect(i % resolution, Math.floor(i / resolution), 1, 1);
    }
  }, [mask, resolution, mill]);
  const max = Math.max(1, ...histogram);
  const percent = (fraction: number) => (100 * fraction).toLocaleString(undefined, {maximumFractionDigits: 1}) + "%";
  const label = action.mode === "open" ? t("processing.profileCreation.grayOpen") :
    t(action.mode === "skip" ? "roi.grayScale.confirm.mode.skip" : "roi.grayScale.confirm.mode.spot") + " " + action.threshold + "–255";
  return <section className="profile-filter-preview" aria-label={t("processing.profileCreation.grayFilter")}>
    <strong role="status">{preview.replay ? t("processing.profileCreation.simMask", {pass}) : t("processing.customPatterns.profilePass", {pass})} · {preview.previewOnly ? t("processing.profileCreation.previewOnly") : action.mode === "skip" ? "Ox → M" : action.mode === "sputt" ? "M → Ox" : ""} {label}</strong>
    <div className="profile-filter-preview__plot">
      <canvas width={resolution} height={resolution} ref={canvas} role="img" aria-label={t("processing.profileCreation.grayMap")} />
      <div>
        <svg viewBox="0 0 256 60" preserveAspectRatio="none" role="img" aria-label={t("processing.customPatterns.profileGrayLevel")}>
          {histogram.map((n, gray) => {
            if (!n) return null;
            const height = 57 * Math.sqrt(n / max);
            const blank = action.mode !== "open" && (gray >= action.threshold) === (action.mode === "skip");
            return <rect key={gray} x={gray} y={60 - height} width={1.3} height={height} fill={blank ? protect : mill}/>;
          })}
          {action.mode !== "open" && <path d={`M${action.threshold},0 v60`} stroke="currentColor" strokeWidth="2" strokeDasharray="4 2"/>}
        </svg>
        <div className="profile-filter-preview__axis"><span>0</span><span>128</span><span>255</span></div>
      </div>
    </div>
    <div className="profile-filter-preview__key">
      <span><b style={{color: mill}}>■</b> {t("processing.profileCreation.grayMill")} {percent(1 - protectedFraction)}</span>
      <span><b style={{color: protect}}>■</b> {t("processing.profileCreation.grayProtect")} {percent(protectedFraction)}</span>
    </div>
    <span>{live ? `LiveView · μ ${live.mean.toFixed(1)} · σ ${live.sigma.toFixed(1)} · μ + 3σ ${Math.ceil(live.mean + 3 * live.sigma)}`
      : t("processing.profileCreation.grayRaster")}</span>
  </section>;
});
