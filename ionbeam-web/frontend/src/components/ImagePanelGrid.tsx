import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useTranslation } from "../i18n";
import type { ImagePanelLayout } from "../lib/imagePanelLayout";

const MIN_SHARE = 0.2;
const MAX_SHARE = 1 - MIN_SHARE;

function ImagePaneDivider({ axis, gridId, share, onChange }: {
  axis: "column" | "row";
  gridId: string;
  share: number;
  onChange: (share: number) => void;
}) {
  const { t } = useTranslation();
  const column = axis === "column";
  const drag = useRef<{ pointer: number; origin: number; size: number; share: number } | null>(null);
  const setShare = (value: number) => onChange(Math.min(MAX_SHARE, Math.max(MIN_SHARE, value)));

  return (
    <div
      className={`image-panel-grid__divider image-panel-grid__divider--${axis}`}
      role="separator"
      tabIndex={0}
      aria-label={t(column ? "canvas.layout.resizeColumns" : "canvas.layout.resizeRows")}
      aria-orientation={column ? "vertical" : "horizontal"}
      aria-controls={gridId}
      aria-valuemin={MIN_SHARE * 100}
      aria-valuemax={MAX_SHARE * 100}
      aria-valuenow={Math.round(share * 100)}
      onPointerDown={(event) => {
        const handle = event.currentTarget;
        const grid = handle.parentElement;
        if (!grid || event.button !== 0 || drag.current) return;
        const size = column ? grid.clientWidth - handle.offsetWidth : grid.clientHeight - handle.offsetHeight;
        if (size <= 0) return;
        handle.setPointerCapture(event.pointerId);
        drag.current = { pointer: event.pointerId, origin: column ? event.clientX : event.clientY, size, share };
      }}
      onPointerMove={(event) => {
        const active = drag.current;
        if (!active || active.pointer !== event.pointerId) return;
        const position = column ? event.clientX : event.clientY;
        setShare(active.share + (position - active.origin) / active.size);
      }}
      onLostPointerCapture={(event) => {
        if (drag.current?.pointer === event.pointerId) drag.current = null;
      }}
      onKeyDown={(event) => {
        let value = share;
        switch (event.key) {
          case (column ? "ArrowLeft" : "ArrowUp"): value -= 0.05; break;
          case (column ? "ArrowRight" : "ArrowDown"): value += 0.05; break;
          case "Home": value = MIN_SHARE; break;
          case "End": value = MAX_SHARE; break;
          default: return;
        }
        event.preventDefault();
        setShare(value);
      }}
    />
  );
}

export function ImagePanelGrid({ id, layout, children }: {
  id: string;
  layout: ImagePanelLayout;
  children: ReactNode;
}) {
  const [column, setColumn] = useState(0.5);
  const [row, setRow] = useState(0.5);
  const tracks = {
    "--image-panel-columns": `minmax(0, ${column}fr) var(--image-panel-divider-size) minmax(0, ${1 - column}fr)`,
    "--image-panel-rows": `minmax(0, ${row}fr) var(--image-panel-divider-size) minmax(0, ${1 - row}fr)`,
  } as CSSProperties;
  return (
    <div id={id} className={`image-panel-grid image-panel-grid--${layout}`} style={layout > 1 ? tracks : undefined}>
      {children}
      {layout > 1 && <ImagePaneDivider axis="column" gridId={id} share={column} onChange={setColumn} />}
      {layout > 2 && <ImagePaneDivider axis="row" gridId={id} share={row} onChange={setRow} />}
    </div>
  );
}
