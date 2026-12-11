import { roiWindowScanRegions as effectiveScanRegions } from "../lib/processingScanRegions.js";
import { ImageScaleChip } from "./ImageScaleChip";
import { TextureMeasurements } from "./TextureMeasurements";
import { sharpenGrayImage } from "../lib/sharpenGray";
/**
 * Renders the raster grayscale frame or vector ADC image onto a canvas.
 *
 * Raster and vector scans are stored as flat Uint16Array buffers. The
 * hardware returns OBI-compatible left-aligned 14-bit ADC samples in a
 * Uint16Array. A real detector signal uses only a small slice of that range,
 * so the image is drawn through black/white display levels, exactly like
 * OBI's histogram + gradient "wedge": automatic by default (darkest and
 * brightest 0.5 % of pixels trimmed) or set by dragging the wedge that sits
 * to the right of the canvas. Gray-selection controls still use the absolute
 * 0..0xfffc scale.
 *
 * For raster the buffer is populated row-major as the FPGA emits samples.
 * For vector default, samples arrive x-major/y-inner and are painted back
 * to their actual populated cells. For vector custom, only requested
 * point coordinates are painted; unpopulated cells stay transparent.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { useAppDispatch, useAppSelector, useWorkspaceActive } from "../store";
import { orientCanvas } from "../lib/canvasOrientation";
import {
  setVectorRenderMode,
  updateROI,
  roiTargetGrayRunProgress,
  finishROITargetGrayRun,
  type ScanKind,
  type ROIState,
  type StreamTransforms,
  type VectorRenderMode,
} from "../store/scanSlice";
import type { ROIRequest, VectorScanPath } from "../types/api";
import { useTranslation, type TranslationKey } from "../i18n";
import { scanAuthHeaders } from "../lib/authIdentity";
import { markScanPerformanceCanvasReady } from "../lib/scanPerformance";
import { ImagePanelGrid } from "./ImagePanelGrid";
import { clampImagePane } from "../lib/imagePanelLayout";
import { drawScanParamChip, exportScaleFactor, type ScanParamItem } from "../lib/scanParamChip";
import { apiUrl } from "../lib/backendUrl";
import { grayScaleSelectionContains, type GrayScaleSelection } from "../lib/grayScaleSelection";
import { Icon } from "./Icon";
import { LoadingSpinner } from "./LoadingSpinner";
import { CanvasViewHelp } from "./CanvasViewHelp";
import { ExposureLatticeOverlay, ExposureLatticeMessage, ExposureViewCanvasOverlay } from "./ExposureLatticeOverlay";
import { EightPoleRuntimeInfo, EightPoleVoltageDetails } from "./EightPoleRuntimeInfo";
import { ScanRegionOverlay } from "./ScanRegionOverlay";
import { vectorScanSampleCount, vectorScanSamplePixel } from "../lib/vectorScanPath";
import { paintVectorScanOrderOverlay } from "../lib/scanPathOverlay";
import { scanRegionPixelBounds } from "../lib/scanRegions.js";
import { scaleScanSample } from "../lib/scanSamples";
import {
  AUTO_LEVELS,
  buildHistogram,
  levelGray,
  resolveLevels,
  type LevelHistogram,
  type LevelSetting,
  type ResolvedLevels,
} from "../lib/displayLevels";
import { LevelWedge } from "./LevelWedge";
import { selectGlobalPixelSize } from "../store/selectors";
import { formatPixelSize, pixelSizeFromExtent, selectionPixelSize } from "../lib/pixelSize";
import { fullCanvasImageExtent, type ImageExtent } from "../lib/imageScale";
import { ROI_CANVAS_EDGE } from "../lib/roiGeometry";
import { clipPixelRect, stepTowardTargetGray } from "../lib/roiTargetGray";
import { selectionCrop, worldSelectionToDacROI } from "../lib/bitmapVector";

const DAC_RANGE = 2048;
// Match the dark red used by ROI's beam-hit/filtered-pixel overlay.
const ROI_ACTION_BLANK_COLOR = { r: 97, g: 0, b: 0 };
const ROI_ACTION_HIGHLIGHT_COLOR = { r: 253, g: 224, b: 71 };

interface PaintStats {
  min: number;
  max: number;
  populated: number;
  /** Histogram of the painted samples and the black/white levels applied. */
  histogram?: LevelHistogram;
  low?: number;
  high?: number;
}

// Display levels are an operator setting, like OBI's wedge: they survive a
// new scan and a remount of the panel, per scan kind.
const levelMemory: Partial<Record<string, LevelSetting>> = {};

// Everything a painter needs to redraw a scan. The live canvas paints from a
// snapshot that references the store buffers; an archived scan keeps a copy
// so a "Previous scan" pane can be repainted through its own level wedge.
type GrayColor = { r: number; g: number; b: number };
type PaintSnapshot =
  | { mode: "clear"; transforms: StreamTransforms }
  | { mode: "grayscale"; buf: Uint16Array; edge: number; populated: number; transforms: StreamTransforms }
  | {
      mode: "vectorDefault" | "vectorBlock";
      buf: Uint16Array;
      edge: number;
      populated: number;
      scanPath: VectorScanPath;
      graySelection: GrayScaleSelection;
      graySkipped: boolean | null;
      grayColor: GrayColor;
      grayROI: ROIRequest | null;
      grayMask: Uint8Array | null;
      sampledMask: Uint8Array;
      transforms: StreamTransforms;
    }
  | {
      mode: "vectorCustom";
      buf: Uint16Array;
      edge: number;
      points: Float32Array;
      populated: number;
      blankMask: Uint8Array | null;
      spotMask: Uint8Array | null;
      grayColor: GrayColor;
      transforms: StreamTransforms;
    };

// Raw data of captured scans, keyed by the image URL that App stores in the
// pane slots. Bounded so old scans do not pile up; evicted images are
// decoded into grayscale samples to keep the same level controls.
const ARCHIVED_PAINT_LIMIT = 12;
const archivedPaints = new Map<string, PaintSnapshot>();

function rememberArchivedPaint(imageUrl: string, snapshot: PaintSnapshot): void {
  archivedPaints.delete(imageUrl);
  archivedPaints.set(imageUrl, copyPaintSnapshot(snapshot));
  while (archivedPaints.size > ARCHIVED_PAINT_LIMIT) {
    const oldest = archivedPaints.keys().next().value;
    if (oldest === undefined) break;
    archivedPaints.delete(oldest);
  }
}

// Scan settings of each completed image, keyed like archivedPaints, so a
// "Previous scan" pane keeps showing the parameter chip of its own scan.
const archivedScanParams = new Map<string, ScanParamItem[]>();
const archivedImageExtents = new Map<string, ImageExtent>();

function rememberImageExtent(imageUrl: string, extent: ImageExtent | null): void {
  if (!extent) return;
  archivedImageExtents.delete(imageUrl);
  archivedImageExtents.set(imageUrl, { ...extent });
  while (archivedImageExtents.size > ARCHIVED_PAINT_LIMIT) {
    const oldest = archivedImageExtents.keys().next().value;
    if (oldest === undefined) break;
    archivedImageExtents.delete(oldest);
  }
}

function rememberScanParams(imageUrl: string, items: ScanParamItem[]): void {
  archivedScanParams.delete(imageUrl);
  archivedScanParams.set(imageUrl, items);
  while (archivedScanParams.size > ARCHIVED_PAINT_LIMIT) {
    const oldest = archivedScanParams.keys().next().value;
    if (oldest === undefined) break;
    archivedScanParams.delete(oldest);
  }
}

// Per scan kind: a counter that advances each time a scan starts running, and
// the image buffer that scan was writing into. A completed image is archived
// only when it was painted from that buffer, so a buffer reset between scans
// (e.g. after a resolution change) is never mistaken for a scan result.
const scanSequenceMemory: Partial<Record<string, number>> = {};
const runBufferMemory: Partial<Record<string, Uint16Array>> = {};
const NO_STREAM_TRANSFORMS: StreamTransforms = { xflip: false, yflip: false, rotate90: false };

type AnnotationTool = "highlight" | "comment" | "rectangle" | "circle";
type LineStyle = "solid" | "dashed" | "dotted";

interface CanvasAnnotation {
  id: string;
  kind: AnnotationTool;
  x: number;
  y: number;
  x2?: number;
  y2?: number;
  strokeColor: string;
  lineStyle: LineStyle;
  lineWidth: number;
  text?: string;
}

interface CommentDraft {
  x: number;
  y: number;
  text: string;
}

interface ContextMenuState {
  x: number;
  y: number;
  annotationId: string | null;
}

interface DraftShape {
  kind: Extract<AnnotationTool, "rectangle" | "circle">;
  x: number;
  y: number;
  x2: number;
  y2: number;
  strokeColor: string;
  lineStyle: LineStyle;
  lineWidth: number;
}

// Phase values from the scan slice are stable wire-format strings. Map
// each to a translation key here so the meta row can show them in the
// operator's language while the slice stays language-agnostic.
const PHASE_KEYS: Record<string, TranslationKey> = {
  idle: "phase.idle",
  running: "phase.running",
  stopping: "phase.stopping",
  completed: "phase.completed",
  error: "phase.error",
};

// Same for the kind label in the server-figure alt attribute.
const KIND_KEYS: Record<string, TranslationKey> = {
  raster: "tabs.raster",
  vector: "tabs.vector",
  roi: "tabs.roi",
};

export interface CapturedScanImage {
  kind: "raster" | "vector";
  imageUrl: string;
  scanId: number;
}

export function ImageCanvas({
  kind,
  captureRef,
  onRenderedImageChange,
  onMergedFigureChange,
  onPaneImageChange,
  onTargetGrayImageChange,
  onPaneRecycle,
  captureTargetImageRef,
  vectorGrayScaleSelection = null,
  vectorGrayScaleSkipped = null,
  imageLayout = 1,
  singlePaneImage = null,
  singlePaneSourceIndex = 0,
  imageSlots = [],
  selectedPane: controlledSelectedPane,
  scanTargetPane: requestedScanTargetPane,
  onSelectedPaneChange,
  ignoreTransforms = false,
  onTargetGrayPick,
}: {
  kind: ScanKind;
  /** Capture the displayed result synchronously before changing pane layout. */
  captureRef?: MutableRefObject<(() => CapturedScanImage | null) | null>;
  /** `scanId` is the same for every image of one scan run and changes when a new scan starts. */
  onRenderedImageChange?: (kind: Extract<ScanKind, "raster" | "vector">, imageUrl: string | null, scanId: number) => void;
  onMergedFigureChange?: (kind: Extract<ScanKind, "raster" | "vector">, imageUrl: string | null) => void;
  onPaneRecycle?: (kind: "raster" | "vector", pane: number) => void;
  /** Filled with a function that snapshots the image currently shown in the
   *  live pane (with its scan settings), so the Split button can carry it over. */
  captureTargetImageRef?: MutableRefObject<(() => Promise<string | null>) | null>;
  onPaneImageChange?: (kind: Extract<ScanKind, "raster" | "vector">, pane: number, imageUrl: string) => void;
  onTargetGrayImageChange?: (imageUrl: string) => void;
  vectorGrayScaleSelection?: [number, number] | null;
  vectorGrayScaleSkipped?: boolean | null;
  imageLayout?: 1 | 2 | 3 | 4;
  singlePaneImage?: string | null;
  singlePaneSourceIndex?: number;
  imageSlots?: Array<string | null>;
  selectedPane?: number;
  scanTargetPane?: number;
  onSelectedPaneChange?: (kind: Extract<ScanKind, "raster" | "vector">, pane: number) => void;
  /** Paint in source orientation, ignoring the transform settings (ROI scans). */
  ignoreTransforms?: boolean;
  onTargetGrayPick?: (gray: number, point: { x: number; y: number }) => void;
}) {
  const dispatch = useAppDispatch();
  const workspaceActive = useWorkspaceActive();
  const { t, fmt } = useTranslation();
  const selectedTargetGray = useAppSelector((s) => s.scan.selectedTargetGray);
  const selectedTargetGrayPoint = useAppSelector((s) => s.scan.selectedTargetGrayPoint);
  const targetRunToken = useAppSelector((s) => s.scan.roiTargetGrayRun.token);
  const targetRunRunning = useAppSelector((s) => s.scan.roiTargetGrayRun.status === "running");
  const imageExtentRef = useRef<ImageExtent | null>(null);
  const targetAutoLevelsRef = useRef<{ source: string; setting: LevelSetting } | null>(null);
  const simulationMode = useAppSelector((s) => s.status.defaults?.is_production === false);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const targetProgressCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scanPathCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const frameRef = useRef<HTMLDivElement | null>(null);
  const rawTargetImageRef = useRef<HTMLImageElement | null>(null);
  const archivedPaneFramesRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const liveSnapshotRef = useRef<PaintSnapshot | null>(null);
  const annotationSeqRef = useRef(0);
  const [stats, setStats] = useState<PaintStats>({ min: 0, max: 0, populated: 0 });
  const [levelSetting, setLevelSettingState] = useState<LevelSetting>(
    () => levelMemory[kind] ?? AUTO_LEVELS,
  );
  const [sharpness, setSharpness] = useState(50);
  const pendingLevelRef = useRef<LevelSetting | null>(null);
  const levelFrameRef = useRef<number | null>(null);
  // Repaint at most once per animation frame while a wedge handle is dragged.
  const applyLevelSetting = useCallback(
    (next: LevelSetting) => {
      levelMemory[kind] = next;
      pendingLevelRef.current = next;
      if (levelFrameRef.current !== null) return;
      levelFrameRef.current = window.requestAnimationFrame(() => {
        levelFrameRef.current = null;
        if (pendingLevelRef.current) setLevelSettingState(pendingLevelRef.current);
        pendingLevelRef.current = null;
      });
    },
    [kind],
  );
  useEffect(
    () => () => {
      if (levelFrameRef.current !== null) window.cancelAnimationFrame(levelFrameRef.current);
    },
    [],
  );
  const handleWedgeChange = useCallback(
    (levels: ResolvedLevels) => applyLevelSetting({ mode: "manual", low: levels.low, high: levels.high }),
    [applyLevelSetting],
  );
  const handleWedgeAuto = useCallback(() => applyLevelSetting(AUTO_LEVELS), [applyLevelSetting]);
  const [serverFigureUrl, setServerFigureUrl] = useState<string | null>(null);
  const [serverFigureBusy, setServerFigureBusy] = useState(false);
  const [serverFigureError, setServerFigureError] = useState<string | null>(null);
  const [activeTool, setActiveTool] = useState<AnnotationTool>("highlight");
  const [strokeColor, setStrokeColor] = useState("lawngreen");
  const [lineStyle, setLineStyle] = useState<LineStyle>("solid");
  const [lineWidth, setLineWidth] = useState(0.5);
  const initialSelectedPane = clampImagePane(controlledSelectedPane ?? imageLayout - 1, imageLayout);
  const [selectedPane, setSelectedPane] = useState(initialSelectedPane);
  const selectedPaneRef = useRef(selectedPane);
  selectedPaneRef.current = selectedPane;
  const scanTargetPane = clampImagePane(requestedScanTargetPane ?? imageLayout - 1, imageLayout);
  const scanTargetPaneRef = useRef(scanTargetPane);
  scanTargetPaneRef.current = scanTargetPane;
  const [annotationsByPane, setAnnotationsByPane] = useState<Record<number, CanvasAnnotation[]>>({});
  const annotations = annotationsByPane[selectedPane] ?? [];
  const setAnnotations = useCallback((next: CanvasAnnotation[] | ((current: CanvasAnnotation[]) => CanvasAnnotation[])) => {
    const pane = selectedPaneRef.current;
    setAnnotationsByPane((current) => {
      const paneAnnotations = current[pane] ?? [];
      const nextAnnotations = typeof next === "function" ? next(paneAnnotations) : next;
      return { ...current, [pane]: nextAnnotations };
    });
  }, []);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const editorPressSurfaceRef = useRef<HTMLDivElement | null>(null);
  const [draftShape, setDraftShape] = useState<DraftShape | null>(null);
  const [commentDraft, setCommentDraft] = useState<CommentDraft | null>(null);
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [mergedFigureUrl, setMergedFigureUrl] = useState<string | null>(null);
  const [mergedFigureFilename, setMergedFigureFilename] = useState<string | null>(null);
  const [mergeConfirmOpen, setMergeConfirmOpen] = useState(false);
  const [acknowledgedAnnotationsByPane, setAcknowledgedAnnotationsByPane] = useState<Record<number, CanvasAnnotation[]>>({});
  const [mergeBusy, setMergeBusy] = useState(false);
  const [editorError, setEditorError] = useState<string | null>(null);
  const [grayTooltip, setGrayTooltip] = useState<{ x: number; y: number; value: number; color: string } | null>(null);
  const [grayPickPrompt, setGrayPickPrompt] = useState<{ x: number; y: number } | null>(null);
  const grayPromptGestureRef = useRef(false);
  useEffect(() => {
    if (!workspaceActive) return;
    const release = (event: MouseEvent) => { if (event.button === 2) setGrayPickPrompt(null); };
    const cancel = () => setGrayPickPrompt(null);
    window.addEventListener("pointerup", release, true);
    window.addEventListener("mouseup", release, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("blur", cancel);
    return () => {
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("mouseup", release, true);
      window.removeEventListener("pointercancel", cancel, true);
      window.removeEventListener("blur", cancel);
    };
  }, [workspaceActive]);
  useEffect(() => {
    if (!workspaceActive) return;
    if (!grayPickPrompt) return;
    const dismiss = () => setGrayPickPrompt(null);
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") dismiss(); };
    window.addEventListener("pointerdown", dismiss, true);
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", dismiss, true);
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("keydown", onKey);
    };
  }, [grayPickPrompt, workspaceActive]);
  const [toolbarHost, setToolbarHost] = useState<HTMLElement | null>(null);
  // The image panel header (raster / vector) has a spot on its first row for
  // the vector View selector; without it (e.g. ROI) the selector stays inline.
  const [viewToggleHost, setViewToggleHost] = useState<HTMLElement | null>(null);
  useEffect(() => {
    const nextSelectedPane = clampImagePane(controlledSelectedPane ?? imageLayout - 1, imageLayout);
    setSelectedPane(nextSelectedPane);
    selectedPaneRef.current = nextSelectedPane;
    editorPressSurfaceRef.current = null;
    setSelectedAnnotationId(null);
    setDraftShape(null);
    setCommentDraft(null);
    setContextMenu(null);
  }, [controlledSelectedPane, imageLayout]);
  const lastRenderedImageEmitRef = useRef<{
    kind: Extract<ScanKind, "raster" | "vector">;
    imageUrl: string | null;
    revision: number;
    scanId: number;
  } | null>(null);
  const onRenderedImageChangeRef = useRef(onRenderedImageChange);
  const onMergedFigureChangeRef = useRef(onMergedFigureChange);
  onRenderedImageChangeRef.current = onRenderedImageChange;
  onMergedFigureChangeRef.current = onMergedFigureChange;

  const revision = useAppSelector((s) => s.image.revision);

  // Raster fields
  const resolution = useAppSelector((s) => s.image.resolution);
  const frame = useAppSelector((s) => s.image.frame);
  const cursor = useAppSelector((s) => s.image.cursor);
  // Valid raster pixels; stays at the full frame once a live scan wraps.
  const rasterFilled = useAppSelector((s) => s.image.filled);
  const rasterROI = useAppSelector((s) => s.image.rasterROI);
  const rasterParallelROIs = useAppSelector((s) => s.image.rasterParallelROIs);

  // Vector fields
  const vectorEdge = useAppSelector((s) => s.image.vectorEdge);
  const vectorImage = useAppSelector((s) => s.image.vectorImage);
  const vectorSampledMask = useAppSelector((s) => s.image.vectorSampledMask);
  const vectorCustomPoints = useAppSelector((s) => s.image.vectorCustomPoints);
  const vectorCustomRenderPoints = useAppSelector((s) => s.image.vectorCustomRenderPoints);
  const vectorCustomBlankMask = useAppSelector((s) => s.image.vectorCustomBlankMask);
  const vectorCustomSpotMask = useAppSelector((s) => s.image.vectorCustomSpotMask);
  const vectorCursor = useAppSelector((s) => s.image.vectorCursor);
  // Valid vector samples; stays at the full pass once a live scan wraps.
  const vectorFilled = useAppSelector((s) => s.image.vectorFilled);
  const vectorPattern = useAppSelector((s) => s.image.vectorPattern);
  const vectorScanPath = useAppSelector((s) => s.image.vectorScanPath);
  const vectorSource = useAppSelector((s) => s.image.vectorSource);
  const vectorROI = useAppSelector((s) => s.image.vectorROI);
  const vectorParallelROIs = useAppSelector((s) => s.image.vectorParallelROIs);
  const vectorCompositeMask = useAppSelector((s) => s.image.vectorCompositeMask);
  const vectorCustomCount = useAppSelector((s) => s.image.vectorCustomCount);
  const configuredVectorResolution = useAppSelector(
    (s) => s.scan.vector.vector_resolution
  );
  const renderMode = useAppSelector((s) => s.scan.vectorRenderMode);
  const roi = useAppSelector((s) => s.scan.roi);
  useEffect(() => {
    rawTargetImageRef.current = null;
    if (roi.imageKind !== "file" || !roi.imageDataUrl) return;
    let cancelled = false;
    const image = new Image();
    image.onload = () => {
      if (!cancelled) rawTargetImageRef.current = image;
    };
    image.src = roi.imageDataUrl;
    return () => {
      cancelled = true;
      rawTargetImageRef.current = null;
    };
  }, [roi.imageDataUrl, roi.imageKind]);

  // Target gray run (aligned with the former ROI tab). Each pass compares every
  // pixel inside the scan regions with the target: pixels at or below it are
  // skipped, brighter pixels step down toward it. The real gray level is drawn
  // on the progress canvas pass by pass (no red marking) until every pixel
  // matches; the result then becomes the simulated source image.
  const [targetProgressVisible, setTargetProgressVisible] = useState(false);
  useEffect(() => {
    if (!targetRunRunning || (kind !== "raster" && kind !== "vector")) return;
    const target = selectedTargetGray;
    const source = rawTargetImageRef.current;
    const width = source?.naturalWidth ?? 0;
    const height = source?.naturalHeight ?? 0;
    if (target === null || !source || width <= 0 || height <= 0 || roi.scan_regions.length === 0) {
      dispatch(finishROITargetGrayRun("idle"));
      return;
    }
    // Same source-pixel mapping the simulated vector scan uses for a region.
    const rects = roi.scan_regions
      .map((region) => {
        const crop = selectionCrop({ ...roi, selection: region }, width, height);
        return clipPixelRect({ left: crop.x, top: crop.y, width: crop.w, height: crop.h }, width, height);
      })
      .filter((rect): rect is NonNullable<typeof rect> => rect !== null);
    const work = document.createElement("canvas");
    work.width = width;
    work.height = height;
    const workCtx = work.getContext("2d", { willReadFrequently: true });
    if (!workCtx || rects.length === 0) {
      dispatch(finishROITargetGrayRun("idle"));
      return;
    }
    workCtx.drawImage(source, 0, 0);
    const working = workCtx.getImageData(0, 0, width, height);
    const progress = targetProgressCanvasRef.current;
    if (progress) {
      progress.width = width;
      progress.height = height;
    }
    const progressCtx = progress?.getContext("2d") ?? null;
    // Draw the whole source once; each pass then redraws only the regions.
    progressCtx?.putImageData(working, 0, 0);
    setTargetProgressVisible(true);

    let passes = 0;
    let frame: number | null = null;
    let finished = false;
    const finish = (status: "completed" | "stopped") => {
      if (finished) return;
      finished = true;
      if (status === "completed") {
        workCtx.putImageData(working, 0, 0);
        const dataUrl = work.toDataURL("image/png");
        dispatch(updateROI({ imageDataUrl: dataUrl }));
        onTargetGrayImageChange?.(dataUrl);
      } else {
        // Stopped before converging: drop the partial update.
        setTargetProgressVisible(false);
      }
      dispatch(finishROITargetGrayRun(status));
    };
    const runPass = () => {
      frame = null;
      let spot = 0;
      let skip = 0;
      let remaining = 0;
      for (const rect of rects) {
        const pass = stepTowardTargetGray(working.data, width, rect, target);
        spot += pass.spot;
        skip += pass.skip;
        remaining += pass.remaining;
      }
      passes += 1;
      for (const rect of rects) {
        progressCtx?.putImageData(working, 0, 0, rect.left, rect.top, rect.width, rect.height);
      }
      dispatch(roiTargetGrayRunProgress({ passes, spot, skip }));
      if (remaining === 0) {
        finish("completed");
        return;
      }
      frame = window.requestAnimationFrame(runPass);
    };
    frame = window.requestAnimationFrame(runPass);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      if (!finished) finish("stopped");
    };
    // Restart only for a new run request; the loop reads the rest once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetRunToken, targetRunRunning]);
  const globalPixelSize = useAppSelector(selectGlobalPixelSize);
  const theme = useAppSelector((s) => s.theme.theme);
  const configuredStreamTransforms = useAppSelector((s) => s.scan.streamTransforms);
  // Only control changes update the selected pane. Selecting a different pane
  // must not apply the previous pane's controls to its archived scan.
  const transformsByKindRef = useRef<Partial<Record<ScanKind, Array<StreamTransforms | undefined>>>>({});
  const paneTransforms = transformsByKindRef.current[kind] ??= [];
  const previousConfiguredTransformsRef = useRef(configuredStreamTransforms);
  for (let pane = 0; pane < imageLayout; pane += 1) {
    if (!paneTransforms[pane]) {
      const imageUrl = imageSlots[pane];
      paneTransforms[pane] =
        (imageUrl ? archivedPaints.get(imageUrl)?.transforms : undefined) ?? configuredStreamTransforms;
    }
  }
  if (previousConfiguredTransformsRef.current !== configuredStreamTransforms) {
    paneTransforms[selectedPane] = configuredStreamTransforms;
    previousConfiguredTransformsRef.current = configuredStreamTransforms;
  }
  const streamTransforms = ignoreTransforms
    ? NO_STREAM_TRANSFORMS
    : imageLayout === 1
      ? configuredStreamTransforms
      : paneTransforms[scanTargetPane] ?? configuredStreamTransforms;

  const phase = useAppSelector((s) => s.scan.phase);
  useEffect(() => {
    if (phase === "running") setTargetProgressVisible(false);
  }, [phase]);
  useEffect(() => {
    setTargetProgressVisible(false);
  }, [roi.imageName]);
  const infiniteActive = useAppSelector((s) => s.scan.infiniteActive);
  const streamRestarting = useAppSelector((s) => s.scan.streamRestarting);
  const lastResult = useAppSelector((s) => s.scan.lastResult);
  const lastOutput = useAppSelector((s) => s.scan.lastOutput);
  const bytesReceived = useAppSelector((s) => s.scan.bytesReceived);
  const chunksReceived = useAppSelector((s) => s.scan.chunksReceived);
  const lastScanParams = useAppSelector((s) => s.scan.lastScanParams);
  const lastScanParamsRef = useRef(lastScanParams);
  lastScanParamsRef.current = lastScanParams;
  const completedKind = lastOutput?.kind ?? lastResult?.kind ?? null;
  const hasPaintedCanvasImage = stats.populated > 0;
  const showServerFigure =
    !ignoreTransforms &&
    phase === "completed" &&
    completedKind === kind &&
    (kind !== "vector" || vectorSource === "vector") &&
    !(kind === "raster" ? rasterFilled > 0 : vectorFilled > 0);
  const hasLiveCanvasData =
    kind === "raster" ? rasterFilled > 0 : kind === "vector" ? vectorSource === "vector" && vectorFilled > 0 : false;
  const visibleVectorCursor = kind === "vector" && vectorSource !== "vector" ? 0 : vectorCursor;
  const hasRenderedCanvasImage =
    hasPaintedCanvasImage || Boolean(serverFigureUrl) || Boolean(mergedFigureUrl);
  const selectedPaneHasImage = selectedPane !== scanTargetPane && Boolean(imageSlots[selectedPane]);
  const selectedTargetHasImage = selectedPane === scanTargetPane &&
    (imageLayout === 1 || Boolean(imageSlots[scanTargetPane]));
  // Live Stop leaves the last frame visible and returns the scan to idle.
  const targetScanStopped = phase === "idle" || phase === "completed";
  const editorEnabled = selectedPaneHasImage ||
    (selectedTargetHasImage && targetScanStopped && hasRenderedCanvasImage);
  const toolbarVisible = editorEnabled;
  // A target pane added by the layout button stays empty until a scan fills it.
  const targetParked =
    imageLayout > 1 && phase !== "running" && phase !== "stopping" && !imageSlots[scanTargetPane];
  // Settings chip of the scan the live pane is showing (only once it completed).
  const liveScanParamItems =
    phase === "completed" &&
    !targetParked &&
    lastScanParams?.kind === kind &&
    (completedKind === null || completedKind === kind) &&
    (hasLiveCanvasData || hasRenderedCanvasImage)
      ? lastScanParams.items
      : null;
  const editorToolbarVisible = toolbarVisible;
  const showCalibratedAxes = kind !== "roi";
  const showGrid =
    kind === "raster"
      ? roi.raster_show_grid
      : kind === "vector"
        ? roi.vector_show_grid
        : roi.show_grid;
  const [paneGridByKind, setPaneGridByKind] = useState<Partial<Record<ScanKind, boolean[]>>>({});
  const previousGridDefaultsRef = useRef<Partial<Record<ScanKind, boolean>>>({});
  const paneGridVisibility = paneGridByKind[kind] ?? Array<boolean>(4).fill(showGrid);
  useEffect(() => {
    const previous = previousGridDefaultsRef.current[kind];
    previousGridDefaultsRef.current[kind] = showGrid;
    // A header-switch change updates this view; switching scan kinds must
    // preserve each pane's independent grid choice.
    if (previous !== undefined && previous !== showGrid) {
      setPaneGridByKind((current) => ({ ...current, [kind]: Array<boolean>(4).fill(showGrid) }));
    }
  }, [showGrid, kind]);
  const setPaneGrid = (index: number, visible: boolean) => {
    setPaneGridByKind((current) => ({
      ...current,
      [kind]: (current[kind] ?? Array<boolean>(4).fill(showGrid))
        .map((value, pane) => pane === index ? visible : value),
    }));
  };
  const showScanPath =
    (kind === "raster" || (kind === "vector" && vectorPattern === "default")) &&
    (kind === "raster" ? roi.raster_show_scan_path : roi.vector_show_scan_path);

  const showModeToggle = kind === "vector" && vectorPattern === "default";
  // The dark-red marking of pixels matched by the Gray level filter is a
  // simulation aid. In production (is_production === true, or not yet known)
  // every pixel keeps the grayscale value read from the ADC.
  const vectorGraySpotSelection =
    simulationMode && kind === "vector" && selectedTargetGray === null && vectorGrayScaleSelection !== null
      ? vectorGrayScaleSelection
      : null;
  const vectorGraySpotSkipped =
    vectorGraySpotSelection !== null
      ? vectorGrayScaleSkipped
      : null;
  // The filter belongs to the whole ROI plan. Sequential transport changes
  // vectorROI on each pass; using that rectangle hides earlier regions' dots.
  const vectorGraySpotMask = useMemo(() => {
    if (!vectorGraySpotSelection || !roi.roi_scan_enabled || !roi.scan_regions.length) return null;
    const mask = new Uint8Array(vectorEdge * vectorEdge);
    for (const region of roi.scan_regions) {
      const bounds = scanRegionPixelBounds(worldSelectionToDacROI(region, roi), vectorEdge);
      for (let y = bounds.y0; y < bounds.y1; y++) {
        mask.fill(1, y * vectorEdge + bounds.x0, y * vectorEdge + bounds.x1);
      }
    }
    return mask;
  }, [vectorGraySpotSelection, roi.roi_scan_enabled, roi.scan_regions,
    roi.x_origin, roi.x_end, roi.y_origin, roi.y_end, vectorEdge]);
  const vectorGraySpotColor =
    vectorGraySpotSelection !== null
      ? ROI_ACTION_BLANK_COLOR
      : vectorGraySpotSkipped === false
      ? ROI_ACTION_HIGHLIGHT_COLOR
      : ROI_ACTION_BLANK_COLOR;

  const viewVectorEdge =
    kind === "vector" && vectorPattern === "default"
      ? configuredVectorResolution
      : vectorEdge;
  const stride =
    kind === "vector" && vectorPattern === "default" && viewVectorEdge > 0
      ? Math.max(1, Math.floor(DAC_RANGE / viewVectorEdge))
      : 1;
  const hasExactNativeStride =
    kind === "vector" && vectorPattern === "default" && viewVectorEdge > 0
      ? DAC_RANGE % viewVectorEdge === 0
      : true;

  // Capture run identity and buffer before the paint effect.
  // Orientation follows the shared controls immediately, including during a run.
  const previousPhaseRef = useRef(phase);
  useEffect(() => {
    if (streamRestarting) return;
    if (kind !== "raster" && kind !== "vector") return;
    if (phase === "running" || phase === "stopping") {
      const wasRunning = previousPhaseRef.current === "running" || previousPhaseRef.current === "stopping";
      if (!wasRunning) {
        scanSequenceMemory[kind] = (scanSequenceMemory[kind] ?? 0) + 1;
      }
      runBufferMemory[kind] = kind === "raster" ? frame : vectorImage;
    }
    previousPhaseRef.current = phase;
  }, [kind, phase, revision, frame, vectorImage, streamTransforms, streamRestarting]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const paintTransforms = streamTransforms;

    let snapshot: PaintSnapshot;
    if (kind === "raster") {
      snapshot = { mode: "grayscale", buf: frame, edge: resolution, populated: rasterFilled, transforms: paintTransforms };
    } else if (kind === "vector" && vectorSource !== "vector") {
      snapshot = { mode: "clear", transforms: paintTransforms };
    } else if (kind === "vector" && vectorPattern === "default") {
      snapshot = {
        mode: renderMode === "native" && vectorEdge < DAC_RANGE ? "vectorBlock" : "vectorDefault",
        buf: vectorImage,
        edge: vectorEdge,
        populated: vectorFilled,
        scanPath: vectorScanPath,
        graySelection: vectorGraySpotSelection,
        graySkipped: vectorGraySpotSkipped,
        grayColor: vectorGraySpotColor,
        grayROI: vectorROI,
        grayMask: vectorGraySpotMask ?? vectorCompositeMask,
        sampledMask: vectorSampledMask,
        transforms: paintTransforms,
      };
    } else if (kind === "vector" && vectorCustomRenderPoints) {
      snapshot = {
        mode: "vectorCustom",
        buf: vectorImage,
        edge: vectorEdge,
        points: vectorCustomRenderPoints,
        populated: vectorFilled,
        // Target gray shows the real pixel gray level, never red marking.
        blankMask: selectedTargetGray !== null || !simulationMode ? null : vectorCustomBlankMask,
        spotMask: selectedTargetGray !== null || !simulationMode ? null : vectorCustomSpotMask,
        grayColor: vectorGraySpotColor,
        transforms: paintTransforms,
      };
    } else {
      snapshot = { mode: "grayscale", buf: vectorImage, edge: vectorEdge, populated: vectorFilled, transforms: paintTransforms };
    }
    liveSnapshotRef.current = snapshot;
    // A fading ROI must not change the brightness of the untouched background.
    // Keep the first automatic levels for this simulated target session;
    // explicit operator level changes still take effect immediately.
    const holdAutoLevels = kind === "vector" && simulationMode && infiniteActive &&
      (selectedTargetGray !== null || targetAutoLevelsRef.current !== null) &&
      roi.imageDataUrl && levelSetting.mode === "auto";
    if (!holdAutoLevels || targetAutoLevelsRef.current?.source !== roi.imageDataUrl) {
      targetAutoLevelsRef.current = null;
    }
    const nextStats = paintSnapshot(canvas, snapshot, targetAutoLevelsRef.current?.setting ?? levelSetting, sharpness);
    if (holdAutoLevels && !targetAutoLevelsRef.current && nextStats.populated > 0 &&
        nextStats.low !== undefined && nextStats.high !== undefined) {
      targetAutoLevelsRef.current = { source: roi.imageDataUrl!, setting: { mode: "manual", low: nextStats.low, high: nextStats.high } };
    }
    setStats(nextStats);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    revision,
    kind,
    renderMode,
    theme,
    vectorGraySpotSelection,
    vectorGraySpotSkipped,
    vectorGraySpotMask,
    levelSetting,
    sharpness,
    streamTransforms,
    singlePaneImage,
    simulationMode,
    infiniteActive,
    selectedTargetGray,
    roi.imageDataUrl,
  ]);

  const captureRenderedScan = useCallback((): CapturedScanImage | null => {
    if (kind !== "raster" && kind !== "vector") return null;
    const scanId = scanSequenceMemory[kind] ?? 0;
    const savedImage = singlePaneImage ?? mergedFigureUrl;
    if (savedImage) return { kind, imageUrl: savedImage, scanId };
    if (!hasLiveCanvasData) return null;
    const liveBuffer = kind === "raster" ? frame : vectorImage;
    if (runBufferMemory[kind] !== liveBuffer) return null;
    const canvas = canvasRef.current;
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return null;
    try {
      const imageUrl = canvas.toDataURL("image/png");
      const snapshot = liveSnapshotRef.current;
      if (snapshot) rememberArchivedPaint(imageUrl, snapshot);
      rememberImageExtent(imageUrl, imageExtentRef.current);
      const params = lastScanParamsRef.current;
      if (params?.kind === kind) rememberScanParams(imageUrl, params.items);
      return { kind, imageUrl, scanId };
    } catch {
      return null;
    }
  }, [kind, singlePaneImage, mergedFigureUrl, hasLiveCanvasData, frame, vectorImage, revision]);

  useEffect(() => {
    if (!captureRef) return;
    captureRef.current = captureRenderedScan;
    return () => { captureRef.current = null; };
  }, [captureRef, captureRenderedScan]);

  useEffect(() => {
    if (streamRestarting || singlePaneImage || !onRenderedImageChangeRef.current || (kind !== "raster" && kind !== "vector")) return;
    const scanId = scanSequenceMemory[kind] ?? 0;

    const emit = (imageUrl: string | null) => {
      const previous = lastRenderedImageEmitRef.current;
      if (previous?.kind === kind && previous.imageUrl === imageUrl && previous.revision === revision && previous.scanId === scanId) return;
      lastRenderedImageEmitRef.current = { kind, imageUrl, revision, scanId };
      onRenderedImageChangeRef.current?.(kind, imageUrl, scanId);
    };

    // Use the image-buffer revision as well as its URL: two different scans
    // can render identical pixels but must still be archived separately.
    if (!hasLiveCanvasData) {
      emit(null);
      return;
    }
    // Stop leaves a Live scan's last pixels visible in idle. They are still
    // a result and must be available to Split just like a completed scan.
    if (phase !== "completed" && phase !== "idle") return;
    // A Live session is one scan until Stop. Sequential/Parallel ROI passes
    // each end in "completed", but they are not results: archiving them
    // PNG-encoded the whole canvas and cascaded state updates after every pass,
    // starving the main thread until the browser stopped responding.
    if (infiniteActive) return;
    // Only a buffer the last scan actually ran into is a scan result.
    const liveBuffer = kind === "raster" ? frame : vectorImage;
    const runBuffer = runBufferMemory[kind];
    if (!runBuffer || runBuffer !== liveBuffer) return;

    const handle = window.requestAnimationFrame(() => {
      const canvas = canvasRef.current;
      if (!canvas || canvas.width <= 0 || canvas.height <= 0) return;
      try {
        const captured = captureRenderedScan();
        if (!captured) return;
        const image = captured.imageUrl;
        markScanPerformanceCanvasReady(kind);
        emit(image);
      } catch {
        emit(null);
      }
    });

    return () => window.cancelAnimationFrame(handle);
  }, [
    kind,
    phase,
    revision,
    renderMode,
    cursor,
    vectorCursor,
    hasLiveCanvasData,
    streamTransforms,
    vectorGraySpotSelection,
    vectorGraySpotSkipped,
    vectorGraySpotColor,
    singlePaneImage,
    captureRenderedScan,
    streamRestarting,
    infiniteActive,
  ]);

  useEffect(() => {
    const filename =
      lastOutput?.kind === kind && typeof lastOutput.image_filename === "string"
        ? lastOutput.image_filename.trim()
        : lastResult?.kind === kind && typeof lastResult.image_filename === "string"
          ? lastResult.image_filename.trim()
          : "";
    setMergedFigureFilename(filename || null);
  }, [kind, lastOutput, lastResult]);

  const clearEditorState = useCallback(
    (notifyMerged = true) => {
      annotationSeqRef.current = 0;
      const targetSelected = selectedPaneRef.current === scanTargetPaneRef.current;
      if (targetSelected) {
        setAnnotations([]);
        setMergedFigureUrl(null);
      }
      setSelectedAnnotationId(null);
      setDraftShape(null);
      setCommentDraft(null);
      setContextMenu(null);
      setMergeConfirmOpen(false);
      setMergeBusy(false);
      setEditorError(null);
      if (notifyMerged && selectedPaneRef.current === scanTargetPaneRef.current && (kind === "raster" || kind === "vector")) {
        onMergedFigureChangeRef.current?.(kind, null);
      }
    },
    [kind]
  );

  const invalidateMergedFigure = useCallback(() => {
    if (selectedPaneRef.current !== scanTargetPaneRef.current) return;
    setMergedFigureUrl(null);
    if (kind === "raster" || kind === "vector") {
      onMergedFigureChangeRef.current?.(kind, null);
    }
  }, [kind]);

  // The paint effect above already refreshes `stats` (and the wedge histogram)
  // whenever `kind` changes; resetting them here would run after it and blank
  // the wedge on mount.
  useEffect(() => {
    clearEditorState(true);
  }, [kind, clearEditorState]);

  useEffect(() => {
    if (phase === "idle" || phase === "running" || phase === "error") {
      clearEditorState(true);
    }
  }, [phase, clearEditorState]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    setToolbarHost(workspaceActive ? document.getElementById("image-panel-toolbar-slot") : null);
  }, [workspaceActive]);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const host = document.getElementById("image-panel-view-slot");
    setViewToggleHost((current) => (current === host ? current : host));
  });

  useEffect(() => {
    if (!workspaceActive) return;
    if (!editorEnabled) return;

    function onKeyDown(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      const isTypingField =
        tag === "input" || tag === "textarea" || target?.isContentEditable === true;
      if (isTypingField) return;
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "z") return;
      event.preventDefault();
      undoLastAnnotation();
    }

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editorEnabled, annotations.length, workspaceActive]);

  useEffect(() => {
    if (!showServerFigure) {
      setServerFigureUrl((prev) => {
        if (prev) URL.revokeObjectURL(prev);
        return null;
      });
      setServerFigureBusy(false);
      setServerFigureError(null);
      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;
    setServerFigureBusy(true);
    setServerFigureError(null);

    const url = lastResult?.artifacts?.figureDataUrl;
    if (!url) {
      setServerFigureBusy(false);
      setServerFigureError("No saved figure is available for this workspace's run.");
      return;
    }

    fetch(url)
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}: ${await r.text()}`);
        return r.blob();
      })
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setServerFigureUrl((prev) => {
          if (prev) URL.revokeObjectURL(prev);
          return objectUrl;
        });
      })
      .catch((e: any) => {
        if (!cancelled) {
          setServerFigureUrl((prev) => {
            if (prev) URL.revokeObjectURL(prev);
            return null;
          });
          setServerFigureError(e?.message ?? String(e));
        }
      })
      .finally(() => {
        if (!cancelled) setServerFigureBusy(false);
      });

    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [showServerFigure, kind, renderMode, chunksReceived, streamTransforms, lastResult]);

  const totalRasterPx = resolution * resolution * (rasterParallelROIs?.length ?? 1);
  const totalVectorSamples =
    kind === "vector" && vectorSource !== "vector"
      ? 0
      : vectorPattern === "default"
      ? vectorScanSampleCount(vectorEdge, vectorScanPath) * (vectorParallelROIs?.length ?? 1)
      : vectorCustomCount;
  const activeRegion = activeROIRegion(roi);
  // Use the same effective region as the scan request. Its DAC pitch includes
  // both the selected ROI and live Zoom, while the applied geometry supplies
  // the calibrated physical size per DAC code.
  const scanEdge = kind === "raster" ? resolution : vectorEdge;
  const scanBasePixelSize =
    globalPixelSize ??
    (kind === "vector" || kind === "raster"
      ? pixelSizeFromExtent(
          roi.x_end - roi.x_origin,
          roi.y_end - roi.y_origin,
          scanEdge,
          scanEdge,
          roi.scale_unit,
          "scanRegion",
        )
      : null);
  const pixelSize =
    (kind === "vector" || kind === "raster")
      ? selectionPixelSize(scanBasePixelSize, activeRegion, roi, scanEdge)
      : scanBasePixelSize;
  // Keep the bar width anchored to full-field calibration; live Zoom changes
  // only its label. ROI overlays do not change the full-canvas scale.
  const imageExtent = fullCanvasImageExtent(roi, globalPixelSize);
  imageExtentRef.current = imageExtent;
  const current = currentBeamPosition({
    kind,
    roi,
    region: activeRegion,
    rasterFrame: frame,
    rasterResolution: resolution,
    rasterCursor: cursor,
    vectorImage,
    vectorEdge,
    vectorCursor: visibleVectorCursor,
    vectorPattern,
    vectorScanPath,
    vectorCustomPoints,
    vectorCustomRenderPoints,
  });

  const pct =
    kind === "raster" && totalRasterPx > 0
      ? Math.min(100, (cursor / totalRasterPx) * 100)
      : kind === "vector" && totalVectorSamples > 0
      ? Math.min(100, (visibleVectorCursor / totalVectorSamples) * 100)
      : phase === "completed"
      ? 100
      : 0;
  const preferServerFigure =
    Boolean(serverFigureUrl) &&
    phase === "completed" &&
    !hasLiveCanvasData;
  const displayedFigureUrl = mergedFigureUrl ?? (preferServerFigure ? serverFigureUrl : null);
  // Snapshot of what the live pane shows right now, used by the Split button.
  // It reads the visible result directly rather than a cached copy: a server
  // figure or an annotated (merged) figure never reaches the completed-image
  // cache, so without this the split opened with an empty first pane.
  useEffect(() => {
    if (!captureTargetImageRef || (kind !== "raster" && kind !== "vector")) return;
    captureTargetImageRef.current = async () => {
      const savedImage = singlePaneImage ?? mergedFigureUrl;
      if (savedImage) {
        const image = await persistentImageUrl(savedImage);
        rememberImageExtent(image, archivedImageExtents.get(savedImage) ?? imageExtentRef.current);
        const params = archivedScanParams.get(savedImage) ?? (lastScanParams?.kind === kind ? lastScanParams.items : null);
        if (params) rememberScanParams(image, params);
        return image;
      }
      const canvas = canvasRef.current;
      if (hasLiveCanvasData && canvas && canvas.width > 0 && canvas.height > 0) {
        const image = canvas.toDataURL("image/png");
        const snapshot = liveSnapshotRef.current;
        if (snapshot) rememberArchivedPaint(image, snapshot);
        rememberImageExtent(image, imageExtentRef.current);
        if (lastScanParams?.kind === kind) rememberScanParams(image, lastScanParams.items);
        return image;
      }
      if (preferServerFigure && serverFigureUrl) {
        const image = await persistentImageUrl(serverFigureUrl);
        rememberImageExtent(image, imageExtentRef.current);
        if (liveScanParamItems?.length) rememberScanParams(image, liveScanParamItems);
        return image;
      }
      return null;
    };
    return () => { captureTargetImageRef.current = null; };
  }, [captureTargetImageRef, kind, phase, singlePaneImage, mergedFigureUrl,
    hasLiveCanvasData, preferServerFigure, serverFigureUrl, lastScanParams, liveScanParamItems]);

  let nativeEdge: number;
  if (kind === "raster") {
    nativeEdge = resolution;
  } else if (vectorPattern === "default" && renderMode === "native" && stride > 1) {
    nativeEdge = vectorEdge;
  } else {
    nativeEdge = vectorEdge;
  }

  useEffect(() => {
    const canvas = scanPathCanvasRef.current;
    if (!canvas || !showScanPath) return;
    const edge = kind === "raster" ? resolution : vectorEdge;
    const receivedCursor = kind === "raster" ? cursor : visibleVectorCursor;
    const path = kind === "raster" ? "horizontal_sawtooth" : vectorScanPath;
    const parallelRegions = kind === "raster" ? rasterParallelROIs : vectorParallelROIs;
    const scanROI = kind === "raster" ? rasterROI : vectorROI;
    const regions = parallelRegions?.length ? parallelRegions : [scanROI];
    const regionCount = regions.length;
    const running = phase === "running";
    let animationFrame = 0;
    const draw = (now: number) => {
      // Chunks commonly end on whole rows. Animate the visual indicator within
      // the active sweep; this is not a per-pixel hardware position report.
      const sweepStart = Math.floor(Math.max(0, Math.ceil(receivedCursor / regionCount) - 1) / edge) * edge;
      const indicatorCursor = running
        ? (sweepStart + Math.floor(((now % 800) / 800) * edge) + 1) * regionCount
        : receivedCursor;
      paintVectorScanOrderOverlay(canvas, edge, indicatorCursor, path, regions);
      orientCanvas(canvas, streamTransforms);
      if (running) animationFrame = requestAnimationFrame(draw);
    };
    draw(performance.now());
    return () => cancelAnimationFrame(animationFrame);
  }, [revision, showScanPath, kind, resolution, cursor, vectorEdge, vectorScanPath, visibleVectorCursor, streamTransforms, phase, rasterROI, rasterParallelROIs, vectorROI, vectorParallelROIs]);

  const phaseKey = PHASE_KEYS[phase];
  const kindKey = KIND_KEYS[kind];
  const phaseLabel = phaseKey ? t(phaseKey) : phase;
  const kindLabel = kindKey ? t(kindKey) : kind;
  const contextTargetId = contextMenu?.annotationId ?? selectedAnnotationId;

  function nextAnnotationId(): string {
    annotationSeqRef.current += 1;
    return `annotation-${annotationSeqRef.current}`;
  }

  function getSelectedPaneFrame(): HTMLDivElement | null {
    const pane = selectedPaneRef.current;
    if (pane === scanTargetPaneRef.current) return frameRef.current;
    return archivedPaneFramesRef.current.get(pane) ?? null;
  }

  function selectPane(pane: number) {
    if (pane === selectedPaneRef.current) return;
    selectedPaneRef.current = pane;
    setSelectedPane(pane);
    if (kind === "raster" || kind === "vector") onSelectedPaneChange?.(kind, pane);
    setSelectedAnnotationId(null);
    setDraftShape(null);
    setCommentDraft(null);
    setContextMenu(null);
  }

  function toRelativePoint(clientX: number, clientY: number): { x: number; y: number } | null {
    const frame = getSelectedPaneFrame();
    if (!frame) return null;
    const rect = frame.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: Math.min(1, Math.max(0, (clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (clientY - rect.top) / rect.height)),
    };
  }

  function openContextMenu(
    event: {
      preventDefault: () => void;
      stopPropagation: () => void;
      clientX: number;
      clientY: number;
    },
    annotationId: string | null
  ) {
    event.preventDefault();
    event.stopPropagation();
    setSelectedAnnotationId(annotationId);
    const frame = getSelectedPaneFrame();
    if (!frame) return;
    const rect = frame.getBoundingClientRect();
    setContextMenu({
      x: Math.min(rect.width - 8, Math.max(8, event.clientX - rect.left)),
      y: Math.min(rect.height - 8, Math.max(8, event.clientY - rect.top)),
      annotationId,
    });
  }

  function sampleTargetGrayPixel(clientX: number, clientY: number) {
    const frame = frameRef.current;
    if (!frame) return null;
    const source = Array.from(frame.querySelectorAll<HTMLCanvasElement | HTMLImageElement>("canvas, img"))
      .find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 &&
          clientX >= rect.left && clientX <= rect.right &&
          clientY >= rect.top && clientY <= rect.bottom;
      });
    if (!source) return null;
    const rect = source.getBoundingClientRect();
    const width = source instanceof HTMLCanvasElement ? source.width : source.naturalWidth;
    const height = source instanceof HTMLCanvasElement ? source.height : source.naturalHeight;
    if (width <= 0 || height <= 0) return null;
    const x = Math.max(0, Math.min(width - 1, Math.floor(((clientX - rect.left) / rect.width) * width)));
    const y = Math.max(0, Math.min(height - 1, Math.floor(((clientY - rect.top) / rect.height) * height)));
    try {
      let pixel: Uint8ClampedArray;
      const rawImage = rawTargetImageRef.current;
      let sampleX = x;
      let sampleY = y;
      let sampleWidth = width;
      let sampleHeight = height;
      if (roi.imageKind === "file" && rawImage?.naturalWidth && rawImage.naturalHeight) {
        sampleWidth = rawImage.naturalWidth;
        sampleHeight = rawImage.naturalHeight;
        sampleX = Math.min(sampleWidth - 1, Math.floor(((clientX - rect.left) / rect.width) * sampleWidth));
        sampleY = Math.min(sampleHeight - 1, Math.floor(((clientY - rect.top) / rect.height) * sampleHeight));
        const sampler = document.createElement("canvas");
        sampler.width = sampler.height = 1;
        const context = sampler.getContext("2d", { willReadFrequently: true });
        if (!context) return null;
        context.drawImage(rawImage, sampleX, sampleY, 1, 1, 0, 0, 1, 1);
        pixel = context.getImageData(0, 0, 1, 1).data;
      } else if (source instanceof HTMLCanvasElement) {
        const context = source.getContext("2d", { willReadFrequently: true });
        if (!context) return null;
        pixel = context.getImageData(x, y, 1, 1).data;
      } else {
        const sampler = document.createElement("canvas");
        sampler.width = sampler.height = 1;
        const context = sampler.getContext("2d", { willReadFrequently: true });
        if (!context) return null;
        context.drawImage(source, x, y, 1, 1, 0, 0, 1, 1);
        pixel = context.getImageData(0, 0, 1, 1).data;
      }
      if (pixel.length < 4 || pixel[3] === 0) return null;
      return {
        value: Math.round(0.2126 * pixel[0] + 0.7152 * pixel[1] + 0.0722 * pixel[2]),
        color: `rgb(${pixel[0]}, ${pixel[1]}, ${pixel[2]})`,
        point: {
          x: Math.round((sampleX / Math.max(1, sampleWidth - 1)) * (ROI_CANVAS_EDGE - 1)),
          y: Math.round((sampleY / Math.max(1, sampleHeight - 1)) * (ROI_CANVAS_EDGE - 1)),
        },
      };
    } catch {
      return null;
    }
  }

  function handleTargetGrayPointerMove(event: React.PointerEvent<HTMLElement>) {
    if (grayPickPrompt) return;
    if (!onTargetGrayPick || event.pointerType === "touch") {
      setGrayTooltip(null);
      return;
    }
    const sample = sampleTargetGrayPixel(event.clientX, event.clientY);
    setGrayTooltip(sample
      ? { x: event.clientX, y: event.clientY, value: sample.value, color: sample.color }
      : null);
  }

  function handleTargetGrayContextMenu(event: React.MouseEvent<HTMLElement>, pointerDown = false) {
    if (event.defaultPrevented || !onTargetGrayPick || event.button !== 2) return;
    // Some browsers fire contextmenu on release. Never reopen a released hint.
    if (!pointerDown && grayPromptGestureRef.current) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const target = event.target as HTMLElement;
    if (target.closest("button, input, select, label") && !target.closest(".canvas-editor__annotation")) return;
    const sample = sampleTargetGrayPixel(event.clientX, event.clientY);
    if (!sample) return;
    if (!event.ctrlKey) {
      if (target.closest(".canvas-editor__annotation, .canvas-editor__shape, .canvas-editor__menu")) return;
      // Match the visible ROI rectangles, including their current pane layout.
      const insideROI = roi.roi_scan_enabled && Array.from(
        frameRef.current?.querySelectorAll<HTMLElement>(".scan-roi-layer__region") ?? [],
      ).some((region) => {
        const rect = region.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && event.clientX >= rect.left &&
          event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom;
      });
      if (insideROI) return;
      event.preventDefault();
      event.stopPropagation();
      if (!pointerDown) return;
      grayPromptGestureRef.current = true;
      setContextMenu(null);
      setGrayTooltip(null);
      setGrayPickPrompt({
        x: Math.max(12, Math.min(event.clientX + 12, window.innerWidth - 352)),
        y: Math.max(12, Math.min(event.clientY + 12, window.innerHeight - 112)),
      });
      return;
    }
    setGrayPickPrompt(null);
    onTargetGrayPick(sample.value, sample.point);
    setGrayTooltip({ x: event.clientX, y: event.clientY, value: sample.value, color: sample.color });
    event.preventDefault();
    event.stopPropagation();
  }

  function handleEditorSurfaceClick(event: React.MouseEvent<HTMLDivElement>) {
    const pressSurface = editorPressSurfaceRef.current;
    editorPressSurfaceRef.current = null;
    // A control click or forwarded label click is not an image-edit gesture.
    if (!editorEnabled || pressSurface !== event.currentTarget || event.target !== event.currentTarget || event.detail === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) return;
    setSelectedAnnotationId(null);
    if (activeTool !== "highlight" && activeTool !== "comment") return;
    setContextMenu(null);
    setEditorError(null);

    const point = toRelativePoint(event.clientX, event.clientY);
    if (!point) return;

    if (activeTool === "comment") {
      setCommentDraft({ x: point.x, y: point.y, text: "" });
      return;
    }

    const annotationId = nextAnnotationId();
    setAnnotations((current) => [
      ...current,
      {
        id: annotationId,
        kind: "highlight",
        x: point.x,
        y: point.y,
        strokeColor,
        lineStyle,
        lineWidth,
      },
    ]);
    setSelectedAnnotationId(annotationId);
  }

  function handleEditorPointerDown(event: React.PointerEvent<HTMLDivElement>) {
    editorPressSurfaceRef.current = null;
    if (!editorEnabled || event.button !== 0 || event.target !== event.currentTarget) return;
    editorPressSurfaceRef.current = event.currentTarget;
    if (activeTool !== "rectangle" && activeTool !== "circle") return;
    const point = toRelativePoint(event.clientX, event.clientY);
    if (!point) return;
    setCommentDraft(null);
    setContextMenu(null);
    setEditorError(null);
    setSelectedAnnotationId(null);
    event.currentTarget.setPointerCapture(event.pointerId);
    setDraftShape({
      kind: activeTool,
      x: point.x,
      y: point.y,
      x2: point.x,
      y2: point.y,
      strokeColor,
      lineStyle,
      lineWidth,
    });
  }

  function handleEditorPointerMove(event: React.PointerEvent<HTMLDivElement>) {
    if (!draftShape) return;
    const point = toRelativePoint(event.clientX, event.clientY);
    if (!point) return;
    setDraftShape((current) =>
      current
        ? {
            ...current,
            x2: point.x,
            y2: point.y,
          }
        : current
    );
  }

  function handleEditorPointerUp(event: React.PointerEvent<HTMLDivElement>) {
    if (!draftShape) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const normalized = normalizeShape(draftShape);
    setDraftShape(null);
    if (!normalized || shapeTooSmall(normalized)) return;
    const annotationId = nextAnnotationId();
    setAnnotations((current) => [...current, { ...normalized, id: annotationId }]);
    setSelectedAnnotationId(annotationId);
  }

  function saveCommentDraft() {
    const text = commentDraft?.text.trim() ?? "";
    if (!commentDraft || !text) {
      setCommentDraft(null);
      return;
    }
    const annotationId = nextAnnotationId();
    setAnnotations((current) => [
      ...current,
      {
        id: annotationId,
        kind: "comment",
        x: commentDraft.x,
        y: commentDraft.y,
        strokeColor,
        lineStyle,
        lineWidth,
        text,
      },
    ]);
    setSelectedAnnotationId(annotationId);
    setCommentDraft(null);
    setContextMenu(null);
  }

  function undoLastAnnotation() {
    setAnnotations((current) => {
      const next = current.slice(0, -1);
      setSelectedAnnotationId(next.length ? next[next.length - 1].id : null);
      return next;
    });
    invalidateMergedFigure();
    setDraftShape(null);
    setCommentDraft(null);
    setContextMenu(null);
  }

  function removeAnnotation(annotationId: string | null) {
    if (!annotationId) return;
    setAnnotations((current) => current.filter((annotation) => annotation.id !== annotationId));
    setSelectedAnnotationId((current) => (current === annotationId ? null : current));
    invalidateMergedFigure();
    setDraftShape(null);
    setCommentDraft(null);
    setContextMenu(null);
  }

  async function mergeAnnotationsIntoImage() {
    if (!annotations.length) return;
    const mergePane = selectedPane;
    const archivedImageUrl = mergePane !== scanTargetPane ? imageSlots[mergePane] ?? null : null;
    setMergeBusy(true);
    try {
      const sourceCanvas = canvasRef.current;
      const exportCanvas = document.createElement("canvas");
      const ctx = exportCanvas.getContext("2d");
      if (!ctx) throw new Error(t("canvas.editor.merge.error"));

      // Low-resolution scans are enlarged by an integer factor (no smoothing,
      // pixels stay crisp blocks) so annotation labels and the parameter chip
      // stay proportionate instead of covering the whole image.
      const drawScaled = (source: CanvasImageSource, w: number, h: number) => {
        const scale = exportScaleFactor(w, h);
        exportCanvas.width = w * scale;
        exportCanvas.height = h * scale;
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(source, 0, 0, exportCanvas.width, exportCanvas.height);
      };
      if (archivedImageUrl || displayedFigureUrl) {
        const image = await loadImage(archivedImageUrl ?? displayedFigureUrl!);
        drawScaled(image, image.naturalWidth || image.width, image.naturalHeight || image.height);
      } else if (sourceCanvas) {
        drawScaled(sourceCanvas, sourceCanvas.width, sourceCanvas.height);
      } else {
        throw new Error(t("canvas.editor.merge.error"));
      }

      drawCanvasAnnotations(ctx, annotations, exportCanvas.width, exportCanvas.height);
      // Burn the scan-parameter chip into the merged PNG so the file carries
      // the settings the scan ran with. A source that is already a merged
      // figure has the chip in its pixels (and no params registered for an
      // archived merged URL), so it is never stamped twice.
      const paramItems = archivedImageUrl
        ? archivedScanParams.get(archivedImageUrl) ?? null
        : mergedFigureUrl
          ? null
          : liveScanParamItems;
      if (paramItems?.length) {
        drawScanParamChip(
          ctx,
          paramItems,
          (key) => t(key as TranslationKey),
          exportCanvas.width,
          exportCanvas.height,
        );
      }
      const mergedUrl = exportCanvas.toDataURL("image/png");
      rememberImageExtent(mergedUrl, archivedImageUrl ? archivedImageExtents.get(archivedImageUrl) ?? null : imageExtent);
      if (archivedImageUrl && (kind === "raster" || kind === "vector")) {
        // The chip is now part of the merged pixels; do not register it for
        // the merged URL or the overlay would be drawn on top of it again.
        onPaneImageChange?.(kind, mergePane, mergedUrl);
      } else {
        setMergedFigureUrl(mergedUrl);
      }
      setAnnotations([]);
      setCommentDraft(null);
      setContextMenu(null);
      setEditorError(null);
      // Close the in-app confirmation before asynchronous upload/download work
      // can open a browser-owned Save dialog. The browser dialog is not part
      // of this modal's lifecycle and may be cancelled independently.
      setMergeConfirmOpen(false);
      if (!archivedImageUrl && (kind === "raster" || kind === "vector")) {
        onMergedFigureChangeRef.current?.(kind, mergedUrl);
        await uploadMergedFigure(kind, mergedUrl, mergedFigureFilename);
      }
    } catch (error: any) {
      setEditorError(error?.message ?? t("canvas.editor.merge.error"));
    } finally {
      setMergeBusy(false);
    }
  }

  const viewToggle = (
    <div className="canvas-view-toggle">
      <span className="card__title" id="render-mode-label">
        {t("canvas.view")}
        <CanvasViewHelp />
      </span>
      <div
        className="segmented"
        role="radiogroup"
        aria-labelledby="render-mode-label"
      >
        {(["decimated", "native"] as VectorRenderMode[]).map((m) => (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={renderMode === m}
            aria-pressed={renderMode === m}
            className="segmented__btn"
            title={
              m === "decimated"
                ? t("canvas.view.decimated.title", { edge: viewVectorEdge })
                : hasExactNativeStride
                ? t("canvas.view.native.title", { edge: DAC_RANGE, stride })
                : t("canvas.view.native.title.custom", {
                    edge: DAC_RANGE,
                    sourceEdge: viewVectorEdge,
                  })
            }
            onClick={() => dispatch(setVectorRenderMode(m))}
          >
            <Icon name={m === "decimated" ? "scan" : "gridSvg"} tone="accent" />
            {m === "decimated"
              ? t("canvas.view.decimated", { edge: viewVectorEdge })
              : t("canvas.view.native", { edge: DAC_RANGE })}
          </button>
        ))}
      </div>
    </div>
  );

  const toolbar = editorToolbarVisible ? (
        <div className="canvas-toolbox" role="toolbar" aria-label={t("canvas.editor.toolbar.aria")}>
          <div className="canvas-toolbox__cluster" role="radiogroup" aria-label={t("canvas.editor.toolbar.tools")}>
            {(
              [
                ["highlight", "highlightTool", "canvas.editor.tool.highlight"],
                ["comment", "commentTool", "canvas.editor.tool.comment"],
                ["rectangle", "rectangleTool", "canvas.editor.tool.rectangle"],
                ["circle", "circleTool", "canvas.editor.tool.circle"],
              ] as const
            ).map(([tool, icon, labelKey]) => (
              <button
                key={tool}
                type="button"
                role="radio"
                aria-checked={activeTool === tool}
                aria-pressed={activeTool === tool}
                className="canvas-toolbox__tool"
                title={t(labelKey)}
                onClick={() => {
                  setActiveTool(tool);
                  setSelectedAnnotationId(null);
                  setDraftShape(null);
                  setCommentDraft(null);
                  setContextMenu(null);
                }}
              >
                <Icon name={icon} tone="accent" />
              </button>
            ))}
          </div>

          <div className="canvas-toolbox__cluster">
            <label className="canvas-toolbox__field" title={t("canvas.editor.pen.color")}>
              <span>{t("canvas.editor.pen.color.short")}</span>
                <input
                  type="color"
                  value={strokeColor}
                  onChange={(event) => setStrokeColor(event.target.value)}
                />
            </label>

            <label className="canvas-toolbox__field" title={t("canvas.editor.pen.lineStyle")}>
              <span>{t("canvas.editor.pen.lineStyle.short")}</span>
                <select
                  className="input canvas-toolbox__select"
                  value={lineStyle}
                  onChange={(event) => setLineStyle(event.target.value as LineStyle)}
                >
                <option value="solid">{t("canvas.editor.pen.lineStyle.solid")}</option>
                <option value="dashed">{t("canvas.editor.pen.lineStyle.dashed")}</option>
                <option value="dotted">{t("canvas.editor.pen.lineStyle.dotted")}</option>
              </select>
            </label>

            <label className="canvas-toolbox__field" title={t("canvas.editor.pen.width")}>
              <span>{t("canvas.editor.pen.width.short")}</span>
                <select
                  className="input canvas-toolbox__select"
                  value={String(lineWidth)}
                  onChange={(event) => setLineWidth(Number(event.target.value))}
                >
                {[0.5, 1, 2, 3, 4, 6, 8].map((width) => (
                  <option key={width} value={width}>
                    {width}px
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="canvas-toolbox__cluster">
              <button
                type="button"
                className={`canvas-toolbox__action${annotations.length > 0 && annotations !== acknowledgedAnnotationsByPane[selectedPane] && !mergeConfirmOpen ? " canvas-toolbox__action--pending" : ""}`}
              disabled={!annotations.length}
                title={t("canvas.editor.merge")}
                onClick={() => {
                  setAcknowledgedAnnotationsByPane((current) => ({ ...current, [selectedPane]: annotations }));
                  setMergeConfirmOpen(true);
                }}
              >
              <Icon name="save" tone="success" />
            </button>
          </div>

          <span className="canvas-toolbox__hint">
            {annotations.length > 0
              ? t("canvas.editor.pending", { count: annotations.length })
              : mergedFigureUrl
              ? t("canvas.editor.mergedReady")
              : activeTool === "comment"
              ? t("canvas.editor.instructions.comment")
              : activeTool === "rectangle"
              ? t("canvas.editor.instructions.rectangle")
              : activeTool === "circle"
              ? t("canvas.editor.instructions.circle")
              : t("canvas.editor.instructions.highlight")}
          </span>
        </div>
      ) : null;

  const recyclePaneButton = (pane: number) => (
    <button
      type="button"
      className="btn btn--ghost image-panel-grid__recycle"
      aria-label={t("canvas.layout.recycle", { number: pane + 1 })}
      title={t("canvas.layout.recycle", { number: pane + 1 })}
      disabled={phase === "running" || phase === "stopping"}
      onClick={(event) => {
        event.stopPropagation();
        if (kind !== "raster" && kind !== "vector") return;
        setAnnotationsByPane((current) => ({ ...current, [pane]: [] }));
        setAcknowledgedAnnotationsByPane((current) => ({ ...current, [pane]: [] }));
        setSelectedAnnotationId(null);
        setDraftShape(null);
        setCommentDraft(null);
        setContextMenu(null);
        editorPressSurfaceRef.current = null;
        paneTransforms[pane] = configuredStreamTransforms;
        if (pane === scanTargetPane) {
          setMergedFigureUrl(null);
          setMergedFigureFilename(null);
        }
        onPaneRecycle?.(kind, pane);
      }}
    >
      <Icon name="x" />
    </button>
  );

  const archivedEditorLayer = selectedPaneHasImage && editorEnabled ? (
    <div
      className="canvas-editor-layer"
      data-tool={activeTool}
      onPointerDown={handleEditorPointerDown}
      onPointerMove={handleEditorPointerMove}
      onPointerUp={handleEditorPointerUp}
      onPointerCancel={() => { editorPressSurfaceRef.current = null; setDraftShape(null); }}
      onClick={handleEditorSurfaceClick}
    >
      {annotations.map((annotation, index) => annotation.kind === "rectangle" || annotation.kind === "circle" ? (
        <div
          key={annotation.id}
          role="button"
          tabIndex={0}
          className={`canvas-editor__shape canvas-editor__shape--${annotation.kind}`}
          data-selected={selectedAnnotationId === annotation.id ? "true" : "false"}
          style={shapeStyle(annotation)}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); setSelectedAnnotationId(annotation.id); }}
          onContextMenu={(event) => openContextMenu(event, annotation.id)}
        />
      ) : (
        <button
          key={annotation.id}
          type="button"
          className={`canvas-editor__annotation canvas-editor__annotation--${annotation.kind}`}
          data-selected={selectedAnnotationId === annotation.id ? "true" : "false"}
          style={{ left: `${annotation.x * 100}%`, top: `${annotation.y * 100}%` }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => { event.stopPropagation(); setSelectedAnnotationId(annotation.id); }}
          onContextMenu={(event) => openContextMenu(event, annotation.id)}
          title={annotation.kind === "comment" ? annotation.text : t("canvas.editor.tool.highlight")}
        >
          <span className="canvas-editor__annotation-index" style={{ borderColor: annotation.strokeColor, background: alphaColor(annotation.strokeColor, annotation.kind === "comment" ? 0.92 : 0.24) }}>
            {index + 1}
          </span>
          {annotation.kind === "comment" && annotation.text && <span className="canvas-editor__label">{annotation.text}</span>}
        </button>
      ))}
      {draftShape && <div className={`canvas-editor__shape canvas-editor__shape--${draftShape.kind} canvas-editor__shape--draft`} style={shapeStyle(draftShape)} />}
      {commentDraft && (
        <form className="canvas-editor__draft" style={{ left: `${commentDraft.x * 100}%`, top: `${commentDraft.y * 100}%` }} onClick={(event) => event.stopPropagation()} onSubmit={(event) => { event.preventDefault(); saveCommentDraft(); }}>
          <input autoFocus className="input" value={commentDraft.text} placeholder={t("canvas.editor.comment.placeholder")} onChange={(event) => setCommentDraft((current) => current ? { ...current, text: event.target.value } : current)} />
          <div className="button-row">
            <button type="submit" className="btn btn--ghost">{t("canvas.editor.comment.save")}</button>
            <button type="button" className="btn btn--cancel" onClick={() => setCommentDraft(null)}>{t("canvas.editor.comment.cancel")}</button>
          </div>
        </form>
      )}
      {contextMenu && (
        <div className="canvas-editor__menu" style={{ left: contextMenu.x, top: contextMenu.y }} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => event.stopPropagation()}>
          <button type="button" className="canvas-editor__menu-item" disabled={!annotations.length} onClick={undoLastAnnotation}>{t("canvas.editor.context.undo")}</button>
          <button type="button" className="canvas-editor__menu-item" disabled={!contextTargetId} onClick={() => removeAnnotation(contextTargetId)}>{t("canvas.editor.context.remove")}</button>
          <button type="button" className="canvas-editor__menu-item" disabled={!annotations.length} onClick={() => { setAnnotations([]); setSelectedAnnotationId(null); setDraftShape(null); setCommentDraft(null); setContextMenu(null); }}>{t("canvas.editor.context.clear")}</button>
        </div>
      )}
    </div>
  ) : null;

  return (
    <div className="image-canvas-panel">
      {workspaceActive && !showModeToggle && editorToolbarVisible && (toolbarHost && toolbar ? createPortal(<>{toolbar}</>, toolbarHost) : toolbar)}

      {workspaceActive && mergeConfirmOpen && createPortal(
        <div className="modal-backdrop canvas-merge-confirm__backdrop" role="presentation">
          <div
            className="modal canvas-merge-confirm"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="canvas-merge-confirm-title"
            aria-describedby="canvas-merge-confirm-message"
          >
            <div className="modal__header">
              <div id="canvas-merge-confirm-title" className="modal__title">
                {t("canvas.editor.merge.confirm.title")}
              </div>
              <button
                type="button"
                className="modal__close"
                disabled={mergeBusy}
                onClick={() => setMergeConfirmOpen(false)}
                aria-label={t("help.close")}
              >
                <Icon name="x" />
              </button>
            </div>
            <div id="canvas-merge-confirm-message" className="modal__body canvas-merge-confirm__body">
              {t("canvas.editor.merge.confirm", { count: annotations.length })}
            </div>
            <div className="settings-footer">
              <div className="settings-footer__row">
                <span
                  className="scan-busy"
                  data-visible={mergeBusy ? "true" : "false"}
                  aria-hidden={!mergeBusy}
                >
                  <LoadingSpinner inline size={20} ariaLabel={t("canvas.editor.merge.uploading")} />
                </span>
                <span className="spacer" />
                <button
                  type="button"
                  className="btn btn--cancel"
                  disabled={mergeBusy}
                  onClick={() => setMergeConfirmOpen(false)}
                >
                  {t("settings.confirm.cancel")}
                </button>
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={mergeBusy}
                  onClick={() => void mergeAnnotationsIntoImage()}
                >
                  <Icon name="save" />
                  {mergeBusy
                    ? t("canvas.editor.merge.uploading")
                    : t("canvas.editor.merge.confirm.yes")}
                </button>
              </div>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {workspaceActive && showModeToggle && viewToggleHost && createPortal(viewToggle, viewToggleHost)}
      {showModeToggle && (
        <div className="row canvas-view-row" style={{ marginBottom: 10, gap: 8, flexWrap: "wrap" }}>
          {!viewToggleHost && viewToggle}
          <span className="canvas-view-row__editor-inline">
            {viewVectorEdge === DAC_RANGE && (
              <span className="muted canvas-view-row__stride-note">
                {t("canvas.view.identical")}
              </span>
            )}
            {toolbar}
          </span>
        </div>
      )}

      <ImagePanelGrid id="image-panel-grid" layout={imageLayout}>
      {Array.from({ length: imageLayout }, (_, index) => index)
        .filter((index) => index !== scanTargetPane)
        .map((index) => {
        const imageUrl = imageSlots[index] ?? null;
        return (
          <div
            className="image-panel-grid__tile"
            data-selected={selectedPane === index ? "true" : "false"}
            key={`history-${index}`}
            data-pane={index}
            onClick={() => selectPane(index)}
          >
            <div className="image-panel-grid__label">
              <span>{t("canvas.layout.previous", { number: index + 1 })}</span>
              {showCalibratedAxes && <label className="checkbox vacuum-switch app-switch image-panel-grid__grid-toggle" onClick={(event) => event.stopPropagation()}>
                <input type="checkbox" checked={paneGridVisibility[index]} onChange={(event) => setPaneGrid(index, event.target.checked)} />
                <span className="vacuum-switch__track"><span className="vacuum-switch__thumb" /></span>
                {t("roi.showGrid")}
              </label>}
              {recyclePaneButton(index)}
            </div>
            {imageUrl ? (
              <ArchivedScanDisplay
                key={imageUrl}
                kind={kind}
                imageUrl={imageUrl}
                alt={t("canvas.layout.previous", { number: index + 1 })}
                roi={roi}
                showGrid={paneGridVisibility[index]}
                showAxes={showCalibratedAxes}
                transforms={paneTransforms[index]}
                t={t}
                onFrameRef={(node) => {
                  if (node) archivedPaneFramesRef.current.set(index, node);
                  else archivedPaneFramesRef.current.delete(index);
                }}
                editorLayer={
                  selectedPane === index
                    ? archivedEditorLayer
                    : <ArchivedAnnotationPreview annotations={annotationsByPane[index] ?? []} t={t} />
                }
              />
            ) : (
              <div className="canvas-stage image-panel-grid__archived-stage">
                <div className="canvas-frame image-panel-grid__empty">
                  {t("canvas.layout.empty", { number: index + 1 })}
                  {showCalibratedAxes && <LiveAxisOverlay roi={roi} showGrid={paneGridVisibility[index]} t={t} transforms={paneTransforms[index]} />}
                </div>
                <LevelWedge histogram={null} levels={{ low: 0, high: 0xfffc }} auto onChange={() => undefined} onAuto={() => undefined} disabled />
              </div>
            )}
          </div>
        );
      })}
      <div
        className={`image-panel-grid__target${imageLayout === 1 ? " image-panel-grid__target--single" : " image-panel-grid__target--active"}`}
        data-selected={selectedPane === scanTargetPane ? "true" : "false"}
        data-pane={scanTargetPane}
        onClick={() => selectPane(scanTargetPane)}
        onPointerMove={handleTargetGrayPointerMove}
        onPointerLeave={() => setGrayTooltip(null)}
        onPointerDownCapture={(event) => {
          if (event.button !== 2) return;
          grayPromptGestureRef.current = false;
          if (!event.ctrlKey) handleTargetGrayContextMenu(event, true);
        }}
        onContextMenuCapture={(event) => handleTargetGrayContextMenu(event)}
      >
        {imageLayout > 1 && <div className="image-panel-grid__label">
          <span />
          {showCalibratedAxes && <label className="checkbox vacuum-switch app-switch image-panel-grid__grid-toggle" onClick={(event) => event.stopPropagation()}>
            <input type="checkbox" checked={paneGridVisibility[scanTargetPane]} onChange={(event) => setPaneGrid(scanTargetPane, event.target.checked)} />
            <span className="vacuum-switch__track"><span className="vacuum-switch__thumb" /></span>
            {t("roi.showGrid")}
          </label>}
          {recyclePaneButton(scanTargetPane)}
        </div>}
          {singlePaneImage ? (
            <ArchivedScanDisplay
              kind={kind}
              imageUrl={singlePaneImage}
              transforms={paneTransforms[singlePaneSourceIndex]}
              alt={kindLabel}
              roi={roi}
              showGrid={paneGridVisibility[singlePaneSourceIndex]}
              showAxes={showCalibratedAxes}
              t={t}
              onFrameRef={(node) => { frameRef.current = node; }}
              editorLayer={
                kind === "raster" || kind === "vector"
                  ? <>
                      {(targetRunRunning || targetProgressVisible) && (
                        <canvas ref={targetProgressCanvasRef} className="canvas-target-progress" aria-hidden="true" />
                      )}
                      <ExposureLatticeOverlay transforms={streamTransforms} />
                      {workspaceActive && kind === "vector" && <ExposureViewCanvasOverlay transforms={streamTransforms} />}
                      <ScanRegionOverlay disabled={!streamRestarting && (phase === "stopping" || (phase === "running" && !infiniteActive))} />
                      {onTargetGrayPick && selectedTargetGrayPoint && (
                        <span
                          className="roi-target-gray-mark image-target-gray-mark"
                          style={{
                            left: `${((selectedTargetGrayPoint.x + 0.5) / ROI_CANVAS_EDGE) * 100}%`,
                            top: `${((selectedTargetGrayPoint.y + 0.5) / ROI_CANVAS_EDGE) * 100}%`,
                          }}
                          title={selectedTargetGray === null ? undefined : t("roi.targetGray.tooltip", { value: selectedTargetGray })}
                          aria-hidden="true"
                        />
                      )}
                    </>
                  : null
              }
            />
          ) : (
          <div className={`canvas-stage${targetParked ? " canvas-stage--parked" : ""}`}>
      <div
        ref={frameRef}
        className="canvas-frame"
        onContextMenu={(event) => {
          handleTargetGrayContextMenu(event);
          if (event.defaultPrevented) return;
          if (editorEnabled && selectedPane === scanTargetPane) openContextMenu(event, null);
        }}
      >
          <canvas
            ref={canvasRef}
            width={nativeEdge}
            height={nativeEdge}
            onDragStart={(e) => e.preventDefault()}
            style={{
              display: displayedFigureUrl ? "none" : undefined,
            }}
          />
          {(targetRunRunning || targetProgressVisible) && !targetParked && (
            <canvas ref={targetProgressCanvasRef} className="canvas-target-progress" aria-hidden="true" />
          )}
          {showCalibratedAxes && <LiveAxisOverlay roi={roi} showGrid={paneGridVisibility[scanTargetPane]} t={t} ignoreTransforms={ignoreTransforms} transforms={streamTransforms} />}
          {(kind === "raster" || kind === "vector") && (
            <ScanRegionOverlay disabled={!streamRestarting && (phase === "stopping" || (phase === "running" && !infiniteActive))} />
          )}
          {!targetParked && <ExposureLatticeOverlay transforms={streamTransforms} />}
          {!targetParked && workspaceActive && kind === "vector" && <ExposureViewCanvasOverlay transforms={streamTransforms} />}
          {liveScanParamItems && !mergedFigureUrl && <ScanParamChip items={liveScanParamItems} t={t} />}
          {!targetParked && hasRenderedCanvasImage && <ImageScaleChip extent={imageExtent} rotate90={streamTransforms.rotate90} zoom={roi.scan_zoom} />}
          {displayedFigureUrl && (
            <img
              className="server-figure"
              src={displayedFigureUrl}
              alt={t("canvas.serverFigure.alt", { kind: kindLabel })}
              draggable={false}
              onDragStart={(e) => e.preventDefault()}
            />
          )}
          {showScanPath && !targetParked && (
            <canvas
              ref={scanPathCanvasRef}
              className="canvas-scan-path-overlay"
              width={Math.min(256, Math.max(1, vectorEdge))}
              height={Math.min(256, Math.max(1, vectorEdge))}
              aria-label={t("vector.displayScanPath")}
            />
          )}
          {!targetParked && onTargetGrayPick && selectedTargetGrayPoint && (
            <span
              className="roi-target-gray-mark image-target-gray-mark"
              style={{
                left: `${((selectedTargetGrayPoint.x + 0.5) / ROI_CANVAS_EDGE) * 100}%`,
                top: `${((selectedTargetGrayPoint.y + 0.5) / ROI_CANVAS_EDGE) * 100}%`,
              }}
              title={selectedTargetGray === null ? undefined : t("roi.targetGray.tooltip", { value: selectedTargetGray })}
              aria-hidden="true"
            />
          )}
          <TextureMeasurements t={t} frameRef={frameRef} edge={nativeEdge} extent={imageExtent}
            rotate90={streamTransforms.rotate90} enabled={!targetParked && hasRenderedCanvasImage} />
          {editorEnabled && selectedPane === scanTargetPane && (
            <div
              className="canvas-editor-layer"
              data-tool={activeTool}
              onPointerDown={handleEditorPointerDown}
              onPointerMove={handleEditorPointerMove}
              onPointerUp={handleEditorPointerUp}
              onPointerCancel={() => { editorPressSurfaceRef.current = null; setDraftShape(null); }}
              onClick={handleEditorSurfaceClick}
            >
              {annotations.map((annotation, index) => (
                annotation.kind === "rectangle" || annotation.kind === "circle" ? (
                  <div
                    key={annotation.id}
                    role="button"
                    tabIndex={0}
                    className={`canvas-editor__shape canvas-editor__shape--${annotation.kind}`}
                    data-selected={selectedAnnotationId === annotation.id ? "true" : "false"}
                    style={shapeStyle(annotation)}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      setSelectedAnnotationId(annotation.id);
                      setContextMenu(null);
                    }}
                    onContextMenu={(event) => openContextMenu(event, annotation.id)}
                    title={t(
                      annotation.kind === "rectangle"
                        ? "canvas.editor.tool.rectangle"
                        : "canvas.editor.tool.circle"
                    )}
                  />
                ) : (
                  <button
                    key={annotation.id}
                    type="button"
                    className={`canvas-editor__annotation canvas-editor__annotation--${annotation.kind}`}
                    data-selected={selectedAnnotationId === annotation.id ? "true" : "false"}
                    style={{
                      left: `${annotation.x * 100}%`,
                      top: `${annotation.y * 100}%`,
                    }}
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={(event) => {
                      event.stopPropagation();
                      setSelectedAnnotationId(annotation.id);
                      setContextMenu(null);
                    }}
                    onContextMenu={(event) => openContextMenu(event, annotation.id)}
                    title={
                      annotation.kind === "comment"
                        ? annotation.text
                        : t("canvas.editor.tool.highlight")
                    }
                  >
                    <span
                      className="canvas-editor__annotation-index"
                      style={{
                        borderColor: annotation.strokeColor,
                        background: alphaColor(annotation.strokeColor, annotation.kind === "comment" ? 0.92 : 0.24),
                      }}
                    >
                      {index + 1}
                    </span>
                    {annotation.kind === "comment" && annotation.text && (
                      <span className="canvas-editor__label">{annotation.text}</span>
                    )}
                  </button>
                )
              ))}

              {draftShape && (
                <div
                  className={`canvas-editor__shape canvas-editor__shape--${draftShape.kind} canvas-editor__shape--draft`}
                  style={shapeStyle(draftShape)}
                />
              )}

              {commentDraft && (
                <form
                  className="canvas-editor__draft"
                  style={{
                    left: `${commentDraft.x * 100}%`,
                    top: `${commentDraft.y * 100}%`,
                  }}
                  onClick={(event) => event.stopPropagation()}
                  onSubmit={(event) => {
                    event.preventDefault();
                    saveCommentDraft();
                  }}
                >
                  <input
                    autoFocus
                    className="input"
                    value={commentDraft.text}
                    placeholder={t("canvas.editor.comment.placeholder")}
                    onChange={(event) =>
                      setCommentDraft((current) =>
                        current ? { ...current, text: event.target.value } : current
                      )
                    }
                  />
                  <div className="button-row">
                    <button type="submit" className="btn btn--ghost">
                      {t("canvas.editor.comment.save")}
                    </button>
                    <button
                      type="button"
                      className="btn btn--cancel"
                      onClick={() => setCommentDraft(null)}
                    >
                      {t("canvas.editor.comment.cancel")}
                    </button>
                  </div>
                </form>
              )}

              {contextMenu && (
                <div
                  className="canvas-editor__menu"
                  style={{ left: contextMenu.x, top: contextMenu.y }}
                  onPointerDown={(event) => {
                    event.stopPropagation();
                  }}
                  onMouseDown={(event) => {
                    event.stopPropagation();
                  }}
                  onClick={(event) => {
                    event.stopPropagation();
                  }}
                >
                  <button
                    type="button"
                    className="canvas-editor__menu-item"
                    disabled={!annotations.length}
                    onPointerDown={(event) => {
                      event.stopPropagation();
                    }}
                    onMouseDown={(event) => {
                      event.stopPropagation();
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      undoLastAnnotation();
                    }}
                  >
                    {t("canvas.editor.context.undo")}
                  </button>
                  <button
                    type="button"
                    className="canvas-editor__menu-item"
                    disabled={!contextTargetId}
                    onPointerDown={(event) => {
                      event.stopPropagation();
                    }}
                    onMouseDown={(event) => {
                      event.stopPropagation();
                    }}
                    onClick={(event) => {
                      event.stopPropagation();
                      removeAnnotation(contextTargetId);
                    }}
                  >
                    {t("canvas.editor.context.remove")}
                  </button>
                  <button
                    type="button"
                    className="canvas-editor__menu-item"
                    disabled={!annotations.length}
                    onPointerDown={(event) => {
                      event.stopPropagation();
                    }}
                    onMouseDown={(event) => {
                      event.stopPropagation();
                    }}
                    onClick={() => {
                      setAnnotations([]);
                      setSelectedAnnotationId(null);
                      invalidateMergedFigure();
                      setDraftShape(null);
                      setCommentDraft(null);
                      setContextMenu(null);
                    }}
                  >
                    {t("canvas.editor.context.clear")}
                  </button>
                </div>
              )}
            </div>
          )}
      </div>
      <LevelWedge
        histogram={targetParked ? null : stats.histogram ?? null}
        levels={targetParked ? { low: 0, high: 0xfffc } : { low: stats.low ?? 0, high: stats.high ?? 0xfffc }}
        auto={targetParked || levelSetting.mode === "auto"}
        onChange={handleWedgeChange}
        onAuto={handleWedgeAuto}
        sharpness={sharpness} onSharpnessChange={setSharpness}
        disabled={targetParked || !stats.histogram || stats.histogram.total <= 0 || Boolean(displayedFigureUrl)}
      />
          </div>
          )}
      </div>
      </ImagePanelGrid>

      {showServerFigure && !serverFigureUrl && !mergedFigureUrl && (
        <div className="muted" style={{ fontSize: 11, marginTop: 6 }}>
          {serverFigureBusy
            ? t("canvas.serverFigure.rendering")
            : serverFigureError
            ? t("canvas.serverFigure.unavailable", { detail: serverFigureError })
            : t("canvas.serverFigure.livePreview")}
        </div>
      )}
      {workspaceActive && grayPickPrompt && createPortal(
        <div className="roi-gray-tooltip image-target-gray-prompt" role="status" style={{ left: grayPickPrompt.x, top: grayPickPrompt.y }}>
          {t("roi.targetGray.gesturePrompt")}
        </div>,
        document.body,
      )}
      {workspaceActive && grayTooltip && !grayPickPrompt && createPortal(
        <div
          className="roi-gray-tooltip image-target-gray-tooltip"
          style={{ left: grayTooltip.x, top: grayTooltip.y }}
          role="tooltip"
        >
          <span className="roi-gray-tooltip__swatch" style={{ background: grayTooltip.color }} />
          {t("roi.targetGray.tooltip", { value: grayTooltip.value })}
        </div>,
        document.body,
      )}
      {editorError && (
        <div style={{ color: "var(--c-danger)", fontSize: 11, marginTop: 6 }}>
          {editorError}
        </div>
      )}

      {!targetParked && <>
      <div className="progress" style={{ marginTop: 10 }}>
        <span style={{ width: `${pct}%` }} />
      </div>

      <ExposureLatticeMessage />
      <div className="canvas-meta">
        <span>
          {t("canvas.meta.phase")} <b>{phaseLabel}</b>
        </span>
        <span>
          {t("canvas.meta.chunks")} <b>{fmt(chunksReceived)}</b>
        </span>
        <span>
          {t("canvas.meta.bytes")} <b>{fmt(bytesReceived)}</b>
        </span>
        <span>
          {t("canvas.meta.resolution")} <b>{fmt(nativeEdge)}×{fmt(nativeEdge)}</b>
        </span>
        {kind === "raster" ? (
          <>
            <span>
              {t("canvas.meta.pixels")}{" "}
              <b>
                {fmt(cursor)} / {fmt(totalRasterPx)}
              </b>
            </span>
          </>
        ) : (
          <>
            <span>
              {t("canvas.meta.samples")}{" "}
              <b>
                {fmt(visibleVectorCursor)}
                {totalVectorSamples > 0
                  ? ` / ${fmt(totalVectorSamples)}`
                  : ""}
              </b>
            </span>
            <span className="muted" style={{ fontSize: 11 }}>
              {/* vectorPattern is "default" / "custom" — pull the
                  matching translated noun. */}
              {vectorPattern === "default"
                ? t("vector.pattern.default")
                : t("vector.pattern.custom")}
              {vectorPattern === "default" && ` ${vectorEdge}×${vectorEdge}`}
            </span>
          </>
        )}
        <span title={t("canvas.meta.roi.title")}>
          {t("canvas.meta.roi")}{" "}
          <b>
            {formatPoint(activeRegion.x_start, activeRegion.y_start, roi.scale_unit)} →{" "}
            {formatPoint(activeRegion.x_end, activeRegion.y_end, roi.scale_unit)}
            {pixelSize && ` · ${t("canvas.meta.pixelSize")} ${formatPixelSize(pixelSize)}`}
          </b>
        </span>
        {current && (
          <span title={t("canvas.meta.beam.title")}>
            {t("canvas.meta.beam")} <b>{formatPoint(current.x, current.y, roi.scale_unit)}</b>
            {pixelSize && <b>{` · ${t("canvas.meta.pixelSize")} ${formatPixelSize(pixelSize)}`}</b>}
          </span>
        )}
        {current && (
          <span title={t("canvas.meta.adcNow.title")}>
            {t("canvas.meta.adcNow")} <b>{current.adc}</b>
          </span>
        )}
        {stats.populated > 0 && (
          <span title={t("canvas.meta.adcRange.title")}>
            {t("canvas.meta.adcRange")} <b>{stats.min}..{stats.max}</b>
          </span>
        )}
        {(kind === "raster" || kind === "vector") && <EightPoleRuntimeInfo />}
      </div>
      {(kind === "raster" || kind === "vector") && <EightPoleVoltageDetails />}
      </>}
    </div>
  );
}

/* -------- scan metadata helpers --------------------------------------- *
 *
 * Everything below is pure math / canvas rendering — no user-visible
 * strings, no Redux access. Copied verbatim from the original. The
 * paint functions operate on raw buffers and would only need
 * translation if we ever surface their internal warnings/diagnostics,
 * which we don't.
 * --------------------------------------------------------------------- */

interface CurrentBeamArgs {
  kind: ScanKind;
  roi: ROIState;
  region: ROIRequest;
  rasterFrame: Uint16Array;
  rasterResolution: number;
  rasterCursor: number;
  vectorImage: Uint16Array;
  vectorEdge: number;
  vectorCursor: number;
  vectorPattern: "default" | "custom";
  vectorScanPath: VectorScanPath;
  vectorCustomPoints: Float32Array | null;
  vectorCustomRenderPoints: Float32Array | null;
}

interface CurrentBeamPosition {
  x: number;
  y: number;
  adc: number;
}

function clearCanvas(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
}


function activeROIRegion(roi: ROIState): ROIRequest {
  const regions = effectiveScanRegions(roi.roi_scan_enabled ? roi.scan_regions : [], roi.scan_zoom, roi);
  return regions[roi.active_scan_region ?? 0] ?? regions[0] ?? {
    x_start: roi.x_origin,
    x_end: roi.x_end,
    y_start: roi.y_origin,
    y_end: roi.y_end,
  };
}

function currentBeamPosition(args: CurrentBeamArgs): CurrentBeamPosition | null {
  if (args.kind === "raster") {
    if (args.rasterCursor <= 0 || args.rasterResolution <= 0) return null;
    const idx = Math.min(args.rasterCursor, args.rasterFrame.length) - 1;
    const col = idx % args.rasterResolution;
    const row = Math.floor(idx / args.rasterResolution);
    return {
      ...mapIndexToRegion(col, row, args.rasterResolution, args.region),
      adc: args.rasterFrame[idx] ?? 0,
    };
  }

  if (args.vectorCursor <= 0 || args.vectorEdge <= 0) return null;
  const idx = args.vectorCursor - 1;
  if (args.vectorPattern === "custom" && args.vectorCustomPoints) {
    const pointCount = args.vectorCustomPoints.length / 2;
    if (idx >= pointCount) return null;
    const x = args.vectorCustomPoints[2 * idx] | 0;
    const y = args.vectorCustomPoints[2 * idx + 1] | 0;
    const renderCol = args.vectorCustomRenderPoints?.[2 * idx] ?? x;
    const renderRow = args.vectorCustomRenderPoints?.[2 * idx + 1] ?? y;
    const safeCol = Math.max(0, Math.min(args.vectorEdge - 1, renderCol | 0));
    const safeRow = Math.max(0, Math.min(args.vectorEdge - 1, renderRow | 0));
    return {
      x,
      y,
      adc: args.vectorImage[safeRow * args.vectorEdge + safeCol] ?? 0,
    };
  }

  const pixel = vectorScanSamplePixel(idx, args.vectorEdge, args.vectorScanPath);
  if (!pixel) return null;
  return {
    ...mapIndexToRegion(pixel.x, pixel.y, args.vectorEdge, args.region),
    adc: args.vectorImage[pixel.y * args.vectorEdge + pixel.x] ?? 0,
  };
}

function unitLabel(value: string) {
  switch (value) {
    case "um":
      return "μm";
    case "mm":
    case "cm":
    case "nm":
      return value;
    default:
      return value;
  }
}

function formatOneDecimal(v: number) {
  return Number.isFinite(v) ? v.toFixed(1) : "0.0";
}

function LiveAxisOverlay({
  roi,
  showGrid,
  t,
  ignoreTransforms = false,
  transforms: paneTransforms,
}: {
  roi: ROIState;
  showGrid: boolean;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  ignoreTransforms?: boolean;
  transforms?: StreamTransforms;
}) {
  const pixelSize = useAppSelector(selectGlobalPixelSize);
  const configuredTransforms = useAppSelector((s) => s.scan.streamTransforms);
  const transforms = ignoreTransforms ? NO_STREAM_TRANSFORMS : paneTransforms ?? configuredTransforms;
  const transformPoint = (x: number, y: number) => {
    if (transforms.rotate90) [x, y] = [1 - y, x];
    if (transforms.xflip) x = 1 - x;
    if (transforms.yflip) y = 1 - y;
    return { x, y };
  };
  const pct = (value: number) => `${value * 100}%`;
  const xAxisStart = transformPoint(0, 0);
  const xAxisEnd = transformPoint(1, 0);
  const yAxisStart = transformPoint(0, 0);
  const yAxisEnd = transformPoint(0, 1);
  const xAxisVertical = Math.abs(xAxisStart.x - xAxisEnd.x) < 0.5;
  const yAxisVertical = Math.abs(yAxisStart.x - yAxisEnd.x) < 0.5;
  const axisStyle = (vertical: boolean, point: { x: number; y: number }) => vertical
    ? { left: pct(point.x), top: 0, bottom: 0 }
    : { left: 0, right: 0, top: pct(point.y) };
  const tickPosition = (vertical: boolean, point: { x: number; y: number }) => vertical
    ? { top: pct(point.y), left: pct(point.x) }
    : { left: pct(point.x), top: pct(point.y) };
  const tickClass = (vertical: boolean) => vertical ? "--y" : "--x";
  const inwardTickTransform = (vertical: boolean, point: { x: number; y: number }) => {
    if (vertical) return `translate(${point.x > 0.5 ? "-100%" : "0"}, -0.5px)`;
    return `translate(-0.5px, ${point.y > 0.5 ? "-100%" : "0"})`;
  };
  const xAxisPoint = (ratio: number) => transformPoint(ratio, 0);
  const yAxisPoint = (ratio: number) => transformPoint(0, ratio);
  const valueStyle = (vertical: boolean, point: { x: number; y: number }) => {
    if (vertical) {
      const atTop = point.y < 0.05;
      const atBottom = point.y > 0.95;
      const onRight = point.x > 0.5;
      const xOffset = onRight ? `calc(${pct(point.x)} - 14px)` : `calc(${pct(point.x)} + 14px)`;
      const xAlign = onRight ? "-100%" : "0";
      const yAlign = atTop ? "0" : atBottom ? "-100%" : "-50%";
      return { left: xOffset, top: pct(point.y), transform: `translate(${xAlign}, ${yAlign})` };
    }

    const atLeft = point.x < 0.05;
    const atRight = point.x > 0.95;
    const onBottom = point.y > 0.5;
    const xAlign = atLeft ? "0" : atRight ? "-100%" : "-50%";
    const top = onBottom ? `calc(${pct(point.y)} - 16px)` : `calc(${pct(point.y)} + 16px)`;
    return { left: pct(point.x), top, transform: `translateX(${xAlign})` };
  };
  const minorTicks = 20;
  const majorEvery = 5;
  const ticks = Array.from({ length: minorTicks + 1 }, (_, i) => {
    const ratio = i / minorTicks;
    return {
      key: i,
      ratio,
      major: i % majorEvery === 0,
      xLabel: formatOneDecimal(roi.x_origin + (roi.x_end - roi.x_origin) * ratio),
      yLabel: formatOneDecimal(roi.y_origin + (roi.y_end - roi.y_origin) * ratio),
    };
  });
  const unit = unitLabel(roi.scale_unit);

  return (
    <div className="canvas-axis-overlay" aria-hidden="true">
      {showGrid && (
        <svg
          className="canvas-axis-overlay__grid"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          shapeRendering="crispEdges"
          aria-hidden="true"
        >
          {ticks.filter((tick) => tick.major).flatMap((tick) => {
            const xPoint = xAxisPoint(tick.ratio);
            const yPoint = yAxisPoint(tick.ratio);
            return [
              <line
                key={`grid-x-${tick.key}`}
                x1={xAxisVertical ? 0 : xPoint.x * 100}
                x2={xAxisVertical ? 100 : xPoint.x * 100}
                y1={xAxisVertical ? xPoint.y * 100 : 0}
                y2={xAxisVertical ? xPoint.y * 100 : 100}
                vectorEffect="non-scaling-stroke"
              />,
              <line
                key={`grid-y-${tick.key}`}
                x1={yAxisVertical ? 0 : yPoint.x * 100}
                x2={yAxisVertical ? 100 : yPoint.x * 100}
                y1={yAxisVertical ? yPoint.y * 100 : 0}
                y2={yAxisVertical ? yPoint.y * 100 : 100}
                vectorEffect="non-scaling-stroke"
              />,
            ];
          })}
        </svg>
      )}
      <div className={`canvas-axis-overlay__axis canvas-axis-overlay__axis--${xAxisVertical ? "y" : "x"}`} style={axisStyle(xAxisVertical, xAxisStart)} />
      <div className={`canvas-axis-overlay__axis canvas-axis-overlay__axis--${yAxisVertical ? "y" : "x"}`} style={axisStyle(yAxisVertical, yAxisStart)} />
      {ticks.map((tick) => {
        const point = xAxisPoint(tick.ratio);
        return (
        <div
          key={`x-${tick.key}`}
          className={`canvas-axis-overlay__tick canvas-axis-overlay__tick${tickClass(xAxisVertical)}${
            tick.major ? " canvas-axis-overlay__tick--major" : ""
          }`}
          style={{ ...tickPosition(xAxisVertical, point), transform: inwardTickTransform(xAxisVertical, xAxisStart) }}
        />
      );})}
      {ticks.map((tick) => {
        const point = yAxisPoint(tick.ratio);
        return (
        <div
          key={`y-${tick.key}`}
          className={`canvas-axis-overlay__tick canvas-axis-overlay__tick${tickClass(yAxisVertical)}${
            tick.major ? " canvas-axis-overlay__tick--major" : ""
          }`}
          style={{ ...tickPosition(yAxisVertical, point), transform: inwardTickTransform(yAxisVertical, yAxisStart) }}
        />
      );})}
      {ticks.filter((tick) => tick.major).map((tick) => {
        const point = xAxisPoint(tick.ratio);
        return (
        <span
          key={`xl-${tick.key}`}
          className="canvas-axis-overlay__value canvas-axis-overlay__value--x"
          style={valueStyle(xAxisVertical, point)}
        >
          {tick.xLabel}
        </span>
      );})}
      {ticks.filter((tick) => tick.major).map((tick) => {
        const point = yAxisPoint(tick.ratio);
        return (
        <span
          key={`yl-${tick.key}`}
          className="canvas-axis-overlay__value canvas-axis-overlay__value--y"
          style={valueStyle(yAxisVertical, point)}
        >
          {tick.yLabel}
        </span>
      );})}
      {([[[0, 0], "start"], [[1, 1], "end"]] as const).map(([[x, y], name]) => {
        const point = transformPoint(x, y);
        return <span
        key={name}
        className={`canvas-axis-overlay__label canvas-axis-overlay__label--${name}`}
        style={{ left: pct(point.x), top: pct(point.y), transform: `translate(${point.x > 0.5 ? "-100%" : "0"}, ${point.y > 0.5 ? "-100%" : "0"})` }}
      >
        {name === "start" ? t("roi.canvas.start", {
          point: `(${formatOneDecimal(roi.x_origin)}, ${formatOneDecimal(roi.y_origin)})`,
          unit,
        }) : t("roi.canvas.end", {
          point: `(${formatOneDecimal(roi.x_end)}, ${formatOneDecimal(roi.y_end)})`,
          unit,
        })}
        {pixelSize && ` · ${t("canvas.meta.pixelSize")} ${formatPixelSize(pixelSize)}`}
      </span>;
      })}
    </div>
  );
}


/**
 * Low-opacity summary of the settings a scan ran with, drawn over the image
 * in the annotation layer. It never takes pointer events, so the editor
 * tools underneath keep working. Merging edits burns the same summary into
 * the merged PNG (see drawScanParamChip), after which this overlay is hidden.
 */
function ScanParamChip({
  items,
  t,
}: {
  items: ScanParamItem[];
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
}) {
  if (!items.length) return null;
  return (
    <div className="canvas-scan-params" role="note" aria-label={t("canvas.scanParams.aria")}>
      {items.map((item) => (
        <span key={item.id} className="canvas-scan-params__item">
          <span className="canvas-scan-params__label">{t(item.labelKey as TranslationKey)}</span>
          <span className="canvas-scan-params__value">
            {item.valueKey ? t(item.valueKey as TranslationKey) : item.value}
            {item.suffix}
          </span>
        </span>
      ))}
    </div>
  );
}

function ArchivedScanDisplay({
  kind,
  imageUrl,
  alt,
  roi,
  showGrid,
  showAxes,
  t,
  transforms,
  onFrameRef,
  editorLayer,
}: {
  kind: ScanKind;
  imageUrl: string;
  alt: string;
  roi: ROIState;
  showGrid: boolean;
  showAxes: boolean;
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
  transforms?: StreamTransforms;
  onFrameRef: (node: HTMLDivElement | null) => void;
  editorLayer: ReactNode;
}) {
  const [decodedSnapshot, setDecodedSnapshot] = useState<PaintSnapshot | null>(null);
  const snapshot = archivedPaints.get(imageUrl) ?? decodedSnapshot;
  const scanParams = archivedScanParams.get(imageUrl) ?? null;
  const imageExtent = archivedImageExtents.get(imageUrl) ?? null;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // Start from the levels the live image was shown with, then keep this
  // pane's own levels: adjusting it never touches the live wedge.
  const [levelSetting, setLevelSetting] = useState<LevelSetting>(() => levelMemory[kind] ?? AUTO_LEVELS);
  const [sharpness, setSharpness] = useState(50);
  const [stats, setStats] = useState<PaintStats>({ min: 0, max: 0, populated: 0 });
  const pendingLevelRef = useRef<LevelSetting | null>(null);
  const levelFrameRef = useRef<number | null>(null);
  const applyLevelSetting = useCallback((next: LevelSetting) => {
    pendingLevelRef.current = next;
    if (levelFrameRef.current !== null) return;
    levelFrameRef.current = window.requestAnimationFrame(() => {
      levelFrameRef.current = null;
      if (pendingLevelRef.current) setLevelSetting(pendingLevelRef.current);
      pendingLevelRef.current = null;
    });
  }, []);
  useEffect(
    () => () => {
      if (levelFrameRef.current !== null) window.cancelAnimationFrame(levelFrameRef.current);
    },
    [],
  );
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !snapshot) return;
    setStats(paintSnapshot(canvas, { ...snapshot, transforms: transforms ?? snapshot.transforms }, levelSetting, sharpness));
  }, [snapshot, levelSetting, transforms, sharpness]);

  if (snapshot) {
    return (
      <div className="canvas-stage image-panel-grid__archived-stage">
        <div className="canvas-frame" ref={onFrameRef}>
          <canvas ref={canvasRef} aria-label={alt} onDragStart={(event) => event.preventDefault()} />
          {showAxes && <LiveAxisOverlay roi={roi} showGrid={showGrid} t={t} transforms={transforms ?? snapshot?.transforms ?? NO_STREAM_TRANSFORMS} />}
          {scanParams && <ScanParamChip items={scanParams} t={t} />}
          <ImageScaleChip extent={imageExtent} rotate90={(transforms ?? snapshot.transforms).rotate90} />
          {editorLayer}
        </div>
        <LevelWedge
          histogram={stats.histogram ?? null}
          levels={{ low: stats.low ?? 0, high: stats.high ?? 0xfffc }}
          auto={levelSetting.mode === "auto"}
          onChange={(levels) => applyLevelSetting({ mode: "manual", low: levels.low, high: levels.high })}
          onAuto={() => applyLevelSetting(AUTO_LEVELS)}
          sharpness={sharpness} onSharpnessChange={setSharpness}
          disabled={!stats.histogram || stats.histogram.total <= 0}
        />
      </div>
    );
  }

  // Reconstruct display samples from an uncached PNG. These are image gray
  // values rather than the original ADC readings, but use the same wedge.
  return (
    <div className="canvas-stage image-panel-grid__archived-stage">
      <div className="canvas-frame" ref={onFrameRef}>
        <img
          className="image-panel-grid__image image-panel-grid__archived-image"
          src={imageUrl}
          alt={alt}
          onLoad={(event) => {
            const image = event.currentTarget;
            const edge = Math.max(image.naturalWidth, image.naturalHeight);
            if (!edge) return;
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = edge;
            const context = canvas.getContext("2d");
            if (!context) return;
            try {
              context.drawImage(image, 0, 0, edge, edge);
              const pixels = context.getImageData(0, 0, edge, edge).data;
              const buf = new Uint16Array(edge * edge);
              for (let i = 0; i < buf.length; i += 1) {
                buf[i] = Math.round((0.299 * pixels[4 * i] + 0.587 * pixels[4 * i + 1] + 0.114 * pixels[4 * i + 2]) * 0xfffc / 255);
              }
              setDecodedSnapshot({ mode: "grayscale", buf, edge, populated: buf.length, transforms: NO_STREAM_TRANSFORMS });
            } catch {
              // Keep the stored image visible if its pixels cannot be read.
            }
          }}
        />
        {showAxes && <LiveAxisOverlay roi={roi} showGrid={showGrid} t={t} transforms={transforms ?? NO_STREAM_TRANSFORMS} />}
        {scanParams && <ScanParamChip items={scanParams} t={t} />}
        <ImageScaleChip extent={imageExtent} rotate90={transforms?.rotate90} />
        {editorLayer}
      </div>
      <LevelWedge
        histogram={null}
        levels={{ low: 0, high: 0xfffc }}
        auto
        onChange={() => undefined}
        onAuto={() => undefined}
        disabled
      />
    </div>
  );
}

function ArchivedAnnotationPreview({
  annotations,
  t,
}: {
  annotations: CanvasAnnotation[];
  t: (key: TranslationKey, params?: Record<string, string | number>) => string;
}) {
  if (annotations.length === 0) return null;
  return (
    <div className="canvas-editor-layer canvas-editor-layer--preview" aria-hidden="true">
      {annotations.map((annotation, index) => annotation.kind === "rectangle" || annotation.kind === "circle" ? (
        <div
          key={annotation.id}
          className={`canvas-editor__shape canvas-editor__shape--${annotation.kind}`}
          style={shapeStyle(annotation)}
        />
      ) : (
        <div
          key={annotation.id}
          className={`canvas-editor__annotation canvas-editor__annotation--${annotation.kind}`}
          style={{ left: `${annotation.x * 100}%`, top: `${annotation.y * 100}%` }}
          title={annotation.kind === "comment" ? annotation.text : t("canvas.editor.tool.highlight")}
        >
          <span
            className="canvas-editor__annotation-index"
            style={{ borderColor: annotation.strokeColor, background: alphaColor(annotation.strokeColor, annotation.kind === "comment" ? 0.92 : 0.24) }}
          >
            {index + 1}
          </span>
          {annotation.kind === "comment" && annotation.text && (
            <span className="canvas-editor__label">{annotation.text}</span>
          )}
        </div>
      ))}
    </div>
  );
}

function mapIndexToRegion(
  col: number,
  row: number,
  edge: number,
  region: ROIRequest
): { x: number; y: number } {
  const denom = Math.max(1, edge - 1);
  return {
    x: lerp(region.x_start, region.x_end, col / denom),
    y: lerp(region.y_start, region.y_end, row / denom),
  };
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function formatPoint(x: number, y: number, unit: string): string {
  return `(${formatCoord(x)}, ${formatCoord(y)}) ${unit}`;
}

function formatCoord(v: number): string {
  return Number.isInteger(v) ? v.toLocaleString() : v.toFixed(2);
}

function normalizeShape(shape: DraftShape): Omit<CanvasAnnotation, "id" | "text"> | null {
  const x0 = Math.min(shape.x, shape.x2);
  const x1 = Math.max(shape.x, shape.x2);
  const y0 = Math.min(shape.y, shape.y2);
  const y1 = Math.max(shape.y, shape.y2);
  if (![x0, x1, y0, y1].every(Number.isFinite)) return null;
  return {
    kind: shape.kind,
    x: x0,
    y: y0,
    x2: x1,
    y2: y1,
    strokeColor: shape.strokeColor,
    lineStyle: shape.lineStyle,
    lineWidth: shape.lineWidth,
  };
}

function shapeTooSmall(shape: Pick<CanvasAnnotation, "x" | "y" | "x2" | "y2">): boolean {
  return Math.abs((shape.x2 ?? shape.x) - shape.x) < 0.008 || Math.abs((shape.y2 ?? shape.y) - shape.y) < 0.008;
}

function shapeStyle(shape: Pick<CanvasAnnotation, "kind" | "x" | "y" | "x2" | "y2" | "strokeColor" | "lineStyle" | "lineWidth">) {
  const x2 = shape.x2 ?? shape.x;
  const y2 = shape.y2 ?? shape.y;
  return {
    left: `${shape.x * 100}%`,
    top: `${shape.y * 100}%`,
    width: `${Math.max(0, x2 - shape.x) * 100}%`,
    height: `${Math.max(0, y2 - shape.y) * 100}%`,
    borderColor: shape.strokeColor,
    borderWidth: `${shape.lineWidth}px`,
    borderStyle: cssBorderStyle(shape.lineStyle),
  } as const;
}

function cssBorderStyle(lineStyle: LineStyle): "solid" | "dashed" | "dotted" {
  return lineStyle;
}

function canvasLineDash(lineStyle: LineStyle, lineWidth: number): number[] {
  if (lineStyle === "dashed") return [lineWidth * 4, lineWidth * 2];
  if (lineStyle === "dotted") return [lineWidth, lineWidth * 1.8];
  return [];
}

function alphaColor(hex: string, alpha: number): string {
  const normalized = hex.replace("#", "");
  if (!/^[0-9a-fA-F]{6}$/.test(normalized)) return `rgba(255, 214, 10, ${alpha})`;
  const r = parseInt(normalized.slice(0, 2), 16);
  const g = parseInt(normalized.slice(2, 4), 16);
  const b = parseInt(normalized.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function drawCanvasAnnotations(
  ctx: CanvasRenderingContext2D,
  annotations: CanvasAnnotation[],
  width: number,
  height: number
): void {
  const markerRadius = Math.max(12, Math.round(Math.min(width, height) * 0.02));
  const fontSize = Math.max(14, Math.round(markerRadius * 0.9));
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";

  annotations.forEach((annotation, index) => {
    const x = annotation.x * width;
    const y = annotation.y * height;

    ctx.save();
    ctx.lineWidth = annotation.lineWidth;
    ctx.strokeStyle = annotation.strokeColor;
    ctx.setLineDash(canvasLineDash(annotation.lineStyle, annotation.lineWidth));

    if (annotation.kind === "rectangle" || annotation.kind === "circle") {
      const x2 = (annotation.x2 ?? annotation.x) * width;
      const y2 = (annotation.y2 ?? annotation.y) * height;
      const w = Math.max(0, x2 - x);
      const h = Math.max(0, y2 - y);
      if (annotation.kind === "rectangle") {
        ctx.strokeRect(x, y, w, h);
      } else {
        ctx.beginPath();
        ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
      return;
    }

    ctx.beginPath();
    ctx.fillStyle = alphaColor(annotation.strokeColor, 0.24);
    ctx.arc(x, y, markerRadius, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = "#101820";
    ctx.font = `600 ${fontSize}px sans-serif`;
    ctx.fillText(String(index + 1), x, y + 0.5);

    if (annotation.kind === "comment" && annotation.text) {
      const bubblePaddingX = 10;
      const bubblePaddingY = 6;
      const bubbleText = annotation.text;
      ctx.font = `500 ${Math.max(12, Math.round(fontSize * 0.9))}px sans-serif`;
      ctx.textAlign = "left";
      const textWidth = ctx.measureText(bubbleText).width;
      const bubbleWidth = textWidth + bubblePaddingX * 2;
      const bubbleHeight = fontSize + bubblePaddingY * 2;
      const bubbleX = Math.min(width - bubbleWidth - 6, x + markerRadius + 8);
      const bubbleY = Math.max(6, y - bubbleHeight - 8);

      ctx.fillStyle = "rgba(16, 24, 32, 0.88)";
      roundRect(ctx, bubbleX, bubbleY, bubbleWidth, bubbleHeight, 8);
      ctx.fill();

      ctx.beginPath();
      ctx.moveTo(x + markerRadius * 0.55, y - markerRadius * 0.2);
      ctx.lineTo(bubbleX + 8, bubbleY + bubbleHeight);
      ctx.lineTo(bubbleX + 18, bubbleY + bubbleHeight);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = "#f8fafc";
      ctx.fillText(bubbleText, bubbleX + bubblePaddingX, bubbleY + bubbleHeight / 2);
    }
    ctx.restore();
  });
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`image load failed: ${src}`));
    image.src = src;
  });
}

/* -------- painters ----------------------------------------------------- */

function paintSnapshot(canvas: HTMLCanvasElement, snapshot: PaintSnapshot, setting: LevelSetting, sharpness = 0): PaintStats {
  let stats: PaintStats;
  switch (snapshot.mode) {
    case "clear":
      clearCanvas(canvas);
      stats = { min: 0, max: 0, populated: 0 };
      break;
    case "grayscale":
      stats = paintGrayscale(canvas, snapshot.buf, snapshot.edge, snapshot.populated, setting);
      break;
    case "vectorBlock":
      stats = paintVectorDefaultBlockFill(
        canvas,
        snapshot.buf,
        snapshot.edge,
        snapshot.populated,
        snapshot.scanPath,
        snapshot.graySelection,
        snapshot.graySkipped,
        snapshot.grayColor,
        snapshot.grayROI,
        snapshot.grayMask,
        snapshot.sampledMask,
        setting,
      );
      break;
    case "vectorDefault":
      stats = paintVectorDefault(
        canvas,
        snapshot.buf,
        snapshot.edge,
        snapshot.populated,
        snapshot.scanPath,
        snapshot.graySelection,
        snapshot.graySkipped,
        snapshot.grayColor,
        snapshot.grayROI,
        snapshot.grayMask,
        snapshot.sampledMask,
        setting,
      );
      break;
    case "vectorCustom":
      stats = paintVectorCustom(
        canvas,
        snapshot.buf,
        snapshot.edge,
        snapshot.points,
        snapshot.populated,
        snapshot.blankMask,
        snapshot.spotMask,
        snapshot.grayColor,
        setting,
      );
      break;
  }
  orientCanvas(canvas, snapshot.transforms);
  if (sharpness > 0 && canvas.width > 0 && canvas.height > 0) {
    const ctx = canvas.getContext("2d");
    const image = ctx?.getImageData(0, 0, canvas.width, canvas.height);
    if (image) {
      sharpenGrayImage(image.data, image.width, image.height, sharpness);
      ctx!.putImageData(image, 0, 0);
    }
  }
  return stats;
}

// The store reuses its buffers for the next scan, so an archive needs its own copy.
function copyPaintSnapshot(snapshot: PaintSnapshot): PaintSnapshot {
  switch (snapshot.mode) {
    case "clear":
      return { ...snapshot };
    case "grayscale":
      return { ...snapshot, buf: snapshot.buf.slice() };
    case "vectorDefault":
    case "vectorBlock":
      return { ...snapshot, buf: snapshot.buf.slice(), grayMask: snapshot.grayMask?.slice() ?? null, sampledMask: snapshot.sampledMask.slice() };
    case "vectorCustom":
      return {
        ...snapshot,
        buf: snapshot.buf.slice(),
        points: snapshot.points.slice(),
        blankMask: snapshot.blankMask ? snapshot.blankMask.slice() : null,
        spotMask: snapshot.spotMask ? snapshot.spotMask.slice() : null,
      };
  }
}

// Blob URLs of server figures are revoked when the live pane changes, so an
// archived pane needs a self-contained data URL instead.
async function persistentImageUrl(url: string): Promise<string> {
  if (url.startsWith("data:")) return url;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`image capture: HTTP ${response.status}`);
  const blob = await response.blob();
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

// A canvas owns one reusable RGBA buffer, released when the canvas is collected.
const paintImages = new WeakMap<HTMLCanvasElement, ImageData>();
function reusablePaintImage(ctx: CanvasRenderingContext2D, width: number, height: number): ImageData {
  let image = paintImages.get(ctx.canvas);
  if (!image || image.width !== width || image.height !== height) {
    image = ctx.createImageData(width, height);
    paintImages.set(ctx.canvas, image);
  } else {
    image.data.fill(0);
  }
  return image;
}

function paintGrayscale(
  canvas: HTMLCanvasElement,
  buf: Uint16Array,
  edge: number,
  populated: number,
  setting: LevelSetting = AUTO_LEVELS,
): PaintStats {
  if (canvas.width !== edge || canvas.height !== edge) {
    canvas.width = edge;
    canvas.height = edge;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return { min: 0, max: 0, populated: 0 };

  const limit = Math.min(populated, buf.length);

  let lo = 65535;
  let hi = 0;
  for (let i = 0; i < limit; i++) {
    const v = buf[i];
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (limit === 0) {
    lo = 0;
    hi = 0;
  }

  const histogram = buildHistogram(lo, hi, limit, (visit) => {
    for (let i = 0; i < limit; i++) visit(buf[i]);
  });
  const { low, high } = resolveLevels(histogram, setting);

  const img = reusablePaintImage(ctx, edge, edge);
  const data = img.data;

  const totalPx = edge * edge;
  const reg = limit < totalPx ? limit : totalPx;
  for (let i = 0; i < reg; i++) {
    const g = levelGray(buf[i], low, high);
    const p = i * 4;
    data[p + 0] = g;
    data[p + 1] = g;
    data[p + 2] = g;
    data[p + 3] = 255;
  }
  for (let p = reg * 4; p < data.length; p += 4) {
    data[p + 0] = 0;
    data[p + 1] = 0;
    data[p + 2] = 0;
    data[p + 3] = 0;
  }
  ctx.putImageData(img, 0, 0);

  return { min: lo, max: hi, populated: limit, histogram, low, high };
}

function paintVectorDefault(
  canvas: HTMLCanvasElement,
  buf: Uint16Array,
  edge: number,
  populated: number,
  scanPath: VectorScanPath,
  graySpotSelection: GrayScaleSelection = null,
  graySpotSkipped: boolean | null = null,
  graySpotColor: { r: number; g: number; b: number } = ROI_ACTION_BLANK_COLOR,
  grayROI: ROIRequest | null = null,
  grayMask: Uint8Array | null = null,
  sampledMask: Uint8Array | null = null,
  setting: LevelSetting = AUTO_LEVELS,
): PaintStats {
  if (canvas.width !== edge || canvas.height !== edge) {
    canvas.width = edge;
    canvas.height = edge;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return { min: 0, max: 0, populated: 0 };

  const limit = Math.min(populated, buf.length);
  const grayBounds = grayROI ? scanRegionPixelBounds(grayROI, edge) : null;
  const range = vectorDefaultRange(buf, edge, limit, scanPath, setting);
  const img = reusablePaintImage(ctx, edge, edge);
  const data = img.data;

  for (let i = 0; i < limit; i++) {
    const pixel = vectorScanSamplePixel(i, edge, scanPath);
    if (!pixel) break;
    const idx = pixel.y * edge + pixel.x;
    const sample = buf[idx];
    const g = levelGray(sample, range.low ?? 0, range.high ?? 0xfffc);
    const p = idx * 4;
    const insideROI = grayMask
      ? grayMask[idx] === 1
      : !grayBounds || (pixel.x >= grayBounds.x0 && pixel.x < grayBounds.x1 && pixel.y >= grayBounds.y0 && pixel.y < grayBounds.y1);
    if (insideROI && (!sampledMask || sampledMask[idx] === 1) && sampleInGraySelectionToFilter(sample, graySpotSelection, graySpotSkipped)) {
      paintSpotPixel(data, p, graySpotColor);
    } else {
      data[p + 0] = g;
      data[p + 1] = g;
      data[p + 2] = g;
    }
    data[p + 3] = 255;
  }

  ctx.putImageData(img, 0, 0);
  return range;
}

function paintVectorCustom(
  canvas: HTMLCanvasElement,
  buf: Uint16Array,
  edge: number,
  points: Float32Array,
  populated: number,
  blankMask: Uint8Array | null,
  spotMask: Uint8Array | null,
  graySpotColor: { r: number; g: number; b: number },
  setting: LevelSetting = AUTO_LEVELS,
): PaintStats {
  if (canvas.width !== edge || canvas.height !== edge) {
    canvas.width = edge;
    canvas.height = edge;
  }
  const ctx = canvas.getContext("2d");
  if (!ctx) return { min: 0, max: 0, populated: 0 };

  const limit = Math.min(populated, points.length / 2);
  let lo = 65535;
  let hi = 0;
  let visible = 0;
  for (let i = 0; i < limit; i++) {
    if (blankMask?.[i] === 1) continue;
    const x = points[2 * i] | 0;
    const y = points[2 * i + 1] | 0;
    if (x < 0 || x >= edge || y < 0 || y >= edge) continue;
    const v = buf[y * edge + x];
    if (v < lo) lo = v;
    if (v > hi) hi = v;
    visible++;
  }
  if (visible === 0) {
    lo = 0;
    hi = 0;
  }
  const histogram = buildHistogram(lo, hi, visible, (visit) => {
    for (let i = 0; i < limit; i++) {
      if (blankMask?.[i] === 1) continue;
      const x = points[2 * i] | 0;
      const y = points[2 * i + 1] | 0;
      if (x < 0 || x >= edge || y < 0 || y >= edge) continue;
      visit(buf[y * edge + x]);
    }
  });
  const { low, high } = resolveLevels(histogram, setting);

  const img = reusablePaintImage(ctx, edge, edge);
  const data = img.data;
  for (let i = 0; i < limit; i++) {
    const x = points[2 * i] | 0;
    const y = points[2 * i + 1] | 0;
    if (x < 0 || x >= edge || y < 0 || y >= edge) continue;
    const idx = y * edge + x;
    const g = levelGray(buf[idx], low, high);
    const p = idx * 4;
    if (blankMask?.[i] === 1) {
      paintSpotPixel(data, p, ROI_ACTION_BLANK_COLOR);
    } else if (spotMask?.[i] === 1) {
      paintSpotPixel(data, p, graySpotColor);
    } else {
      data[p + 0] = g;
      data[p + 1] = g;
      data[p + 2] = g;
    }
    data[p + 3] = 255;
  }

  // Spot selections must win even when multiple source points collapse
  // onto the same rendered pixel. A final overlay pass avoids a later
  // non-spot point repainting the selected pixel back to grayscale.
  if (spotMask) {
    for (let i = 0; i < limit; i++) {
      if (spotMask[i] !== 1 || blankMask?.[i] === 1) continue;
      const x = points[2 * i] | 0;
      const y = points[2 * i + 1] | 0;
      if (x < 0 || x >= edge || y < 0 || y >= edge) continue;
      const p = (y * edge + x) * 4;
      paintSpotPixel(data, p, graySpotColor);
      data[p + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  return { min: lo, max: hi, populated: limit, histogram, low, high };
}

function paintVectorDefaultBlockFill(
  canvas: HTMLCanvasElement,
  buf: Uint16Array,
  edge: number,
  populated: number,
  scanPath: VectorScanPath,
  graySpotSelection: GrayScaleSelection = null,
  graySpotSkipped: boolean | null = null,
  graySpotColor: { r: number; g: number; b: number } = ROI_ACTION_BLANK_COLOR,
  grayROI: ROIRequest | null = null,
  grayMask: Uint8Array | null = null,
  sampledMask: Uint8Array | null = null,
  setting: LevelSetting = AUTO_LEVELS,
): PaintStats {
  // Each acquired sample already represents one constant DAC block. Keep
  // its compact texture and let pixelated canvas scaling display the blocks;
  // expanding to 16384 squared allocates over 1 GiB per repaint.
  return paintVectorDefault(canvas, buf, edge, populated, scanPath,
    graySpotSelection, graySpotSkipped, graySpotColor, grayROI, grayMask, sampledMask, setting);
}

function vectorDefaultRange(
  buf: Uint16Array,
  edge: number,
  limit: number,
  scanPath: VectorScanPath,
  setting: LevelSetting = AUTO_LEVELS,
): PaintStats {
  let lo = 65535;
  let hi = 0;
  let counted = 0;
  for (let i = 0; i < limit; i++) {
    const pixel = vectorScanSamplePixel(i, edge, scanPath);
    if (!pixel) break;
    const v = buf[pixel.y * edge + pixel.x];
    if (v < lo) lo = v;
    if (v > hi) hi = v;
    counted++;
  }
  if (counted === 0) {
    lo = 0;
    hi = 0;
  }
  const histogram = buildHistogram(lo, hi, counted, (visit) => {
    for (let i = 0; i < counted; i++) {
      const pixel = vectorScanSamplePixel(i, edge, scanPath);
      if (!pixel) break;
      visit(buf[pixel.y * edge + pixel.x]);
    }
  });
  const { low, high } = resolveLevels(histogram, setting);
  return { min: lo, max: hi, populated: limit, histogram, low, high };
}

function sampleInGraySelectionToFilter(
  sample: number,
  selection: GrayScaleSelection,
  skipped: boolean | null,
): boolean {
  if (!selection) return false;
  const selected = grayScaleSelectionContains(selection, scaleScanSample(sample));
  // Spot means values inside the selected range remain active. Skip means
  // values outside the selected range remain active.
  return skipped === true ? !selected : selected;
}

function paintSpotPixel(
  data: Uint8ClampedArray,
  offset: number,
  color: { r: number; g: number; b: number }
): void {
  data[offset + 0] = color.r;
  data[offset + 1] = color.g;
  data[offset + 2] = color.b;
}

async function uploadMergedFigure(
  kind: Extract<ScanKind, "raster" | "vector">,
  dataUrl: string,
  filename: string | null,
): Promise<void> {
  const response = await fetch(apiUrl("/api/admin/ftp/merged-figure"), {
    method: "POST",
    headers: { "Content-Type": "application/json", ...scanAuthHeaders() },
    body: JSON.stringify({
      kind,
      data_url: dataUrl,
      filename,
    }),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(detail || `HTTP ${response.status}`);
  }
}
