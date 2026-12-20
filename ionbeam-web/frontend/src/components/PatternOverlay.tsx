/**
 * Drawing layer of the Processing tab, mounted inside the ROI canvas (ROIEditor `renderCanvasOverlay`).
 *
 * It takes over the canvas pointer while the Processing tab is open: the operator draws the ROI of the selected
 * pattern, and every pattern's ROI is painted over the image.
 *
 *   rect     drag a rectangle, or click to place the first Solid Box or Profile at its configured size
 *   circle   drag from the centre to the radius; release to finish
 *   ring     drag from the centre to the outer circle; drag the inner-radius handle to adjust the hole
 *            (both circles share the centre; Esc / right-click cancels)
 *   LineModel: drag endpoints; PolygonModel: four clicks; FreeHandModel: press-drag-release
 *
 * Shapes are stored in world coordinates (like the ROI selection), radii as world lengths, so a ring stays a true
 * circle whatever the image aspect and survives zoom.
 */
import { useDeferredValue, memo, useEffect, useReducer, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { VectorScanPathGlyph } from "./VectorScanPathPreview";
import { ExposureLatticeGeometry } from "./ExposureLatticeOverlay";
import { createPortal } from "react-dom";

import { MODEL_REGISTRY, PROFILE_PATTERN_KEY, lineRoi, patternDisplayBounds, cleaningLines, stairRects, type CircleRoi, type PatternParameters, type PatternRoi, type PatternSpec, type PolygonRoi, type RectRoi, type RingRoi } from "../lib/processingPatterns";
import { resolveStairSteps, type StairRecipeDefaults, type StairStepOverride } from "../lib/stairRecipe";
import { ROI_CANVAS_EDGE, imageWorldBounds, viewportBounds, worldToCanvasX, worldToCanvasY } from "../lib/roiGeometry";
import { useAppDispatch, useAppSelector, useWorkspaceActive } from "../store";
import { setMillingReferenceSelection, setMillingReferenceSelectionActive } from "../store/exposureSlice";
import { millingReferenceCoordinate } from "../lib/millingRegistration";
import { useTranslation } from "../i18n";
import { profileTestEnabled } from "../lib/profileTestSetting";
import { usePatternTableTab } from "./PatternTable";
import { apiUrl } from "../lib/backendUrl";
import { scanAuthHeaders } from "../lib/authIdentity";
import { readJsonResponse } from "../lib/readJsonResponse";
import { grayRangeMatches } from "../lib/materialGrayLookup";
import { finishCustomPatternMatch, resetCustomPatternMatch, updateCustomPatternMatchThreshold, useCustomPatternMatchState } from "./CustomPatternsCard";
import { LoadingSpinner } from "./LoadingSpinner";
import { undoPatternRoi, createPatternRoi, commitPatternRoiEdit, clearPatternRoi, selectPattern, setPatternEnabled, setPatternRoi } from "../store/processingSlice";

const DRAG_THRESHOLD = 8;           // canvas px, same as the rectangle ROI tool
const ACTIVE_COLOR = "#ffd400";
const OTHER_COLOR = "#4cc9f0";

type Corner = "nw" | "ne" | "sw" | "se";
const CORNERS: Corner[] = ["nw", "ne", "sw", "se"];

type Pt = { x: number; y: number };
type ReferenceDrag = { mode: "new" | "move" | "resize"; center: Pt; origin: Pt; start: Pt; radius: number };

export interface CanvasOverlayApi {
  /** Pointer position in canvas pixels (0..640), orientation-corrected and clamped to the viewport. */
  pointFromClient(clientX: number, clientY: number): Pt;
  /** Canvas pixels to world coordinates. */
  toWorld(point: Pt): Pt;
  /** Raw gray value and canvas pixel under a client point. */
  sampleGrayAtClient(clientX: number, clientY: number): { value: number; x: number; y: number } | null;
  /** Raw 640×640 image currently shown on the canvas, before display-level stretching. */
  imageDataUrl(): string | null;
}

type Draft =
  | { kind: "rect"; start: Pt; rect: RectRoi | null }
  | { kind: "circle" | "ring"; center: Pt; centerCanvas: Pt; outer: number; inner: number; dragging: boolean }
  | { kind: "polygon"; points: Pt[] }
  | { kind: "line"; start: Pt; end: Pt }
  | { kind: "vertices"; points: Pt[]; hover: Pt; pressed: Pt | null };

export function PatternOverlay({ disabled, api }: { disabled: boolean; api: CanvasOverlayApi }) {
  const dispatch = useAppDispatch();
  const apiRef = useRef(api);
  apiRef.current = api;
  const workspaceActive = useWorkspaceActive();
  const { t } = useTranslation();
  const advanced = usePatternTableTab() === "custom";
  const [menu, setMenu] = useState<{ x: number; y: number; key: string } | null>(null);
  const [grayTooltip, setGrayTooltip] = useState<{ x: number; y: number; value: number } | null>(null);
  const roi = useAppSelector((s) => s.scan.roi);
  const milling = useAppSelector(s => s.exposure.mode === "milling");
  const profileTest = useAppSelector(s => profileTestEnabled(s.settings.draft ?? s.settings.source,
    s.status.defaults?.is_production));
  const referenceSelectionActive = useAppSelector(s => s.exposure.millingReferenceSelectionActive);
  const referenceSelection = useAppSelector(s => s.exposure.millingReferenceSelection);
  const { specs, instances, activeKey, stairReceipes } = useAppSelector((s) => s.processing);
  const customMatch = useCustomPatternMatchState();
  const appliedCustomMatchId = useRef(0);
  const materials = useAppSelector((s) => s.processing.materials);
  const [, repaint] = useReducer((n: number) => n + 1, 0);
  const draft = useRef<Draft | null>(null);
  const referenceDrag = useRef<ReferenceDrag | null>(null);
  const edit = useRef<{ key: string; start: Pt; original: PatternRoi; corner: Corner | null; inner: boolean } | null>(null);
  const visibleSpecs = specs.filter(spec => instances[spec.key]?.typeKey !== PROFILE_PATTERN_KEY ||
    (advanced && profileTest));
  const active = visibleSpecs.find((s) => s.key === activeKey) ?? null;
  const grayMaterial = grayRangeMatches(grayTooltip?.value ?? null, materials);
  const grayMaterialText = grayMaterial.length
    ? t("roi.materialLookup.tooltip", {materials: grayMaterial.map(material => material.caption ?? material.name).join(", ")})
    : materials.some(material => material.grayValueRange) ? t("roi.materialLookup.noMatch") : null;

  useEffect(() => {
    if (customMatch.status !== "matching" || !customMatch.pattern) return;
    const requestId = customMatch.requestId;
    const imageData = apiRef.current.imageDataUrl();
    if (!imageData) {
      finishCustomPatternMatch(requestId, [], "Load an image on the canvas before matching a custom pattern.");
      return;
    }
    const startPercent = Math.max(10, Math.min(100, Math.round(customMatch.threshold * 100)));
    const minPercent = Math.max(10, Math.min(startPercent, Math.round(customMatch.thresholdMin * 100)));
    void (async () => {
      try {
        for (let percent = startPercent; percent >= minPercent; percent -= 1) {
          if (!updateCustomPatternMatchThreshold(requestId, percent / 100)) return;
          const response = await fetch(apiUrl("/api/processing/custom-pattern-match"), {
            method: "POST",
            headers: { ...scanAuthHeaders(), "Content-Type": "application/json" },
            body: JSON.stringify({ image_data: imageData, template_data: customMatch.pattern!.payload.data, threshold: percent / 100 }),
          });
          const result = await readJsonResponse<{ ok?: boolean; matches?: Array<{ x: number; y: number; width: number; height: number; score: number }>; detail?: string }>(response, "custom pattern matching");
          if (!response.ok || result.ok === false) throw new Error(typeof result.detail === "string" ? result.detail : `Matching failed (HTTP ${response.status}).`);
          const matches = result.matches ?? [];
          if (matches.length > 0) {
            finishCustomPatternMatch(requestId, matches, null, percent / 100);
            return;
          }
        }
        finishCustomPatternMatch(requestId, [], null, minPercent / 100);
      } catch (error) {
        finishCustomPatternMatch(requestId, [], error instanceof Error ? error.message : String(error));
      }
    })();
  }, [customMatch.requestId, customMatch.status, customMatch.pattern]);

  useEffect(() => {
    if (customMatch.status !== "complete" || !customMatch.matches.length ||
        customMatch.requestId === 0 || appliedCustomMatchId.current === customMatch.requestId) return;
    const solidBox = specs.find(spec => spec.key === "solidBox")
      ?? specs.find(spec => spec.model === "SolidBoxModel");
    if (!solidBox) return;
    // Match boxes use the same 640×640 canvas coordinates as the overlay. Convert
    // both corners through the canvas transform so the Solid Box ROIs align with
    // the displayed match rectangles even when the viewport is calibrated.
    const toWorld = apiRef.current.toWorld;
    appliedCustomMatchId.current = customMatch.requestId;
    for (const match of customMatch.matches) {
      const a = toWorld({ x: match.x, y: match.y });
      const b = toWorld({ x: match.x + match.width, y: match.y + match.height });
      if (![a.x, a.y, b.x, b.y].every(Number.isFinite) || a.x === b.x || a.y === b.y) continue;
      dispatch(createPatternRoi({ key: solidBox.key, roi: {
        x_start: Math.min(a.x, b.x), x_end: Math.max(a.x, b.x),
        y_start: Math.min(a.y, b.y), y_end: Math.max(a.y, b.y),
      } }));
    }
  }, [customMatch.requestId, customMatch.status, customMatch.matches, specs, dispatch]);

  const bounds = imageWorldBounds(roi);
  const view = viewportBounds(roi);
  const cx = (x: number) => worldToCanvasX(x, bounds, view);
  const cy = (y: number) => worldToCanvasY(y, bounds, view);
  const sx = Math.abs(cx(1) - cx(0));          // canvas px per world unit
  const sy = Math.abs(cy(1) - cy(0));

  function cancel() {
    if (edit.current) {
      dispatch(setPatternRoi({ key: edit.current.key, roi: edit.current.original, preview: true }));
      edit.current = null;
    }
    setMenu(null);
    if (draft.current) {
      draft.current = null;
      repaint();
    }
  }

  useEffect(() => {
    if (disabled || (edit.current && edit.current.key !== activeKey)) cancel();
    if (draft.current) { draft.current = null; repaint(); }
  }, [activeKey, disabled]);              // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!workspaceActive) return;
    function onKey(e: KeyboardEvent) {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('input, textarea, select, [contenteditable="true"], [role="textbox"]')) return;
      if (e.key === "Escape") cancel();
      if (!disabled && (e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
        e.preventDefault();
        e.stopPropagation?.();
        if (edit.current || draft.current) cancel();
        else { setMenu(null); resetCustomPatternMatch(); dispatch(undoPatternRoi()); }
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [disabled, dispatch, workspaceActive]);

  function commit(roiValue: PatternRoi) {
    if (active) {
      if (milling && instances[active.key]?.roi) dispatch(setPatternRoi({ key: active.key, roi: roiValue }));
      else dispatch(createPatternRoi({ key: active.key, roi: roiValue }));
    }
  }

  function rectangleFromDrag(start: Pt, end: Pt): RectRoi | null {
    if (Math.max(Math.abs(end.x - start.x), Math.abs(end.y - start.y)) < DRAG_THRESHOLD) return null;
    const a = api.toWorld(start);
    const b = api.toWorld(end);
    if (a.x === b.x || a.y === b.y) return null;
    return {
      x_start: Math.min(a.x, b.x), x_end: Math.max(a.x, b.x),
      y_start: Math.min(a.y, b.y), y_end: Math.max(a.y, b.y),
    };
  }

  function worldDistance(a: Pt, b: Pt) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function referenceFromCanvas(center: Pt, radiusPx: number) {
    const normalizedCenter = millingReferenceCoordinate(api.toWorld(center), roi);
    let radius = 0;
    for (let index = 0; index < 8; index++) {
      const angle = index * Math.PI / 4;
      const edge = api.toWorld({x: center.x + Math.cos(angle) * radiusPx,
        y: center.y + Math.sin(angle) * radiusPx});
      const normalizedEdge = millingReferenceCoordinate(edge, roi);
      radius = Math.max(radius, Math.hypot(normalizedEdge.x - normalizedCenter.x, normalizedEdge.y - normalizedCenter.y));
    }
    return {...normalizedCenter, radius, canvas: {x: center.x, y: center.y, radius: radiusPx}};
  }

  function onPointerDown(e: ReactPointerEvent<SVGSVGElement>) {
    if (e.button === 2) {
      if (referenceSelectionActive) dispatch(setMillingReferenceSelectionActive(false));
      cancel();
      return;
    }
    if (e.button !== 0 || disabled) return;
    if (referenceSelectionActive) {
      e.stopPropagation?.(); e.preventDefault();
      cancel();
      setGrayTooltip(null);
      const center = api.pointFromClient(e.clientX, e.clientY);
      referenceDrag.current = {mode: "new", center, origin: center, start: center, radius: 0};
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      repaint();
      return;
    }
    const referenceTarget = (e.target as Element | undefined)?.closest("[data-reference-mark]");
    if (referenceTarget && referenceSelection?.canvas) {
      e.stopPropagation?.(); e.preventDefault();
      setGrayTooltip(null);
      const start = api.pointFromClient(e.clientX, e.clientY);
      const origin = {x: referenceSelection.canvas.x, y: referenceSelection.canvas.y};
      const distance = Math.hypot(start.x - origin.x, start.y - origin.y);
      referenceDrag.current = {mode: Math.abs(distance - referenceSelection.canvas.radius) <= 14 ? "resize" : "move",
        center: origin, origin, start, radius: referenceSelection.canvas.radius};
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      repaint();
      return;
    }
    if ((e.target as Element | undefined)?.closest("[data-pattern-menu]")) return;
    e.stopPropagation?.();
    setMenu(null);
    e.preventDefault();
    const p = api.pointFromClient(e.clientX, e.clientY);
    if (draft.current?.kind === "vertices") {
      draft.current.pressed = p;
      return;
    }
    const target = (e.target as Element | undefined)?.closest("[data-pattern-key]");
    const key = target?.getAttribute("data-pattern-key");
    const original = key ? instances[key]?.roi : null;
    if (!draft.current && key && original) {
      const box = patternDisplayBounds(original, sx, sy);
      let corner = (e.target as Element | undefined)?.getAttribute("data-pattern-resize") as Corner | null;
      if (!corner && e.ctrlKey) {
        corner = CORNERS.find(c => Math.hypot(p.x - cx(c.endsWith("w") ? box.x_start : box.x_end),
          p.y - cy(c.startsWith("n") ? box.y_start : box.y_end)) <= 16) ?? null;
      }
      edit.current = { key, start: api.toWorld(p), original, corner,
        inner: (e.target as Element | undefined)?.getAttribute("data-pattern-inner") === "true" };
      if (key !== activeKey) dispatch(selectPattern(key));
      if (!instances[key]?.enabled) dispatch(setPatternEnabled({ key, enabled: true }));
      try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* synthetic pointer */ }
      return;
    }
    if (!active) return;
    // A previous custom-template recognition overlay must not linger while a
    // fresh built-in pattern ROI is being drawn.
    resetCustomPatternMatch();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // synthetic events have no active pointer
    }
    if (active.model === "LineModel") draft.current = { kind: "line", start: p, end: p };
    else if (active.model === "PolygonModel") draft.current = { kind: "vertices", points: [], hover: p, pressed: p };
    else if (active.roi === "rect") draft.current = { kind: "rect", start: p, rect: null };
    else if (active.roi === "circle" || active.roi === "ring") draft.current = { kind: active.roi, center: api.toWorld(p), centerCanvas: p, outer: 0, inner: 0, dragging: true };
    else draft.current = { kind: "polygon", points: [p] };
    repaint();
  }

  function onPointerMove(e: ReactPointerEvent<SVGSVGElement>) {
    if (referenceSelectionActive || referenceDrag.current) {
      setGrayTooltip(null);
      if (referenceDrag.current) {
        const p = api.pointFromClient(e.clientX, e.clientY);
        const drag = referenceDrag.current;
        if (drag.mode === "new") drag.radius = Math.hypot(p.x - drag.start.x, p.y - drag.start.y);
        else if (drag.mode === "move") drag.center = {x: drag.origin.x + p.x - drag.start.x, y: drag.origin.y + p.y - drag.start.y};
        else drag.radius = Math.max(32, Math.min(160, Math.hypot(p.x - drag.origin.x, p.y - drag.origin.y)));
        repaint();
      }
      return;
    }
    if (e.pointerType === "touch") {
      setGrayTooltip(null);
    } else {
      const sample = api.sampleGrayAtClient(e.clientX, e.clientY);
      setGrayTooltip(sample ? { x: e.clientX, y: e.clientY, value: sample.value } : null);
    }
    const editing = edit.current;
    if (editing && !disabled) {
      const p = api.toWorld(api.pointFromClient(e.clientX, e.clientY));
      if (editing.inner && "r_inner" in editing.original) {
        const original = editing.original;
        const radius = worldDistance(p, { x: original.cx, y: original.cy });
        dispatch(setPatternRoi({ key: editing.key, roi: { ...original,
          r_inner: Math.max(original.r_outer * 0.05, Math.min(radius, original.r_outer * 0.95)) }, preview: true }));
        return;
      }
      const box = patternDisplayBounds(editing.original, sx, sy);
      const corner = editing.corner;
      const xMin = Math.min(bounds.x_origin, bounds.x_end), xMax = Math.max(bounds.x_origin, bounds.x_end);
      const yMin = Math.min(bounds.y_origin, bounds.y_end), yMax = Math.max(bounds.y_origin, bounds.y_end);
      const dx = Math.max(xMin - box.x_start, Math.min(xMax - box.x_end, p.x - editing.start.x));
      const dy = Math.max(yMin - box.y_start, Math.min(yMax - box.y_end, p.y - editing.start.y));
      const anchor = { x: corner?.endsWith("w") ? box.x_end : box.x_start,
        y: corner?.startsWith("n") ? box.y_end : box.y_start };
      const width = box.x_end - box.x_start, height = box.y_end - box.y_start;
      const minX = 6 / sx, minY = 6 / sy;
      let scaleX = corner ? Math.max(minX, Math.abs(p.x - anchor.x)) / width : 1;
      let scaleY = corner ? Math.max(minY, Math.abs(p.y - anchor.y)) / height : 1;
      // Circular shapes retain their aspect ratio and stay inside the image.
      if ("cx" in editing.original && corner) {
        const availableX = corner.endsWith("w") ? anchor.x - xMin : xMax - anchor.x;
        const availableY = corner.startsWith("n") ? anchor.y - yMin : yMax - anchor.y;
        scaleX = scaleY = Math.min(Math.max(scaleX, scaleY), availableX / width, availableY / height);
      }
      const scale = scaleX;
      const destination = { x: corner?.endsWith("w") ? anchor.x - width * scaleX : anchor.x,
        y: corner?.startsWith("n") ? anchor.y - height * scaleY : anchor.y };
      const point = (x: number, y: number): [number, number] => corner
        ? [destination.x + (x - box.x_start) * scaleX, destination.y + (y - box.y_start) * scaleY]
        : [x + dx, y + dy];
      const original = editing.original;
      let next: PatternRoi;
      if ("points" in original) next = { points: original.points.map(([x, y]) => point(x, y)) };
      else if ("cx" in original) {
        const [cx, cy] = point(original.cx, original.cy);
        next = "radius" in original ? { cx, cy, radius: original.radius * scale }
          : { cx, cy, r_inner: original.r_inner * scale, r_outer: original.r_outer * scale };
      } else {
        const [x_start, y_start] = point(original.x_start, original.y_start);
        const [x_end, y_end] = point(original.x_end, original.y_end);
        next = { x_start, y_start, x_end, y_end };
      }
      dispatch(setPatternRoi({ key: editing.key, roi: next, preview: true }));
      return;
    }
    const d = draft.current;
    if (!d || !active || disabled) return;
    const p = api.pointFromClient(e.clientX, e.clientY);
    if (d.kind === "line") {
      d.end = p;
    } else if (d.kind === "vertices") {
      d.hover = p;
    } else if (d.kind === "rect") {
      d.rect = rectangleFromDrag(d.start, p);
    } else if (d.kind === "circle" || d.kind === "ring") {
      const dist = d.kind === "circle"
        ? Math.hypot(p.x - d.centerCanvas.x, p.y - d.centerCanvas.y) / sx
        : worldDistance(api.toWorld(p), d.center);
      if (d.dragging) d.outer = dist;
      else {
        const gap = Math.min(d.outer / 4, 2 / Math.max(sx, sy));
        d.inner = Math.max(gap, Math.min(dist, d.outer - gap));
      }
    } else if (d.kind === "polygon") {
      const last = d.points[d.points.length - 1];
      const spacing = Number(instances[active.key]?.parameters.smoothing ?? 2);
      if (Math.hypot(p.x - last.x, p.y - last.y) >= Math.max(spacing, 0.5)) d.points.push(p);
    }
    repaint();
  }

  function onPointerUp(e: ReactPointerEvent<SVGSVGElement>) {
    if (referenceDrag.current && e.button === 0) {
      e.preventDefault(); e.stopPropagation?.();
      const drag = referenceDrag.current;
      const end = api.pointFromClient(e.clientX, e.clientY);
      const center = drag.mode === "move"
        ? {x: drag.origin.x + end.x - drag.start.x, y: drag.origin.y + end.y - drag.start.y}
        : drag.origin;
      const radiusPx = drag.mode === "new" ? Math.hypot(end.x - drag.start.x, end.y - drag.start.y)
        : drag.mode === "resize" ? Math.max(32, Math.min(160, Math.hypot(end.x - drag.origin.x, end.y - drag.origin.y)))
        : drag.radius;
      referenceDrag.current = null;
      if ((drag.mode !== "new" || radiusPx >= 32) && radiusPx <= 160)
        dispatch(setMillingReferenceSelection(referenceFromCanvas(center, radiusPx)));
      repaint();
      return;
    }
    if (edit.current) {
      onPointerMove(e);
      dispatch(commitPatternRoiEdit({ key: edit.current.key, original: edit.current.original }));
      edit.current = null;
      return;
    }
    const d = draft.current;
    if (!d || !active || e.button !== 0) return;
    const p = api.pointFromClient(e.clientX, e.clientY);
    if (d.kind === "line") {
      if (Math.hypot(p.x - d.start.x, p.y - d.start.y) >= DRAG_THRESHOLD) {
        const a = api.toWorld(d.start), b = api.toWorld(p);
        commit(lineRoi([a.x, a.y], [b.x, b.y], Number(instances[active.key]?.parameters.lineWidth ?? 0.5)));
      }
      draft.current = null;
    } else if (d.kind === "vertices") {
      if (d.pressed && Math.hypot(p.x - d.pressed.x, p.y - d.pressed.y) < DRAG_THRESHOLD) {
        const last = d.points[d.points.length - 1];
        if (!last || Math.hypot(p.x - last.x, p.y - last.y) >= 1) d.points.push(p);
        if (d.points.length === 4) {
          commit({ points: d.points.map(q => { const w = api.toWorld(q); return [w.x, w.y]; }) });
          draft.current = null;
        }
      }
      d.pressed = null;
    } else if (d.kind === "rect") {
      const rectangle = rectangleFromDrag(d.start, p);
      const instance = instances[active.key];
      if (rectangle) commit(rectangle);
      else if (instance && !instance.roi && (instance.typeKey === "solidBox" || instance.typeKey === PROFILE_PATTERN_KEY) &&
        Math.max(Math.abs(p.x - d.start.x), Math.abs(p.y - d.start.y)) < DRAG_THRESHOLD) {
        const {x, y} = api.toWorld(d.start);
        const width = Number(instance.parameters.width);
        const height = Number(instance.parameters.height);
        const box = {x_start: x - width / 2, x_end: x + width / 2, y_start: y - height / 2, y_end: y + height / 2};
        if (width > 0 && height > 0 && box.x_start >= Math.min(roi.x_origin, roi.x_end) &&
          box.x_end <= Math.max(roi.x_origin, roi.x_end) && box.y_start >= Math.min(roi.y_origin, roi.y_end) &&
          box.y_end <= Math.max(roi.y_origin, roi.y_end)) commit(box);
      }
      draft.current = null;
    } else if (d.kind === "circle" || d.kind === "ring") {
      const moved = Math.hypot(p.x - d.centerCanvas.x, p.y - d.centerCanvas.y);
      if (d.dragging) d.outer = d.kind === "circle"
        ? moved / sx
        : worldDistance(api.toWorld(p), d.center);
      if (moved >= DRAG_THRESHOLD && d.outer > 0) {
        if (d.kind === "circle") {
          commit({ cx: d.center.x, cy: d.center.y, radius: d.outer });
          draft.current = null;
        } else {
          commit({ cx: d.center.x, cy: d.center.y, r_inner: d.outer * 0.5, r_outer: d.outer });
          draft.current = null;
        }
      } else {
        draft.current = null;
      }
    } else if (d.kind === "polygon") {
      if (d.points.length >= 3) commit({ points: d.points.map((q): [number, number] => { const w = api.toWorld(q); return [w.x, w.y]; }) });
      draft.current = null;
    }
    repaint();
  }

  function onPointerLeave() {
    setGrayTooltip(null);
    if (draft.current && draft.current.kind !== "vertices") cancel();
  }

  const d = draft.current;
  return (
    <>
    <svg
      className={`roi-canvas-layer roi-pattern-overlay${active ? "" : " roi-pattern-overlay--idle"}${referenceSelectionActive ? " roi-pattern-overlay--reference" : ""}`}
      viewBox={`0 0 ${ROI_CANVAS_EDGE} ${ROI_CANVAS_EDGE}`}
      preserveAspectRatio="none"
      data-testid="pattern-overlay"
      aria-label={referenceSelectionActive ? t("processing.advanced.referenceOverlayLabel") : undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerLeave={onPointerLeave}
      onPointerCancel={() => { referenceDrag.current = null; cancel(); }}
      onContextMenu={(e) => {
        e.preventDefault();
        e.stopPropagation?.();
        if (disabled) return;
        if (draft.current || edit.current) { cancel(); return; }
        const key = (e.target as Element | undefined)?.closest("[data-pattern-key]")?.getAttribute("data-pattern-key")
          ?? (activeKey && instances[activeKey]?.roi ? activeKey : null);
        if (key) {
          dispatch(selectPattern(key));
          if (!instances[key]?.enabled) dispatch(setPatternEnabled({ key, enabled: true }));
          const p = api.pointFromClient(e.clientX, e.clientY);
          setMenu({ ...p, key });
        }
      }}
    >
      {referenceSelectionActive && <g className="pattern-reference-guide" pointerEvents="none">
        <rect x="12" y="12" width="330" height="44" rx="6" />
        <text x="24" y="31">{t("processing.advanced.referenceTitle")}</text>
        <text x="24" y="47" className="pattern-reference-guide__hint">{t("processing.advanced.referenceOverlayPrompt")}</text>
      </g>}
      {visibleSpecs.filter(spec => !milling || spec.key === activeKey).map((spec) => {
        const inst = instances[spec.key];
        return inst?.roi ? (
          <g key={spec.key} data-pattern-key={spec.key} style={{ cursor: disabled ? "default" : "grab" }}>
            <Shape spec={spec} params={inst.parameters} roi={inst.roi} active={spec.key === activeKey}
              stairSteps={inst.stairSteps}
              stairPresets={(stairReceipes.SMProcess?.nodes.find(n => n.name === inst.stairRecipeNode) ?? stairReceipes.SMProcess?.nodes[0])?.steps}
              materials={materials} defaultMaterial={materials[0]?.name} cx={cx} cy={cy} sx={sx} sy={sy} />
            <ScanAxisCue roi={inst.roi} index={inst.index} axis={inst.parameters.axis === "y" ? "y" : "x"} cx={cx} cy={cy} sx={sx} sy={sy} />
            {spec.key === activeKey && (() => {
              const box = patternDisplayBounds(inst.roi, sx, sy);
              const x = Math.min(cx(box.x_start), cx(box.x_end));
              const y = Math.max(cy(box.y_start), cy(box.y_end));
              const unit = roi.scale_unit === "um" ? "µm" : roi.scale_unit;
              return <g>
                {!disabled && CORNERS.map(corner => <rect key={corner} data-pattern-resize={corner}
                  x={cx(corner.endsWith("w") ? box.x_start : box.x_end) - 6}
                  y={cy(corner.startsWith("n") ? box.y_start : box.y_end) - 6}
                  width={12} height={12} fill="transparent" stroke="none"
                  style={{ cursor: corner === "nw" || corner === "se" ? "nwse-resize" : "nesw-resize" }}>
                  <title>Drag to resize</title>
                </rect>)}
                {!disabled && CORNERS.map(corner => <rect key={`marker-${corner}`}
                  x={cx(corner.endsWith("w") ? box.x_start : box.x_end) - 1}
                  y={cy(corner.startsWith("n") ? box.y_start : box.y_end) - 1}
                  width={2} height={2} fill={ACTIVE_COLOR} stroke="#fff" strokeWidth={0.5} pointerEvents="none" />)}
                {!disabled && "r_inner" in inst.roi && <g>
                  <circle data-pattern-inner="true" cx={cx(inst.roi.cx + inst.roi.r_inner)} cy={cy(inst.roi.cy)}
                    r={6} fill="transparent" style={{ cursor: "ew-resize" }}><title>Drag to adjust inner radius</title></circle>
                  <circle cx={cx(inst.roi.cx + inst.roi.r_inner)} cy={cy(inst.roi.cy)} r={1.5}
                    fill={ACTIVE_COLOR} stroke="#fff" strokeWidth={0.5} pointerEvents="none" />
                </g>}
                <foreignObject x={x - 80 + Math.abs(cx(box.x_end) - cx(box.x_start)) / 2} y={y + 5} width={160} height={65} pointerEvents="none">
                <PatternMessageChip text={`W: ${Math.abs(box.x_end - box.x_start).toFixed(2)} ${unit}\nH: ${Math.abs(box.y_end - box.y_start).toFixed(2)} ${unit}\nAvgGray: ${inst.AvgGray == null ? "—" : inst.AvgGray.toFixed(2)}`} />
              </foreignObject></g>;
            })()}
          </g>
        ) : null;
      })}
      <ExposureLatticeGeometry project={(x,y) => ({x:cx(x),y:cy(y)})} />
      {customMatch.status === "complete" && customMatch.matches.map((match, index) => <g key={`${customMatch.requestId}-${index}`} className="custom-pattern-match-overlay" pointerEvents="none">
        <rect x={match.x} y={match.y} width={match.width} height={match.height}
          fill="rgb(34 255 0 / 7%)" stroke="#35ff00" strokeWidth={0.5} vectorEffect="non-scaling-stroke" />
        <text x={match.x + 3} y={Math.max(12, match.y - 4)} fill="#00d9ff" fontSize={11} fontWeight={400}
          stroke="#07101c" strokeWidth={2} paintOrder="stroke">{`${(match.score * 100).toFixed(0)}%`}</text>
      </g>)}
      {active && d?.kind === "rect" && d.rect && (
        <Shape spec={active} params={instances[active.key]?.parameters ?? {}} roi={d.rect} active draft cx={cx} cy={cy} sx={sx} sy={sy} />
      )}
      {active && d?.kind === "ring" && d.outer > 0 && (
        <Shape spec={active} params={{}} roi={{ cx: d.center.x, cy: d.center.y, r_inner: d.dragging ? d.outer * 0.5 : d.inner, r_outer: d.outer }} active draft cx={cx} cy={cy} sx={sx} sy={sy} />
      )}
      {active && d?.kind === "circle" && d.outer > 0 && (
        <Shape spec={active} params={{}} roi={{ cx: d.center.x, cy: d.center.y, radius: d.outer }} active draft cx={cx} cy={cy} sx={sx} sy={sy} />
      )}
      {active && d?.kind === "line" && Math.hypot(d.end.x - d.start.x, d.end.y - d.start.y) > 0 && (() => {
        const a = api.toWorld(d.start), b = api.toWorld(d.end);
        return <Shape spec={active} params={{}} roi={lineRoi([a.x, a.y], [b.x, b.y], Number(instances[active.key]?.parameters.lineWidth ?? 0.5))}
          active draft cx={cx} cy={cy} sx={sx} sy={sy} />;
      })()}
      {d?.kind === "vertices" && d.points.length > 0 && <g pointerEvents="none">
        <polyline points={[...d.points, d.hover, d.points[0]].map(q => `${q.x},${q.y}`).join(" ")}
          fill="none" stroke={ACTIVE_COLOR} strokeWidth={1.5} strokeDasharray="5 4" vectorEffect="non-scaling-stroke" />
        {d.points.map((q, i) => <circle key={i} cx={q.x} cy={q.y} r={3} fill={ACTIVE_COLOR} />)}
      </g>}
      {d?.kind === "polygon" && d.points.length > 1 && (
        <polyline
          points={d.points.map((q) => `${q.x},${q.y}`).join(" ")}
          fill="none" stroke={ACTIVE_COLOR} strokeWidth={1.5} strokeDasharray="5 4" vectorEffect="non-scaling-stroke"
        />
      )}
      {referenceDrag.current && <circle className="pattern-reference-mark" cx={referenceDrag.current.center.x}
        cy={referenceDrag.current.center.y} r={referenceDrag.current.radius} pointerEvents="none" />}
      {!referenceDrag.current && referenceSelection?.canvas && <circle className="pattern-reference-mark"
        data-reference-mark="true" cx={referenceSelection.canvas.x} cy={referenceSelection.canvas.y}
        r={referenceSelection.canvas.radius} pointerEvents="all">
        <title>{t("processing.advanced.referenceDragHelp")}</title>
      </circle>}
      {(referenceDrag.current || referenceSelection?.canvas) && (() => {
        const center = referenceDrag.current?.center ?? referenceSelection!.canvas!;
        return <g className="pattern-reference-center" pointerEvents="none">
          <line x1={center.x - 5} y1={center.y} x2={center.x + 5} y2={center.y} />
          <line x1={center.x} y1={center.y - 5} x2={center.x} y2={center.y + 5} />
        </g>;
      })()}
    </svg>
    {workspaceActive && grayTooltip && createPortal(
      <div className="roi-gray-tooltip" style={{ left: grayTooltip.x, top: grayTooltip.y }} role="tooltip">
        <div className="roi-gray-tooltip__line">
          <span className="roi-gray-tooltip__swatch" style={{ background: `rgb(${grayTooltip.value}, ${grayTooltip.value}, ${grayTooltip.value})` }} />
          {t("roi.targetGray.tooltip", { value: grayTooltip.value })}
        </div>
        {grayMaterialText && <div className="roi-gray-tooltip__line">{grayMaterialText}</div>}
      </div>,
      document.body,
    )}
    {menu && <div className="canvas-editor__menu scan-roi-layer__menu pattern-roi-menu" data-pattern-menu="true"
      style={{ left: `clamp(0px, ${menu.x / ROI_CANVAS_EDGE * 100}%, calc(100% - 190px))`,
        top: `clamp(0px, ${menu.y / ROI_CANVAS_EDGE * 100}%, calc(100% - 60px))` }}>
      <button type="button" className="canvas-editor__menu-item scan-roi-layer__menu-item" onClick={(e) => {
        e.stopPropagation(); resetCustomPatternMatch(); dispatch(clearPatternRoi(menu.key)); dispatch(selectPattern(null)); setMenu(null);
      }}>{t("scan.roi.remove")}</button>
    </div>}
    </>
  );
}

interface ShapeProps {
  spec: PatternSpec;
  params: PatternParameters;
  roi: PatternRoi;
  active: boolean;
  draft?: boolean;
  stairSteps?: ReadonlyArray<StairStepOverride | null | undefined>;
  stairPresets?: ReadonlyArray<StairRecipeDefaults>;
  materials?: ReadonlyArray<{name: string; caption?: string; removalRateUM3PerNC?: number}>;
  defaultMaterial?: string;
  cx: (x: number) => number;
  cy: (y: number) => number;
  sx: number;
  sy: number;
}

function circlePath(x: number, y: number, radius: number) {
  return `M${x - radius} ${y}A${radius} ${radius} 0 1 0 ${x + radius} ${y}A${radius} ${radius} 0 1 0 ${x - radius} ${y}Z`;
}

function Shape({ spec, params, roi, active, draft = false, stairSteps, stairPresets, materials = [], defaultMaterial, cx, cy, sx, sy }: ShapeProps) {
  const color = active ? ACTIVE_COLOR : OTHER_COLOR;
  const common = {
    pointerEvents: "all" as const,
    stroke: color,
    strokeWidth: active ? 1.6 : 1.1,
    strokeDasharray: draft ? "5 4" : undefined,
    vectorEffect: "non-scaling-stroke" as const,
  };
  const fill = { fill: color, fillOpacity: active ? 0.22 : 0.14 };
  const rectBox = (r: RectRoi) => ({ x: Math.min(cx(r.x_start), cx(r.x_end)), y: Math.min(cy(r.y_start), cy(r.y_end)), width: Math.abs(cx(r.x_end) - cx(r.x_start)), height: Math.abs(cy(r.y_end) - cy(r.y_start)) });

  if (spec.roi === "circle") {
    const r = roi as CircleRoi;
    return <circle cx={cx(r.cx)} cy={cy(r.cy)} r={r.radius * sx} fill="none" {...common} />;
  }
  if (spec.roi === "ring") {
    const r = roi as RingRoi;
    const x = cx(r.cx);
    const y = cy(r.cy);
    const outerRadius = r.r_outer * sx;
    const innerRadius = r.r_inner * sx;
    return <g>
      <path d={circlePath(x, y, outerRadius) + circlePath(x, y, innerRadius)} fillRule="evenodd" {...fill} stroke="none" />
      <circle data-ring-boundary="outer" cx={x} cy={y} r={outerRadius} fill="none" {...common} />
      <circle data-ring-boundary="inner" cx={x} cy={y} r={innerRadius} fill="none" {...common} />
    </g>;
  }
  if (spec.roi === "polygon") {
    const pts = (roi as PolygonRoi).points.map(([x, y]) => `${cx(x)},${cy(y)}`).join(" ");
    return <polygon points={pts} {...fill} {...common} />;
  }
  const r = roi as RectRoi;
  const box = rectBox(r);
  if (spec.model === "OpenBoxModel") {
    const w = Number(params.lineWidth ?? 0);
    const iw = box.width - 2 * w * sx;
    const ih = box.height - 2 * w * sy;
    const inner = iw > 0 && ih > 0 ? `M${box.x + w * sx} ${box.y + w * sy}h${iw}v${ih}h${-iw}Z` : "";
    return <path d={`M${box.x} ${box.y}h${box.width}v${box.height}h${-box.width}Z${inner}`} fillRule="evenodd" {...fill} {...common} />;
  }
  if (spec.model === "StairCutModel") {
    const steps = stairRects(r, params);
    const recipe = resolveStairSteps(params, stairSteps, stairPresets);
    const maxDepth = Math.max(...recipe.map(step => step.depth), Number.EPSILON);
    return (
      <g>
        {steps.map((s, i) => {
          const step = recipe[i];
          const materialName = step.material || defaultMaterial || "";
          const material = materials.find(item => item.name === materialName);
          const removalRate = step.removalRate > 0 ? step.removalRate : material?.removalRateUM3PerNC;
          const box = rectBox(s);
          const level = 225 - Math.round(170 * step.depth / maxDepth);
          const label = `${i + 1} · ${step.depth.toFixed(2)} µm${materialName ? ` · ${materialName}` : ""}${removalRate ? ` · Sr ${removalRate}` : ""}`;
          return <g key={i} opacity={step.enabled ? 1 : 0.2}>
            <rect {...box} fill={`rgb(${level},${level},${level})`} fillOpacity={0.7} {...common}>
              <title>{`${step.enabled ? "Enabled" : "Disabled"} · ${label}`}</title>
            </rect>
            {box.width > 72 && box.height > 14 && <text x={box.x + box.width / 2} y={box.y + box.height / 2 + 3}
              textAnchor="middle" fontSize={9} fill="white" stroke="#111827" strokeWidth={2.5} paintOrder="stroke" pointerEvents="none">
              {label}
            </text>}
          </g>;
        })}
      </g>
    );
  }
  if (spec.model === "CleaningLineModel") {
    return (
      <g>
        <rect {...box} fill="none" {...common} />
        {cleaningLines(r, params).map(([a, b], i) => (
          <line key={i} x1={cx(a[0])} y1={cy(a[1])} x2={cx(b[0])} y2={cy(b[1])} stroke={color} strokeWidth={0.8} vectorEffect="non-scaling-stroke" />
        ))}
      </g>
    );
  }
  return <rect {...box} {...fill} {...common} />;
}

/** Small axis glyph makes the selected fast scan direction visible before a run starts. */
function ScanAxisCue({roi, index, axis, cx, cy, sx, sy}: {
  roi: PatternRoi; index: number; axis: "x" | "y"; cx: (x: number) => number; cy: (y: number) => number; sx: number; sy: number;
}) {
  const b = patternDisplayBounds(roi, sx, sy), mx = (b.x_start + b.x_end) / 2, my = (b.y_start + b.y_end) / 2;
  const size = Math.max(14, Math.min(24, Math.min((b.x_end - b.x_start) * sx, (b.y_end - b.y_start) * sy) * 0.35));
  return <g className="pattern-roi-axis-cue" pointerEvents="none" opacity={0.95}>
    <svg x={cx(mx) - size / 2} y={cy(my) - size / 2} width={size} height={size}
      viewBox="0 0 100 100" aria-hidden="true">
      <VectorScanPathGlyph path={axis === "x" ? "horizontal_triangle" : "vertical_serpentine"} />
    </svg>
    <text x={cx(mx)} y={cy(my) - size / 2 - 3} textAnchor="middle" fontSize={8}
      fill="white" stroke="#111827" strokeWidth={2} paintOrder="stroke">{index} · {axis.toUpperCase()}</text>
  </g>;
}

/** Let pointer-driven geometry render before the readout text. */
const PatternMessageChip = memo(function PatternMessageChip({ text }: { text: string }) {
  const deferredText = useDeferredValue(text);
  return <div className="scan-roi-layer__dimensions pattern-roi-chip">{deferredText}</div>;
});
