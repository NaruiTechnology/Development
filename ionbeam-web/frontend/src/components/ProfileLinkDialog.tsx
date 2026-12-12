import {useEffect, useRef, useState, type PointerEvent, type ReactNode} from "react";
import {detectNotchEdges, recessPreview, type ImagePoint, type NotchEdge, type NotchRect} from "../lib/notchEdges";

export function ProfileLinkDialog({image, status, onClose, children}: {
  image: string | null; status: string; onClose: () => void; children?: ReactNode;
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
    pixels.current = null; setSize({width: 0, height: 0}); setNotch(null); setEdges([]); setEdge(null); setEnd(null); setMode("notch"); setZoom(1); setError("");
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
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {if (event.key === "Escape") onClose();};
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose]);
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
  return <div className="modal-backdrop profile-link-dialog__backdrop" role="presentation">
    <section className="modal profile-link-dialog" role="dialog" aria-modal="true" aria-label="Metal edge and recess">
      <div className="modal__header"><strong>Metal edge and recess</strong><button type="button" className="modal__close" aria-label="Close" onClick={onClose}>×</button></div>
      <div className="modal__body">
        {children}
        <p>{mode === "notch" ? "Drag a rectangle around the notch area." : mode === "edge" ? "Click a highlighted edge candidate." : "Drag from the selected edge to set the recess radius and side."}</p>
        {status && <small role="status">{status}</small>}{error && <p role="alert">{error}</p>}
        {image && <><label>Zoom <input aria-label="Profile image zoom" type="range" min={1} max={8} step={0.25}
          value={zoom} onChange={event => setZoom(Number(event.target.value))} /> {zoom}×</label>
        <div className="profile-link-dialog__viewport"><div className="profile-link-dialog__canvas-wrap" style={{zoom}}>
          <canvas ref={canvas} aria-label="Profile image" />
          {size.width > 0 && <svg className="profile-link-dialog__overlay" viewBox={`0 0 ${size.width} ${size.height}`}
            aria-label="Notch and recess drawing" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => {start.current = null;}}>
            {notch && <rect x={notch.x} y={notch.y} width={notch.width} height={notch.height} fill="none" stroke="#ffd43b" strokeWidth={Math.max(1, size.width / 500)} />}
            {mode === "edge" && edges.map((candidate, index) => <circle key={index} cx={candidate.x} cy={candidate.y} r={Math.max(2, size.width / 240)} fill="#ffd43b" />)}
            {edge && <circle cx={edge.x} cy={edge.y} r={Math.max(3, size.width / 180)} fill="#ff3030" />}
            {preview && <path d={preview.path} fill="rgba(255,0,0,.25)" stroke="#ff3030" strokeWidth={Math.max(1, size.width / 400)} />}
          </svg>}
        </div></div></>}
        <p className="muted">Drawing preview only. A calibrated hemispherical exposure pattern is not yet created.</p>
      </div>
      <div className="modal__footer"><button type="button" className="btn" onClick={() => {setMode("notch"); setNotch(null); setEdges([]); setEdge(null); setEnd(null); setError("");}}>Redraw notch</button>
        <button type="button" className="btn" disabled={!edges.length} onClick={() => {setMode("edge"); setEdge(null); setEnd(null);}}>Choose another edge</button>
        <button type="button" className="btn" onClick={onClose}>Close</button></div>
    </section>
  </div>;
}
