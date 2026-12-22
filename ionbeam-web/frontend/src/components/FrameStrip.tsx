import {useEffect, useLayoutEffect, useRef, useState, type ReactNode} from "react";
import {useTranslation} from "../i18n";
import {scanAuthHeaders} from "../lib/authIdentity";
import {apiUrl} from "../lib/backendUrl";
import type {ProfileSample} from "../lib/profileGray";
import {profileTransitionSampleKey} from "../lib/profileSeries";

type Capture = {
  snapshot?: ProfileSample["snapshot"];
  embeddedImage?: string;
  replayImage?: string;
  frame?: {id: string; runId: string};
};

export async function loadFrameImage({snapshot, embeddedImage, replayImage, frame: storedFrame}: Capture,
  query: string, signal: AbortSignal) {
  let image = snapshot?.image ?? embeddedImage;
  let bounds = snapshot?.bounds, note = "";
  if (storedFrame) {
    const response = await fetch(apiUrl(`/api/processing/profile-history/frames/${storedFrame.id}?${query}&runId=${storedFrame.runId}`),
      {headers: scanAuthHeaders(), cache: "no-store", signal});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const stored = await response.json();
    image = stored.image;
    bounds = stored.bounds;
    if (stored.source === "raster") note = " (16-bit raster; no LiveView image was recorded)";
  }
  if (!image && replayImage) {
    const response = await fetch(apiUrl(`/api/processing/profile-images/${encodeURIComponent(replayImage)}`),
      {headers: scanAuthHeaders(), cache: "no-store", signal});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    image = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Could not read image."));
      reader.onerror = () => reject(reader.error ?? new Error("Could not read image."));
      reader.readAsDataURL(blob);
    });
  }
  if (!image?.startsWith("data:image/png;base64,")) throw new Error("The profile image is not a PNG.");
  return {image, bounds, note};
}

function Thumbnail({capture, query}: {capture?: Capture; query: string}) {
  const [image, setImage] = useState<string>();
  useEffect(() => {
    setImage(undefined);
    if (!capture) return;
    const controller = new AbortController();
    void loadFrameImage(capture, query, controller.signal).then(result => {
      if (!controller.signal.aborted) setImage(result.image);
    }).catch(() => { /* Leave missing frames in sequence. */ });
    return () => controller.abort();
  }, [capture, query]);
  return image ? <img src={image} alt="" draggable={false} /> : <span>—</span>;
}

// The first and last frames need half a viewport of space to center.
const pitch = 144;
export interface FrameStripProps {
  samples: readonly ProfileSample[]; first: number; selected: number; captures: ReadonlyMap<string, Capture>;
  query: string; onSelect: (frame: number) => void;
}
export function FrameStrip({samples, first, selected, captures, query, children, onSelect, onScrollActivity}:
  FrameStripProps & {children: ReactNode; onScrollActivity: () => void}) {
  const {t} = useTranslation();
  const strip = useRef<HTMLDivElement>(null);
  const [center, setCenter] = useState(selected);
  const count = samples.length - first;
  useLayoutEffect(() => {
    if (strip.current) strip.current.scrollLeft = (selected - 1) * pitch;
    setCenter(selected);
  }, [selected]);
  useEffect(() => {
    const node = strip.current;
    if (!node) return;
    const wheel = (event: WheelEvent) => {
      const viewport = (event.target as Element).closest(".layer-control__viewport");
      if (viewport && viewport.scrollHeight > viewport.clientHeight) return;
      if (event.ctrlKey || event.deltaX || !event.deltaY) return;
      const before = node.scrollLeft;
      node.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
      if (before !== node.scrollLeft) event.preventDefault();
    };
    node.addEventListener("wheel", wheel, {passive: false});
    return () => node.removeEventListener("wheel", wheel);
  }, []);
  const begin = Math.max(1, center - 6);
  const end = Math.min(count, center + 6);
  return <div className="frame-strip" ref={strip} role="group"
    aria-label={t("processing.customPatterns.profileViewSavedImage")}
    onWheelCapture={event => {
      if (!event.ctrlKey && (event.deltaX || event.deltaY)) onScrollActivity();
    }}
    onScrollCapture={onScrollActivity}
    onScroll={event => {
      setCenter(Math.round(event.currentTarget.scrollLeft / pitch) + 1);
    }}>
    <div style={{width: `calc(100% + ${(count - 1) * pitch}px)`, height: 160}}>
      {[...new Set([...Array.from({length: end - begin + 1}, (_, offset) => begin + offset), selected])].map(frame => {
        const sample = samples[first + frame - 1];
        const capture = captures.get(`Saved profile:${profileTransitionSampleKey(sample)}`);
        const active = frame === selected;
        return <button key={frame} type="button" aria-pressed={active}
          style={{left: `calc(50% + ${(frame - 1) * pitch}px)`}}
          onClick={() => {
            onSelect(frame);
            if (strip.current) strip.current.scrollLeft = (frame - 1) * pitch;
          }}>
          {active ? children
            : <Thumbnail capture={capture} query={query} />}
          {t("processing.customPatterns.profileFrame", {frame})}
        </button>;
      })}
    </div>
  </div>;
}
