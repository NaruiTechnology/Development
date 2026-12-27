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

const loadedFrames = new Map<string, Promise<{image: string; bounds?: ProfileSample["snapshot"] extends infer _T ? NonNullable<ProfileSample["snapshot"]>["bounds"] : never; note: string}>>();
const FRAME_CACHE_LIMIT = 32;

export function loadFrameImage(capture: Capture, query: string, signal?: AbortSignal) {
  const id = capture.frame ? `frame:${capture.frame.id}:${capture.frame.runId}`
    : capture.replayImage ? `replay:${capture.replayImage}`
      : capture.embeddedImage ? `embedded:${capture.embeddedImage.slice(0, 96)}` : "";
  const cached = id && loadedFrames.get(id);
  if (cached) return cached;
  // Preloads outlive thumbnail components. A virtualized tile unmount must not abort a shared fetch.
  const loading = readFrameImage(capture, query);
  if (id) {
    loadedFrames.set(id, loading);
    while (loadedFrames.size > FRAME_CACHE_LIMIT) loadedFrames.delete(loadedFrames.keys().next().value!);
    void loading.catch(() => { if (loadedFrames.get(id) === loading) loadedFrames.delete(id); });
  }
  return loading;
}

async function readFrameImage({snapshot, embeddedImage, replayImage, frame: storedFrame}: Capture,
  query: string) {
  const signal = AbortSignal.timeout(15_000);
  let image = snapshot?.image ?? embeddedImage;
  let bounds = snapshot?.bounds, note = "";
  if (storedFrame) {
    const response = await fetch(apiUrl(`/api/processing/profile-history/frames/${storedFrame.id}?${query}&runId=${storedFrame.runId}`),
      {headers: scanAuthHeaders(), cache: "force-cache", signal});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const stored = await response.json();
    image = stored.image;
    bounds = stored.bounds;
    if (stored.source === "raster") note = " (16-bit raster; no LiveView image was recorded)";
  }
  if (!image && replayImage) {
    const response = await fetch(apiUrl(`/api/processing/profile-images/${encodeURIComponent(replayImage)}`),
      {headers: scanAuthHeaders(), cache: "force-cache", signal});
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
  const decoded = new Image();
  decoded.src = image;
  if (typeof decoded.decode === "function") await decoded.decode();
  return {image, bounds, note};
}

function Thumbnail({capture, query}: {capture?: Capture; query: string}) {
  const [image, setImage] = useState<string>();
  useEffect(() => {
    let active = true;
    setImage(undefined);
    if (!capture) return;
    void loadFrameImage(capture, query).then(result => {
      if (active) setImage(result.image);
    }).catch(() => { /* Failed or unavailable frames stay visually empty. */ });
    return () => { active = false; };
  }, [capture, query]);
  return image ? <img src={image} alt="" draggable={false} /> : <span className="frame-strip__pending" aria-hidden="true" />;
}

const visibleFrames = 3;
function frameOffset(frame: number, count: number, pitch: number) {
  return Math.max(0, Math.min(frame - 2, count - visibleFrames)) * pitch;
}
const PRELOAD_RADIUS = 5;
export interface FrameStripProps {
  samples: readonly ProfileSample[]; first: number; selected: number; captures: ReadonlyMap<string, Capture>;
  query: string; onSelect: (frame: number) => void; labelForFrame?: (frame: number) => string;
}
export function FrameStrip({samples, first, selected, captures, query, children, onSelect, labelForFrame, onScrollActivity}:
  FrameStripProps & {children: ReactNode; onScrollActivity: () => void}) {
  const {t} = useTranslation();
  const strip = useRef<HTMLDivElement>(null);
  const [pitch, setPitch] = useState(120);
  useLayoutEffect(() => {
    const node = strip.current;
    if (!node) return;
    const resize = () => {
      if (node.clientWidth) setPitch(node.clientWidth / visibleFrames);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const [center, setCenter] = useState(selected);
  const count = samples.length - first;
  useLayoutEffect(() => {
    if (strip.current) strip.current.scrollLeft = frameOffset(selected, count, pitch);
    setCenter(selected);
  }, [selected, count, pitch]);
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
  // Keep five frames on each side warm, even when the visible strip is still
  // rendering its first thumbnails. Near an end, fill the window from the other side.
  const begin = Math.max(1, Math.min(center - PRELOAD_RADIUS, count - PRELOAD_RADIUS * 2));
  const end = Math.min(count, Math.max(center + PRELOAD_RADIUS, PRELOAD_RADIUS * 2 + 1));
  return <div className="frame-strip" ref={strip} role="group"
    aria-label={t("processing.customPatterns.profileViewSavedImage")}
    onWheelCapture={event => {
      if (!event.ctrlKey && (event.deltaX || event.deltaY)) onScrollActivity();
    }}
    onScrollCapture={onScrollActivity}
    onScroll={event => {
      setCenter(Math.round(event.currentTarget.scrollLeft / pitch) + 2);
    }}>
    <div style={{width: count * pitch, height: 160}}>
      {[...new Set([...Array.from({length: end - begin + 1}, (_, offset) => begin + offset), selected])].map(frame => {
        const sample = samples[first + frame - 1];
        const capture = captures.get(`Saved profile:${profileTransitionSampleKey(sample)}`);
        const active = frame === selected;
        return <button key={frame} type="button" aria-pressed={active}
          style={{left: (frame - 0.5) * pitch, width: pitch - 4}}
          onClick={() => {
            onSelect(frame);
            if (strip.current) strip.current.scrollLeft = frameOffset(frame, count, pitch);
          }}>
          {active ? children
            : <Thumbnail capture={capture} query={query} />}
          {labelForFrame?.(frame) ?? t("processing.customPatterns.profileFrame", {frame})}
        </button>;
      })}
    </div>
  </div>;
}
