import { LiveViewCanvas } from "./LiveViewCanvas";
import { createIdleWorkQueue } from "../lib/idleWork";
import { MODEL_REGISTRY, patternAvgGraySteps } from "../lib/processingPatterns";
import { pixelGray } from "../lib/roiTargetGray";
import { setPatternAvgGray } from "../store/processingSlice";
import { ImageScaleChip } from "./ImageScaleChip";
import { fullCanvasImageExtent } from "../lib/imageScale";
import { measuredFieldSpan } from "../lib/dimensionMeasurement";
import { saveDimensionCalibration } from "../store/dimensionCalibrationSlice";
import { saveDimensionCalibrationRemote } from "../lib/dimensionCalibrationApi";
import { selectedEquipmentId } from "../lib/adminActivity";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import {
  applyPersistedDimensionCalibration,
  setScanGeometry,
  clearROISelection,
  clearSelectedTargetGrayPoint,
  finishROITargetGrayRun,
  roiTargetGrayRunProgress,
  setSelectedTargetGray,
  streamReset,
  updateROI,
  type ROIState,
} from "../store/scanSlice";
import {
  clipPixelRect,
  grayAt,
  stepTowardTargetGray,
} from "../lib/roiTargetGray";
import { useAppDispatch, useAppSelector, useWorkspaceActive, useAppWorkspace } from "../store";
import { selectProfileImageReview } from "../store/exposureSlice";
import { scansUseHardware } from "../lib/takeoverTiming";
import type { ROIRequest } from "../types/api";
import { clearBitmapSelectionCache } from "../lib/bitmapVector";
import { grayScaleSelectionContains, type GrayScaleSelection } from "../lib/grayScaleSelection";
import { vectorScanSampleCount, vectorScanSamplePixel } from "../lib/vectorScanPath";
import { paintCustomVectorScanOrderOverlay, paintVectorScanOrderOverlay } from "../lib/scanPathOverlay";
import { stopScanActions } from "../hooks/scanActionRegistry";
import {
  ROI_CANVAS_EDGE,
  ROI_VIEWPORT_MIN_SPAN,
  ROI_AXIS_FONT,
  canvasPointToWorld,
  imageWorldBounds,
  profileLiveViewRect,
  clampCanvasPointToViewport,
  clampViewportCoordinate,
  viewportBounds,
  worldToCanvasX,
  worldToCanvasY,
} from "../lib/roiGeometry";
import { useTranslation, type TranslationApi, type TranslationKey } from "../i18n";
import { Icon } from "./Icon";
import { LevelWedge } from "./LevelWedge";
import { sharpenGrayImage } from "../lib/sharpenGray";
import { NumberStepperInput } from "./NumberStepperField";
import { useLevelSetting } from "../hooks/useLevelSetting";
import {
  AUTO_LEVELS,
  ROI_GRAY_FULL_SCALE,
  ROI_GRAY_SAMPLE_SCALE,
  grayLevelLut,
  buildHistogram,
  type LevelHistogram,
  type ResolvedLevels,
} from "../lib/displayLevels";
import {
  ROI_LEVEL_KEY,
  applyLevelsToCanvas,
  measureGrayImage,
  resolveRoiLevels,
} from "../lib/grayImageLevels";
import { selectGlobalPixelSize } from "../store/selectors";
import { formatPixelSize, pixelSizeFromExtent, selectionPixelSize, type PixelSize } from "../lib/pixelSize";

type CalibrationHandle = "x-start" | "x-end" | "y-start" | "y-end";
type ROISelectionCorner = "top-left" | "top-right" | "bottom-left" | "bottom-right";
type CalibrationLine = {
  start: { x: number; y: number };
  end: { x: number; y: number };
};

const UNITS = [
  { value: "um", label: "μm" },
  { value: "mm", label: "mm" },
  { value: "cm", label: "cm" },
  { value: "nm", label: "nm" },
];

const ROI_DRAG_THRESHOLD = 8;
const ROI_CORNER_DRAG_THRESHOLD = 18;

function composeOverlayCounterTransform(
  counterTransform: string,
  baseTransform = "",
): string {
  const counter = counterTransform === "none" ? "" : counterTransform.trim();
  const base = baseTransform.trim();
  return [counter, base].filter(Boolean).join(" ") || "none";
}

const NO_CANVAS_TRANSFORMS = { xflip: false, yflip: false, rotate90: false } as const;

export function ROIEditor({
  disabled,
  variant = "all",
  backgroundImageUrl = null,
  lastScanImageUrl = null,
  grayScaleSelection = null,
  grayScaleSkipped = null,
  liveVectorPreview = false,
  processingPreview = null,
  hideSelectionOverlay = false,
  hideLevelWedge = false,
  graySelectionResetToken = 0,
  renderCanvasOverlay,
  onLoadLastScan,
  autoLoadLastScan,
  onAutoLoadLastScanChange,
  autoLoadLastScanLabel,
  onImageChange,
}: {
  disabled: boolean;
  variant?: "controls" | "canvas" | "all" | "actions";
  backgroundImageUrl?: string | null;
  lastScanImageUrl?: string | null;
  grayScaleSelection?: GrayScaleSelection;
  grayScaleSkipped?: boolean | null;
  liveVectorPreview?: boolean;
  processingPreview?: "raster" | "vector" | null;
  hideSelectionOverlay?: boolean;
  hideLevelWedge?: boolean;
  graySelectionResetToken?: number;
  /** Extra layer drawn over the canvas (the Processing tab's pattern drawing). Receives pointer/world mapping. */
  renderCanvasOverlay?: (api: {
    displayLevels: ResolvedLevels;
    pointFromClient: (clientX: number, clientY: number) => { x: number; y: number };
    toWorld: (point: { x: number; y: number }) => { x: number; y: number };
    sampleGrayAtClient: (clientX: number, clientY: number) => { value: number; x: number; y: number } | null;
    imageDataUrl: () => string | null;
  }) => ReactNode;
  onLoadLastScan?: (imageUrl?: string | null) => void;
  autoLoadLastScan?: boolean;
  onAutoLoadLastScanChange?: (enabled: boolean) => void;
  autoLoadLastScanLabel?: string;
  onImageChange?: (imageUrl: string | null) => void;
}) {
  const dispatch = useAppDispatch();
  const workspaceActive = useWorkspaceActive();
  const workspace = useAppWorkspace();
  const tr = useTranslation();
  const { t } = tr;
  const roi = useAppSelector((s) => s.scan.roi);
  const review = useAppSelector(selectProfileImageReview);
  const simulated = useAppSelector(s => !scansUseHardware(s.status.defaults?.is_production, s.status.sessionSimulation));
  const profileCapture = processingPreview && !roi.calibration_enabled ? review?.capture : null;
  const viewZoom = useAppSelector(s => s.exposure.viewZoom);
  // Same placement as the live LiveView window: source bounds x Zoom, shrunk to fit in simulation.
  const profileRect = profileCapture ? profileLiveViewRect(roi, profileCapture.bounds, viewZoom,
    simulated || profileCapture.bounds === null) : null;
  const processingPatterns = useAppSelector((s) => s.processing);
  const milling = useAppSelector(s => s.exposure.mode === "milling") && Boolean(processingPreview);
  const millingROI = milling && Boolean(processingPatterns.instances[processingPatterns.activeKey ?? ""]?.roi);
  const [liveToolsHost,setLiveToolsHost]=useState<HTMLDivElement|null>(null);
  const [liveContrastHost, setLiveContrastHost] = useState<HTMLDivElement | null>(null);
  // Gray readouts must not invalidate canvas painting or shape clipping.
  const processingRoiKey = JSON.stringify(processingPatterns.specs.map(spec =>
    [spec.key, spec.model, processingPatterns.instances[spec.key]?.enabled, processingPatterns.instances[spec.key]?.roi]));
  // Scan sample batches repaint the image through imageSlice.revision. Include
  // that trigger so live ROI measurements are rescheduled as the frame fills.
  const processingFrameRevision = useAppSelector(s => s.image.revision);
  const processingFrameFilled = useAppSelector(s => processingPreview === "raster" ? s.image.filled : s.image.vectorFilled);
  const measurementKey = JSON.stringify([processingRoiKey, imageWorldBounds(roi), roi.imageDataUrl, roi.scanImageDataUrl,
    processingPreview, processingFrameRevision, processingFrameFilled]);
  const measurementKeyRef = useRef(measurementKey);
  measurementKeyRef.current = measurementKey;
  const averageQueueRef = useRef<ReturnType<typeof createIdleWorkQueue> | null>(null);
  useEffect(() => () => {
    averageQueueRef.current?.dispose();
    averageQueueRef.current = null;
  }, []);
  useEffect(() => { schedulePatternAverages(); }, [measurementKey]);
  const calibratedPixelSize = useAppSelector(selectGlobalPixelSize);
  // Native size of the image on the canvas, known once it has loaded.
  const [imageNaturalSize, setImageNaturalSize] = useState<{ width: number; height: number } | null>(null);
  // Global pixel size: the applied scan geometry or saved dimension calibration
  // when there is one, otherwise the loaded image's axes over its native pixels,
  // so a newly loaded image always reports a pixel size.
  const globalPixelSize = useMemo(() => {
    if (calibratedPixelSize) return calibratedPixelSize;
    if (!imageNaturalSize) return null;
    const bounds = imageWorldBounds(roi);
    return pixelSizeFromExtent(
      bounds.x_end - bounds.x_origin,
      bounds.y_end - bounds.y_origin,
      imageNaturalSize.width,
      imageNaturalSize.height,
      roi.scale_unit,
      "loadedImage",
    );
  }, [calibratedPixelSize, imageNaturalSize, roi]);
  const configuredVectorEdge = useAppSelector((s) => s.scan.vector.vector_resolution);
  const streamTransforms = useAppSelector((s) => s.scan.streamTransforms);
  // The transform settings describe how scan data is oriented. A file the
  // operator loaded and an ROI scan (its live preview and its result) are
  // shown in source orientation: the canvas (and everything drawn on it, so
  // overlays stay aligned) is not flipped or rotated, and pointer positions
  // are not un-oriented either. Only a plain last-scan image keeps them.
  const showingLoadedFile = roi.scanImageDataUrl === null && roi.imageKind === "file";
  const showingROIScan =
    liveVectorPreview ||
    roi.scanImageDataUrl !== null ||
    (roi.roiScanResultUrl !== null && roi.imageDataUrl === roi.roiScanResultUrl);
  const canvasTransforms =
    roi.calibration_enabled ? NO_CANVAS_TRANSFORMS : processingPreview ? streamTransforms
      : showingLoadedFile || showingROIScan ? NO_CANVAS_TRANSFORMS : streamTransforms;
  const canvasOrientation = [
    canvasTransforms.xflip ? "scaleX(-1)" : "",
    canvasTransforms.yflip ? "scaleY(-1)" : "",
    canvasTransforms.rotate90 ? "rotate(90deg)" : "",
  ].filter(Boolean).join(" ");
  // Keep the axis notation upright while the canvas is flipped or rotated.
  // Derive the inverse from the exact CSS transform string so the text stays
  // correct for every combination and transform order.
  const axisTextCounterTransform = canvasOrientation
    ? new DOMMatrix(canvasOrientation).inverse().toString()
    : "none";
  const uprightOverlayTransform = (baseTransform = "") =>
    composeOverlayCounterTransform(axisTextCounterTransform, baseTransform);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scanPathCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const liveCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const annotationCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  // Untouched copy of the image at canvas size. The base canvas shows it
  // stretched by the wedge levels, but gray-level selection, the live beam
  // overlay and the captured scan image always work on these raw gray values.
  const rawCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rawImageRef = useRef<HTMLImageElement | null>(null);
  const [backgroundGrayHist, setGrayHist] = useState<LevelHistogram | null>(null);
  const viewFrames = useAppSelector(s => s.image.exposureViewFrames);
  // While Patterns shows a View acquisition, its wedge measures those raw
  // samples on the same 0..255 gray axis as the background image.
  const processingFrame = useAppSelector((s) => processingPreview === "raster" ? s.image.frame : s.image.vectorImage);
  const processingEdge = useAppSelector((s) => processingPreview === "raster" ? s.image.resolution : s.image.vectorEdge);
  const processingFilled = useAppSelector((s) => processingPreview === "raster" ? s.image.filled : s.image.vectorFilled);
  // Contrast is measured over the image canvas, independent of pattern ROIs.
  const grayHist = useMemo(() => {
    if (milling || !processingPreview || !viewFrames.length) return backgroundGrayHist;
    let min = ROI_GRAY_FULL_SCALE, max = 0, total = 0;
    const graySample = (value: number) => Math.min(255, value >>> 8) * ROI_GRAY_SAMPLE_SCALE;
    for (const frame of viewFrames) for (const value of frame.pixels) {
      const sample = graySample(value);
      min = Math.min(min, sample); max = Math.max(max, sample); total++;
    }
    return total ? buildHistogram(min, max, total, visit => {
      for (const frame of viewFrames) for (const value of frame.pixels) visit(graySample(value));
    }) : backgroundGrayHist;
  }, [backgroundGrayHist, processingPreview, viewFrames, milling]);
  const [levelSetting, setLevelSetting] = useLevelSetting(ROI_LEVEL_KEY);
  const [sharpness, setSharpness] = useState(50);
  const levels = useMemo(() => resolveRoiLevels(grayHist, levelSetting), [grayHist, levelSetting]);
  const lut = useMemo(() => grayLevelLut(levels), [levels]);
  // Repaint at most once per animation frame while a wedge handle is dragged.
  const pendingLevelRef = useRef<ResolvedLevels | null>(null);
  const levelFrameRef = useRef<number | null>(null);
  const handleWedgeChange = useCallback(
    (next: ResolvedLevels) => {
      pendingLevelRef.current = next;
      if (levelFrameRef.current !== null) return;
      levelFrameRef.current = window.requestAnimationFrame(() => {
        levelFrameRef.current = null;
        const pending = pendingLevelRef.current;
        pendingLevelRef.current = null;
        if (pending) setLevelSetting({ mode: "manual", low: pending.low, high: pending.high });
      });
    },
    [setLevelSetting],
  );
  const handleWedgeAuto = useCallback(() => setLevelSetting(AUTO_LEVELS), [setLevelSetting]);
  useEffect(() => {
    drawBaseCanvas();
    drawHighlightMask();
    drawAnnotationLayer();
  }, [sharpness]);
  useEffect(
    () => () => {
      if (levelFrameRef.current !== null) window.cancelAnimationFrame(levelFrameRef.current);
    },
    [],
  );
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  const resizeCornerRef = useRef<ROISelectionCorner | null>(null);
  const resizeSelectionRef = useRef<ROIRequest | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const promotedBackgroundRef = useRef<string | null>(null);
  const [draft, setDraft] = useState<ROIRequest | null>(null);
  const [resizeTrace, setResizeTrace] = useState<{
    corner: ROISelectionCorner;
    point: { x: number; y: number };
  } | null>(null);
  const [calibrationLine, setCalibrationLine] = useState<CalibrationLine | null>(null);
  const [tip, setTip] = useState<{ x: number; y: number; text: string } | null>(null);
  const coordinatePointReadout = (point: { x: number; y: number }) =>
    `${formatPointText(point)} ${unitLabel(roi.scale_unit)}`;
  const coordinateReadout = (point: { x: number; y: number }) =>
    `${coordinatePointReadout(point)}${
      pixelSize ? ` · ${t("canvas.meta.pixelSize")} ${formatPixelSize(pixelSize)}` : ""
    }`;
  // Gray value of the pixel under the mouse (raw, not wedge-stretched).
  const [grayTip, setGrayTip] = useState<{ clientX: number; clientY: number; value: number } | null>(null);
  const selectedTargetGray = useAppSelector((s) => s.scan.selectedTargetGray);
  const selectedTargetGrayPoint = useAppSelector((s) => s.scan.selectedTargetGrayPoint);
  const targetGrayRun = useAppSelector((s) => s.scan.roiTargetGrayRun);
  const targetGrayRunning = targetGrayRun.status === "running";
  // True while the Action run target-gray loop owns the raw canvas: the base
  // canvas then paints from the working copy instead of the loaded image.
  const targetGrayLoopActiveRef = useRef(false);
  const targetGrayRunStatusRef = useRef(targetGrayRun.status);
  targetGrayRunStatusRef.current = targetGrayRun.status;
  const [calibrationCorrection, setCalibrationCorrection] = useState<{ axis: "x" | "y"; pixels: number; length: string } | null>(null);
  const [calibrationCorrectionError, setCalibrationCorrectionError] = useState<string | null>(null);
  const [ctrlCursor, setCtrlCursor] = useState<{ x: number; y: number; captured: boolean } | null>(null);
  const [suppressedBackgroundUrl, setSuppressedBackgroundUrl] = useState<string | null>(null);
  const [activeHandle, setActiveHandle] = useState<CalibrationHandle | null>(null);
  const [canvasResetToken, setCanvasResetToken] = useState(0);
  const capturedLiveVectorKeyRef = useRef<string | null>(null);
  const capturedCompletedVectorRef = useRef<string | null>(null);
  const vectorPhase = useAppSelector((s) => s.scan.phase);
  const vectorCursor = useAppSelector((s) => s.image.vectorCursor);
  const vectorRevision = useAppSelector((s) => s.image.revision);
  const processingCursor = useAppSelector((s) => processingPreview === "raster" ? s.image.cursor : s.image.vectorCursor);
  const processingROI = useAppSelector((s) => processingPreview === "raster" ? s.image.rasterROI : s.image.vectorROI);
  const processingRegions = useAppSelector((s) => processingPreview === "raster" ? s.image.rasterParallelROIs : s.image.vectorParallelROIs);
  const processingCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const vectorPattern = useAppSelector((s) => s.image.vectorPattern);
  const vectorEdge = useAppSelector((s) => s.image.vectorEdge);
  const vectorScanPath = useAppSelector((s) => s.image.vectorScanPath);
  const vectorCustomPoints = useAppSelector((s) => s.image.vectorCustomPoints);
  const vectorCustomRenderPoints = useAppSelector(s => s.image.vectorCustomRenderPoints);
  const vectorCustomRenderInFrame = useAppSelector(s => s.image.vectorCustomRenderInFrame);
  const workflowCurrentId = processingPatterns.workflowProgress.find(step => step.status === "current")?.id;
  const vectorCustomCount = useAppSelector((s) => s.image.vectorCustomCount);
  const retainVectorFeedbackOnComplete = useAppSelector(
    (s) => s.image.retainVectorFeedbackOnComplete
  );
  const bytesReceived = useAppSelector((s) => s.scan.bytesReceived);
  const chunksReceived = useAppSelector((s) => s.scan.chunksReceived);
  const targetLiveVectorSamples = vectorPattern === "custom" && vectorCustomCount > 0
    ? Math.min(vectorCursor, vectorCustomCount)
    : vectorCursor;
  const liveVectorSamples = targetLiveVectorSamples;
  const liveVectorProgressPct =
    liveVectorPreview
      ? Math.min(
          100,
          (liveVectorSamples /
            Math.max(
              1,
              vectorPattern === "custom"
                ? vectorCustomCount
                : vectorScanSampleCount(vectorEdge, vectorScanPath)
            )) *
            100
        )
      : 0;
  const hasLoadedImage = Boolean(roi.imageDataUrl);
  const roiSelectionKey = roi.selection
    ? `${roi.selection.x_start}:${roi.selection.x_end}:${roi.selection.y_start}:${roi.selection.y_end}`
    : "";
  const activeSelection = draft ?? roi.selection;
  // Local pixel size: follows the selected partial ROI (including while it is
  // being dragged or resized) and defaults to the global one without a selection.
  const pixelSize = useMemo(
    () => selectionPixelSize(globalPixelSize, activeSelection, roi, configuredVectorEdge),
    [globalPixelSize, activeSelection, roi, configuredVectorEdge],
  );
  const roiModeLabel =
    roi.scanImageDataUrl !== null
      ? t("roi.canvasMode.scanPreview")
      : roi.imageKind === "lastScan"
      ? t("roi.canvasMode.scanPreview")
      : roi.imageKind === "file"
      ? t("roi.canvasMode.loadedPreview")
      : t("roi.canvasMode.selection");
  const imageSourceLabel =
    roi.scanImageDataUrl !== null
      ? t("roi.imageSource.lastScan")
      : roi.imageKind === "lastScan"
      ? t("roi.imageSource.lastScan")
      : roi.imageKind === "file"
      ? t("roi.imageSource.loaded")
      : null;
  const backgroundSource =
    backgroundImageUrl && backgroundImageUrl !== suppressedBackgroundUrl
      ? backgroundImageUrl
      : null;
  const imageSource =
    roi.scanImageDataUrl ?? (roi.imageKind === "lastScan"
      ? backgroundSource ?? roi.imageDataUrl
      : roi.imageDataUrl ?? backgroundSource);

  useEffect(() => {
    if (!imageSource) {
      imageRef.current = null;
      setImageNaturalSize(null);
      drawBaseCanvas();
      drawHighlightMask();
      drawAnnotationLayer();
      return;
    }
    const img = new Image();
    img.onload = () => {
      imageRef.current = img;
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      setImageNaturalSize((prev) => (prev && prev.width === width && prev.height === height ? prev : { width, height }));
      // A finished target gray run's image has arrived: paint from it again.
      if (targetGrayRunStatusRef.current !== "running") targetGrayLoopActiveRef.current = false;
      if (vectorPhase === "running") {
        drawBaseCanvas();
        drawHighlightMask();
        drawAnnotationLayer();
        return;
      }
      if (
        backgroundImageUrl &&
        imageSource === backgroundImageUrl &&
        roi.scanImageDataUrl === null &&
        promotedBackgroundRef.current !== backgroundImageUrl
      ) {
        const fillStyle = canvasRef.current
          ? getCssColor(canvasRef.current, "--c-bg-elev", "#11203a")
          : "#11203a";
        const dataUrl = imageToDataUrl(img, fillStyle);
        if (dataUrl) {
          promotedBackgroundRef.current = backgroundImageUrl;
          dispatch(
            updateROI({
              imageName: t("roi.imageName.lastScan"),
              imageDataUrl: dataUrl,
              imageKind: "lastScan",
            })
          );
        }
      }
      drawBaseCanvas();
      drawHighlightMask();
      drawAnnotationLayer();
    };
    img.onerror = () => {
      imageRef.current = null;
      setImageNaturalSize(null);
      drawBaseCanvas();
      drawHighlightMask();
      drawAnnotationLayer();
    };
    img.src = imageSource;
  }, [backgroundImageUrl, canvasResetToken, dispatch, imageSource, t, vectorPhase]);

  useEffect(() => {
    if (!workspaceActive) return;
    function onKeyUp(event: KeyboardEvent) {
      if (event.key !== "Control") return;
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
      setResizeTrace(null);
      setCtrlCursor(null);
      if (!resizeCornerRef.current) {
        resizeSelectionRef.current = null;
      }
    }

    window.addEventListener("keyup", onKeyUp);
    return () => window.removeEventListener("keyup", onKeyUp);
  }, [workspaceActive]);

  useEffect(() => {
    drawBaseCanvas();
    drawHighlightMask();
    drawLiveVectorOverlay();
    drawLiveScanPathOverlay();
    drawAnnotationLayer();
  }, [
    draft,
    grayScaleSelection,
    grayScaleSkipped,
    roi,
    tr.locale,
    liveVectorPreview,
    hideSelectionOverlay,
    processingPreview,
    processingFrame,
    processingEdge,
    processingFilled,
    processingCursor,
    processingROI,
    processingRegions,
    vectorRevision,
    vectorPhase,
    vectorCursor,
    vectorPattern,
    vectorEdge,
    vectorScanPath,
    vectorCustomPoints,
    vectorCustomCount,
    bytesReceived,
    chunksReceived,
    resizeTrace,
    calibrationLine,
    lut,
  ]);

  useEffect(() => {
    const canvas = scanPathCanvasRef.current;
    if (!canvas) return;
    const canvasContext = canvas.getContext("2d");
    if (!processingPreview) {
      canvasContext?.clearRect(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);
      return;
    }
    const visible = processingPreview === "raster" ? roi.raster_show_scan_path : roi.vector_show_scan_path;
    if (!visible) {
      canvasContext?.clearRect(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);
      return;
    }
    // A scan path is a live position aid. Once acquisition ends, the retained
    // cursor belongs to the previous scan and must not remain over the image.
    if (vectorPhase !== "running") {
      canvasContext?.clearRect(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);
      return;
    }
    const regions = processingRegions?.length ? processingRegions : [processingROI];
    // Acquisition display bounds are authoritative: drawn patterns remain on
    // screen when ROI Scan is off, but must not clip the full-field sweep.
    // Within an ROI, clip both the sweep and marker, including ring holes.
    const hasAcquisitionROI = processingROI !== null || Boolean(processingRegions?.length);
    const shapes = hasAcquisitionROI ? processingPatterns.specs.flatMap((spec) => {
      if (vectorPattern === "custom" && workflowCurrentId && !workflowCurrentId.startsWith(`${spec.key}:`)) return [];
      const instance = processingPatterns.instances[spec.key];
      return instance?.enabled !== false && instance?.roi ? [instance.roi] : [];
    }) : [];
    const clipPattern = shapes.length ? (ctx: CanvasRenderingContext2D) => {
      const image = imageWorldBounds(roi);
      const view = viewportBounds(roi);
      const x = (value: number) => worldToCanvasX(value, image, view);
      const y = (value: number) => worldToCanvasY(value, image, view);
      ctx.beginPath();
      for (const shape of shapes) {
        if ("points" in shape) {
          // Normalize winding so overlapping shapes form a union with ring holes.
          const area = shape.points.reduce((sum, a, i, points) => {
            const b = points[(i + 1) % points.length];
            return sum + x(a[0]) * y(b[1]) - x(b[0]) * y(a[1]);
          }, 0);
          const points = area < 0 ? [...shape.points].reverse() : shape.points;
          points.forEach(([px, py], i) => i ? ctx.lineTo(x(px), y(py)) : ctx.moveTo(x(px), y(py)));
          ctx.closePath();
        } else if ("cx" in shape) {
          const outer = "radius" in shape ? shape.radius : shape.r_outer;
          const ellipse = (radius: number, reverse = false) => {
            const rx = Math.abs(x(shape.cx + radius) - x(shape.cx));
            const ry = Math.abs(y(shape.cy + radius) - y(shape.cy));
            ctx.moveTo(x(shape.cx) + rx, y(shape.cy));
            ctx.ellipse(x(shape.cx), y(shape.cy), rx, ry, 0, 0, Math.PI * 2, reverse);
            ctx.closePath();
          };
          ellipse(outer);
          if ("r_inner" in shape && shape.r_inner > 0) ellipse(shape.r_inner, true);
        } else {
          ctx.rect(Math.min(x(shape.x_start), x(shape.x_end)), Math.min(y(shape.y_start), y(shape.y_end)),
            Math.abs(x(shape.x_end) - x(shape.x_start)), Math.abs(y(shape.y_end) - y(shape.y_start)));
        }
      }
      ctx.clip();
    } : undefined;
    const running = true;
    let animationFrame = 0;
    const draw = (now: number) => {
      const edge = Math.max(1, processingEdge);
      if (processingPreview === "vector" && vectorPattern === "custom") {
        paintCustomVectorScanOrderOverlay(canvas, edge, running ? Math.max(1, processingCursor) : processingCursor,
          vectorScanPath, vectorCustomRenderPoints, vectorCustomRenderInFrame ? null : processingROI, clipPattern);
        if (running) animationFrame = requestAnimationFrame(draw);
        return;
      }
      const sweepStart = Math.floor(Math.max(0, Math.ceil(processingCursor / regions.length) - 1) / edge) * edge;
      const cursor = running
        ? (sweepStart + Math.floor(((now % 800) / 800) * edge) + 1) * regions.length
        : processingCursor;
      paintVectorScanOrderOverlay(canvas, edge, cursor,
        processingPreview === "raster" ? "horizontal_sawtooth" : vectorScanPath, regions, clipPattern);
      if (running) animationFrame = requestAnimationFrame(draw);
    };
    draw(performance.now());
    return () => cancelAnimationFrame(animationFrame);
  }, [processingPreview, processingEdge, processingCursor, processingROI, processingRegions,
    vectorScanPath, vectorPattern, vectorCustomRenderPoints, vectorCustomRenderInFrame, workflowCurrentId, vectorPhase, roi, processingRoiKey]);

  // Action run toward the target gray level. Each pass compares every pixel
  // inside the ROI area with `selectedTargetGray` and decides its beam state
  // from its current gray: SKIP when at or below target (beam blanked, pixel
  // unchanged), SPOT when brighter (beam dwells, pixel steps down toward the
  // target). Passes repeat until every pixel is skipped. Spotted pixels are
  // painted on the mask layer each pass. Pixels outside the area are never
  // touched. The result then replaces the ROI image the canvas is showing.
  useEffect(() => {
    if (variant === "controls" || variant === "actions") return;
    if (targetGrayRun.status !== "running") return;
    const target = selectedTargetGray;
    const raw = rawCanvasRef.current;
    const rawCtx = raw?.getContext("2d", { willReadFrequently: true });
    const rect = selectionPixelRect();
    if (target === null || !imageRef.current || !raw || !rawCtx || !rect) {
      dispatch(finishROITargetGrayRun("idle"));
      return;
    }

    const working = rawCtx.getImageData(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);
    const updateScanImage = roi.scanImageDataUrl !== null;
    targetGrayLoopActiveRef.current = true;
    let passes = 0;
    let frame: number | null = null;
    let finished = false;

    const finish = (status: "completed" | "stopped") => {
      if (finished) return;
      finished = true;
      drawHighlightMask();
      if (status === "completed") {
        const dataUrl = raw.toDataURL("image/png");
        // Keep painting from the raw canvas until the new image has loaded.
        dispatch(updateROI(updateScanImage ? { scanImageDataUrl: dataUrl } : { imageDataUrl: dataUrl }));
      } else {
        targetGrayLoopActiveRef.current = false;
        // The raw copy holds the partial update; re-measure it from the image.
        rawImageRef.current = null;
        drawBaseCanvas();
      }
      dispatch(finishROITargetGrayRun(status));
    };

    // Per-pixel beam decision of the current pass (1 = SPOT, 0 = SKIP).
    const decisions = new Uint8Array(ROI_CANVAS_EDGE * ROI_CANVAS_EDGE);
    const showDecisions = (shown: ImageData) => {
      // Paint the pixels the beam spotted this pass; skipped pixels stay clear.
      const maskCtx = maskCanvasRef.current?.getContext("2d");
      if (!maskCtx) return;
      maskCtx.clearRect(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);
      const overlay = maskCtx.createImageData(rect.width, rect.height);
      for (let y = 0; y < rect.height; y++) {
        for (let x = 0; x < rect.width; x++) {
          const src = ((rect.top + y) * ROI_CANVAS_EDGE + rect.left + x);
          if (decisions[src] !== 1) continue;
          const gray = lut[shown.data[src * 4]];
          const tinted = tintBeamHitPixel(gray, gray, gray);
          const o = (y * rect.width + x) * 4;
          overlay.data[o] = tinted.r;
          overlay.data[o + 1] = tinted.g;
          overlay.data[o + 2] = tinted.b;
          overlay.data[o + 3] = Math.round(tinted.a * 0.55);
        }
      }
      maskCtx.putImageData(overlay, rect.left, rect.top);
    };

    const runPass = () => {
      frame = null;
      const pass = stepTowardTargetGray(working.data, ROI_CANVAS_EDGE, rect, target, undefined, decisions);
      passes += 1;
      rawCtx.putImageData(working, 0, 0, rect.left, rect.top, rect.width, rect.height);
      drawBaseCanvas();
      showDecisions(working);
      dispatch(roiTargetGrayRunProgress({ passes, spot: pass.spot, skip: pass.skip }));
      if (pass.remaining === 0) {
        finish("completed");
        return;
      }
      frame = window.requestAnimationFrame(runPass);
    };
    frame = window.requestAnimationFrame(runPass);

    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      // Stopped (Stop button, selection change, unmount) before converging:
      // drop the partial update and show the image as it was.
      if (!finished) finish("stopped");
    };
    // Restart only for a new run request; the loop reads the rest once.
  }, [targetGrayRun.token, targetGrayRun.status === "running"]);

  useEffect(() => {
    if (graySelectionResetToken <= 0) return;
    capturedLiveVectorKeyRef.current = null;
    imageRef.current = null;
    setCanvasResetToken((n) => n + 1);

    const live = liveCanvasRef.current;
    const liveCtx = live?.getContext("2d");
    if (live && liveCtx) {
      liveCtx.clearRect(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);
    }
    drawBaseCanvas();
    drawHighlightMask();
    drawAnnotationLayer();
  }, [graySelectionResetToken]);

  useEffect(() => {
    if (
      !liveVectorPreview ||
      vectorPhase !== "completed" ||
      vectorPattern !== "custom" ||
      vectorCustomCount <= 0 ||
      !retainVectorFeedbackOnComplete ||
      grayScaleSelection === null ||
      grayScaleSkipped === null
    ) {
      if (vectorPhase !== "completed") {
        capturedCompletedVectorRef.current = null;
      }
      return;
    }

  const captureKey = [
      vectorCustomCount,
      grayScaleSelection[0],
      grayScaleSelection[1],
      String(grayScaleSkipped),
    ].join(":");
    if (capturedCompletedVectorRef.current === captureKey) return;

    const frame = window.requestAnimationFrame(() => {
      // Capture the raw image, not the wedge-stretched display, so the stored
      // scan image is never stretched twice.
      const base = imageRef.current && rawCanvasRef.current ? rawCanvasRef.current : canvasRef.current;
      const mask = maskCanvasRef.current;
      const live = liveCanvasRef.current;
      if (!base || !mask || !live) return;

      const composed = document.createElement("canvas");
      composed.width = ROI_CANVAS_EDGE;
      composed.height = ROI_CANVAS_EDGE;
      const ctx = composed.getContext("2d");
      if (!ctx) return;
      ctx.drawImage(base, 0, 0);
      ctx.drawImage(mask, 0, 0);
      ctx.drawImage(live, 0, 0);

      capturedCompletedVectorRef.current = captureKey;
      dispatch(updateROI({ scanImageDataUrl: composed.toDataURL("image/png") }));
    });

    return () => window.cancelAnimationFrame(frame);
  }, [
    liveVectorPreview,
    vectorPhase,
    vectorPattern,
    vectorCustomCount,
    retainVectorFeedbackOnComplete,
    grayScaleSelection,
    grayScaleSkipped,
    dispatch,
  ]);

  useEffect(() => {
    if (!liveVectorPreview || vectorPattern !== "custom" || vectorCustomCount <= 0) {
      capturedLiveVectorKeyRef.current = null;
      capturedCompletedVectorRef.current = null;
    }
  }, [liveVectorPreview, vectorPattern, vectorCustomCount]);

  useEffect(() => {
    if (!dragStartRef.current) {
      setDraft((current) => current === null ? current : null);
    }
  }, [roiSelectionKey]);

  useEffect(() => {
    if (!workspaceActive) return;
    if (!activeHandle) return;
    const handle = activeHandle;

    function onPointerMove(event: PointerEvent) {
      event.preventDefault();
      updateCalibrationViewport(handle, event.clientX, event.clientY);
    }

    function onPointerUp() {
      setActiveHandle(null);
    }

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp, { once: true });
    window.addEventListener("pointercancel", onPointerUp, { once: true });
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
      window.removeEventListener("pointercancel", onPointerUp);
    };
  }, [activeHandle, roi, workspaceActive]);

  /** Drop the loaded image and everything derived from it (regions, selection). */
  function clearLoadedImage() {
    clearBitmapSelectionCache();
    stopScanActions(workspace);
    setDraft(null);
    imageRef.current = null;
    promotedBackgroundRef.current = null;
    setSuppressedBackgroundUrl(backgroundImageUrl);
    setImageNaturalSize(null);
    setCanvasResetToken((token) => token + 1);
    dispatch(clearROISelection());
    dispatch(clearSelectedTargetGrayPoint());
    dispatch(
      updateROI({
        imageName: "No image selected",
        imageDataUrl: null,
        imageKind: "none",
        imageBounds: null,
        scanImageDataUrl: null,
        roiScanResultUrl: null,
        selection: null,
        scan_regions: [],
        active_scan_region: null,
        roi_scan_enabled: false,
      })
    );
    onImageChange?.(null);
  }

  function loadFile(file: File) {
    clearLoadedImage();

    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        const imageUrl = reader.result;
        clearBitmapSelectionCache();
        setDraft(null);
        setSuppressedBackgroundUrl(null);
        dispatch(
          updateROI({
            imageName: file.name,
            imageDataUrl: imageUrl,
            imageKind: "file",
            imageBounds: null,
            scan_regions: [],
            active_scan_region: null,
            roi_scan_enabled: false,
            roiScanResultUrl: null,
          })
        );
        onImageChange?.(imageUrl);
      }
    };
    reader.readAsDataURL(file);
  }

  function canvasPointFromClient(clientX: number, clientY: number, clampToSelection = true) {
    const canvas = canvasRef.current!;
    const r = canvas.getBoundingClientRect();
    const raw = {
      x: clampViewportCoordinate(((clientX - r.left) / r.width) * ROI_CANVAS_EDGE, 0, ROI_CANVAS_EDGE),
      y: clampViewportCoordinate(((clientY - r.top) / r.height) * ROI_CANVAS_EDGE, 0, ROI_CANVAS_EDGE),
    };
    // Pointer coordinates arrive in the oriented display space. Convert them
    // back to the image's source space before mapping to ROI/world coordinates.
    if (canvasTransforms.xflip) raw.x = ROI_CANVAS_EDGE - raw.x;
    if (canvasTransforms.yflip) raw.y = ROI_CANVAS_EDGE - raw.y;
    if (canvasTransforms.rotate90) {
      [raw.x, raw.y] = [raw.y, ROI_CANVAS_EDGE - raw.x];
    }
    return clampToSelection ? clampCanvasPointToViewport(raw, viewportBounds(roi)) : raw;
  }

  function canvasPoint(e: React.PointerEvent<HTMLElement>) {
    return canvasPointFromClient(e.clientX, e.clientY, true);
  }

  function rawCanvasPoint(e: React.PointerEvent<HTMLElement>) {
    return canvasPointFromClient(e.clientX, e.clientY, false);
  }

  /** Raw gray value (and canvas pixel) under a client point, or null without a loaded image. */
  function rawGrayAtClient(clientX: number, clientY: number): { value: number; x: number; y: number } | null {
    if (!imageRef.current || !canvasRef.current) return null;
    const raw = rawCanvasRef.current;
    const ctx = raw?.getContext("2d", { willReadFrequently: true });
    if (!raw || !ctx) return null;
    const p = canvasPointFromClient(clientX, clientY, false);
    const x = Math.min(ROI_CANVAS_EDGE - 1, Math.max(0, Math.floor(p.x)));
    const y = Math.min(ROI_CANVAS_EDGE - 1, Math.max(0, Math.floor(p.y)));
    const value = grayAt(ctx.getImageData(x, y, 1, 1).data, 1, 1, 0, 0);
    return value === null ? null : { value, x, y };
  }

  /** The committed ROI area as an integer pixel rectangle on the ROI canvas. */
  function selectionPixelRect() {
    const selection = roi.selection;
    if (!selection) return null;
    const bounds = viewportBounds(roi);
    const imageBounds = imageWorldBounds(roi);
    const x0 = worldToCanvasX(selection.x_start, imageBounds, bounds);
    const x1 = worldToCanvasX(selection.x_end, imageBounds, bounds);
    const y0 = worldToCanvasY(selection.y_start, imageBounds, bounds);
    const y1 = worldToCanvasY(selection.y_end, imageBounds, bounds);
    return clipPixelRect(
      {
        left: Math.min(x0, x1),
        top: Math.min(y0, y1),
        width: Math.abs(x1 - x0),
        height: Math.abs(y1 - y0),
      },
      ROI_CANVAS_EDGE,
      ROI_CANVAS_EDGE,
    );
  }

  function toDut(point: { x: number; y: number }) {
    return canvasPointToWorld(point, imageWorldBounds(roi), viewportBounds(roi));
  }

  function calibrationWorldPoint(point: { x: number; y: number }) {
    return { x: point.x / ROI_CANVAS_EDGE * (roi.x_end - roi.x_origin), y: point.y / ROI_CANVAS_EDGE * (roi.y_end - roi.y_origin) };
  }

  function rectFromPoints(a: { x: number; y: number }, b: { x: number; y: number }): ROIRequest {
    const p0 = toDut(a);
    const p1 = toDut(b);
    return {
      x_start: Math.min(p0.x, p1.x),
      x_end: Math.max(p0.x, p1.x),
      y_start: Math.min(p0.y, p1.y),
      y_end: Math.max(p0.y, p1.y),
    };
  }

  function selectionCornerAt(point: { x: number; y: number }): ROISelectionCorner | null {
    const selected = roi.selection;
    if (!selected) return null;
    const bounds = viewportBounds(roi);
    const imageBounds = imageWorldBounds(roi);
    const x0 = worldToCanvasX(selected.x_start, imageBounds, bounds);
    const x1 = worldToCanvasX(selected.x_end, imageBounds, bounds);
    const y0 = worldToCanvasY(selected.y_start, imageBounds, bounds);
    const y1 = worldToCanvasY(selected.y_end, imageBounds, bounds);
    const corners: Array<{ corner: ROISelectionCorner; x: number; y: number }> = [
      { corner: "top-left", x: x0, y: y0 },
      { corner: "top-right", x: x1, y: y0 },
      { corner: "bottom-left", x: x0, y: y1 },
      { corner: "bottom-right", x: x1, y: y1 },
    ];
    let nearest: ROISelectionCorner | null = null;
    let nearestDistance = Number.POSITIVE_INFINITY;
    for (const item of corners) {
      const distance = Math.hypot(point.x - item.x, point.y - item.y);
      if (distance < nearestDistance) {
        nearest = item.corner;
        nearestDistance = distance;
      }
    }
    return nearestDistance <= ROI_CORNER_DRAG_THRESHOLD ? nearest : null;
  }

  function cornerCanvasPoint(corner: ROISelectionCorner): { x: number; y: number } | null {
    const selected = resizeSelectionRef.current ?? roi.selection;
    if (!selected) return null;
    const bounds = viewportBounds(roi);
    const imageBounds = imageWorldBounds(roi);
    const trace = resizeTrace?.corner === corner ? resizeTrace.point : null;
    switch (corner) {
      case "top-left":
        return {
          x: trace ? trace.x : worldToCanvasX(selected.x_start, imageBounds, bounds),
          y: trace ? trace.y : worldToCanvasY(selected.y_start, imageBounds, bounds),
        };
      case "top-right":
        return {
          x: trace ? trace.x : worldToCanvasX(selected.x_end, imageBounds, bounds),
          y: trace ? trace.y : worldToCanvasY(selected.y_start, imageBounds, bounds),
        };
      case "bottom-left":
        return {
          x: trace ? trace.x : worldToCanvasX(selected.x_start, imageBounds, bounds),
          y: trace ? trace.y : worldToCanvasY(selected.y_end, imageBounds, bounds),
        };
      case "bottom-right":
        return {
          x: trace ? trace.x : worldToCanvasX(selected.x_end, imageBounds, bounds),
          y: trace ? trace.y : worldToCanvasY(selected.y_end, imageBounds, bounds),
        };
    }
  }

  function rectFromCornerDrag(corner: ROISelectionCorner, point: { x: number; y: number }): ROIRequest | null {
    const selected = resizeSelectionRef.current ?? roi.selection;
    if (!selected) return null;
    const moving = toDut(point);
    const fixed = {
      "top-left": { x: selected.x_end, y: selected.y_end },
      "top-right": { x: selected.x_start, y: selected.y_end },
      "bottom-left": { x: selected.x_end, y: selected.y_start },
      "bottom-right": { x: selected.x_start, y: selected.y_start },
    } satisfies Record<ROISelectionCorner, { x: number; y: number }>;
    return {
      x_start: Math.min(fixed[corner].x, moving.x),
      x_end: Math.max(fixed[corner].x, moving.x),
      y_start: Math.min(fixed[corner].y, moving.y),
      y_end: Math.max(fixed[corner].y, moving.y),
    };
  }

  function beginCornerResize(
    corner: ROISelectionCorner,
    event: React.PointerEvent<HTMLElement>
  ) {
    if (disabled || targetGrayRunning || roi.calibration_enabled) return;
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    resizeCleanupRef.current?.();
    resizeCleanupRef.current = null;
    resizeCornerRef.current = corner;
    resizeSelectionRef.current = roi.selection;
    dragStartRef.current = null;
    const p = canvasPoint(event);
    setResizeTrace({ corner, point: p });
    setCtrlCursor({ x: p.x, y: p.y, captured: true });
    const d = toDut(p);
    setTip({ x: event.clientX, y: event.clientY, text: coordinateReadout(d) });
    const onMove = (moveEvent: PointerEvent) => {
      if (resizeCornerRef.current !== corner) return;
      moveEvent.preventDefault();
      const p = canvasPointFromClient(moveEvent.clientX, moveEvent.clientY, false);
      setResizeTrace({ corner, point: p });
      setCtrlCursor({ x: p.x, y: p.y, captured: true });
      const dMove = toDut(p);
      setTip({ x: moveEvent.clientX, y: moveEvent.clientY, text: coordinateReadout(dMove) });
    };

    const onUp = (upEvent: PointerEvent) => {
      if (resizeCornerRef.current !== corner) return;
      upEvent.preventDefault();
      const p = canvasPointFromClient(upEvent.clientX, upEvent.clientY, false);
      const next = rectFromCornerDrag(corner, p);
      resizeCornerRef.current = null;
      resizeSelectionRef.current = null;
      dragStartRef.current = null;
      setResizeTrace(null);
      setDraft(null);
      setCtrlCursor(null);
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
      if (next) {
        clearBitmapSelectionCache();
        dispatch(updateROI({ selection: next }));
      }
      setTip(null);
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp, { once: true });
    resizeCleanupRef.current = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }

  function drawBaseCanvas() {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);

    const img = imageRef.current;
    syncRawImage(img);
    if (img) {
      // While the target gray loop runs, the raw canvas holds the image being
      // updated; paint that so a re-render mid-loop does not revert it.
      const source = targetGrayLoopActiveRef.current && rawCanvasRef.current ? rawCanvasRef.current : img;
      ctx.drawImage(source, 0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);
      applyLevelsToCanvas(canvas, levels);
    } else {
      ctx.fillStyle = getCssColor(canvas, "--c-bg-elev", "#11203a");
      ctx.fillRect(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);
    }

    if (processingPreview && processingFilled > 0 && processingEdge > 0) {
      // Sample into the displayed canvas size, rather than copying a multi-
      // megapixel scan buffer for every incoming packet. Unacquired pixels
      // stay transparent so the selected source remains visible underneath.
      const live = processingCanvasRef.current ?? document.createElement("canvas");
      processingCanvasRef.current = live;
      live.width = live.height = ROI_CANVAS_EDGE;
      const liveContext = live.getContext("2d");
      if (liveContext) {
        const pixels = liveContext.createImageData(ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);
        const filled = Math.min(processingFilled, processingFrame.length);
        for (let y = 0; y < ROI_CANVAS_EDGE; y++) {
          const row = Math.floor(y * processingEdge / ROI_CANVAS_EDGE) * processingEdge;
          for (let x = 0; x < ROI_CANVAS_EDGE; x++) {
            const source = row + Math.floor(x * processingEdge / ROI_CANVAS_EDGE);
            if (source >= filled) continue;
            const offset = (y * ROI_CANVAS_EDGE + x) * 4;
            const gray = Math.min(255, processingFrame[source] >>> 8);
            pixels.data[offset] = pixels.data[offset + 1] = pixels.data[offset + 2] = lut[gray];
            pixels.data[offset + 3] = 255;
          }
        }
        liveContext.putImageData(pixels, 0, 0);
        ctx.drawImage(live, 0, 0);
      }
    }
    if (sharpness > 0) {
      const image = ctx.getImageData(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);
      sharpenGrayImage(image.data, image.width, image.height, sharpness);
      ctx.putImageData(image, 0, 0);
    }
    schedulePatternAverages();
  }

  function schedulePatternAverages() {
    if (!processingPreview) return;
    averageQueueRef.current ??= createIdleWorkQueue();
    averageQueueRef.current.schedule(updatePatternAverages);
  }

  function* updatePatternAverages(): Generator<void, void> {
    if (!processingPreview || !processingPatterns.specs.some(spec => processingPatterns.instances[spec.key]?.roi)) return;
    const key = measurementKey;
    if (measurementKeyRef.current !== key) return;
    const raw = imageRef.current ? rawCanvasRef.current : null;
    const data = raw?.getContext("2d", { willReadFrequently: true })?.getImageData(0, 0, raw.width, raw.height);
    yield;
    const width = processingFilled > 0 ? processingEdge : (data?.width ?? 0);
    const height = processingFilled > 0 ? processingEdge : (data?.height ?? 0);
    const values: Record<string, number | null> = {};
    for (const spec of processingPatterns.specs) {
      const inst = processingPatterns.instances[spec.key];
      if (!inst) continue;
      const steps = inst.roi && width > 0 ? patternAvgGraySteps(inst.roi, MODEL_REGISTRY[spec.model], width, height,
        imageWorldBounds(roi), (index) => {
          if (processingFilled > 0 && index < processingFilled) return Math.min(255, processingFrame[index] >>> 8);
          if (!data) return null;
          const x = index % width, y = Math.floor(index / width);
          const i = (Math.floor(y * data.height / height) * data.width + Math.floor(x * data.width / width)) * 4;
          return data.data[i + 3] ? pixelGray(data.data[i], data.data[i + 1], data.data[i + 2]) : null;
        }, inst.parameters) : null;
      let value: number | null = null;
      if (steps) {
        let next = steps.next();
        while (!next.done) {
          yield;
          if (measurementKeyRef.current !== key) return;
          next = steps.next();
        }
        value = next.value;
      }
      values[spec.key] = value;
    }
    if (measurementKeyRef.current === key && Object.keys(values).length) dispatch(setPatternAvgGray(values));
  }

  /** Keep the raw copy and the wedge histogram in step with the current image. */
  function syncRawImage(img: HTMLImageElement | null) {
    if (rawImageRef.current === img) return;
    rawImageRef.current = img;
    if (!img) {
      setGrayHist(null);
      return;
    }
    const raw = rawCanvasRef.current ?? document.createElement("canvas");
    rawCanvasRef.current = raw;
    const measured = measureGrayImage(img, raw);
    setGrayHist(measured ? measured.histogram : null);
  }

  function drawHighlightMask() {
    const canvas = maskCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);

    const img = imageRef.current;
    const activeSelection = draft ?? roi.selection;
    if (!img || grayScaleSelection === null || !activeSelection || roi.calibration_enabled) {
      return;
    }

    const bounds = viewportBounds(roi);
    const imageBounds = imageWorldBounds(roi);
    const x0 = worldToCanvasX(activeSelection.x_start, imageBounds, bounds);
    const x1 = worldToCanvasX(activeSelection.x_end, imageBounds, bounds);
    const y0 = worldToCanvasY(activeSelection.y_start, imageBounds, bounds);
    const y1 = worldToCanvasY(activeSelection.y_end, imageBounds, bounds);
    const left = Math.max(0, Math.min(x0, x1));
    const top = Math.max(0, Math.min(y0, y1));
    const width = Math.max(0, Math.abs(x1 - x0));
    const height = Math.max(0, Math.abs(y1 - y0));
    if (width <= 0 || height <= 0) return;

    ctx.drawImage(img, 0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);
    const image = ctx.getImageData(left, top, width, height);
    const data = image.data;
    const spotMode = grayScaleSkipped === false;

    for (let i = 0; i < data.length; i += 4) {
      const alpha = data[i + 3];
      if (alpha === 0) continue;
      const value = data[i];
      const selected = grayScaleSelectionContains(grayScaleSelection, value);
      if (!selected) {
        data[i + 3] = 0;
        continue;
      }

      // Selection above used the raw gray value; the tint is computed from the
      // gray the operator sees (wedge-stretched) so it blends with the display.
      const isGray = data[i] === data[i + 1] && data[i] === data[i + 2];
      const shown = isGray ? lut[value] : value;
      const sr = isGray ? shown : data[i];
      const sg = isGray ? shown : data[i + 1];
      const sb = isGray ? shown : data[i + 2];
      const tinted = spotMode ? tintBeamHitPixel(sr, sg, sb) : tintHighlighterPixel(sr, sg, sb);
      data[i] = tinted.r;
      data[i + 1] = tinted.g;
      data[i + 2] = tinted.b;
      data[i + 3] = tinted.a;
    }

    ctx.putImageData(image, left, top);
  }

  function drawLiveVectorOverlay() {
    const canvas = liveCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const keepCompletedOverlay = roi.scanImageDataUrl !== null && vectorPhase === "completed";
    if (!keepCompletedOverlay) {
      ctx.clearRect(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);
    }
    if (
      !liveVectorPreview ||
      vectorPattern !== "custom" ||
      !vectorCustomPoints ||
      !roi.selection ||
      grayScaleSkipped === null ||
      grayScaleSelection === null
    ) {
      return;
    }

    const limit = Math.min(liveVectorSamples, vectorCustomPoints.length / 2, vectorCustomCount);
    if (limit <= 0) return;

    const pointBounds = pointArrayBounds(vectorCustomPoints);
    const selection = roi.selection;
    const worldXSpan = Math.max(1e-6, selection.x_end - selection.x_start);
    const worldYSpan = Math.max(1e-6, selection.y_end - selection.y_start);
    const pointXSpan = Math.max(1e-6, pointBounds.x1 - pointBounds.x0);
    const pointYSpan = Math.max(1e-6, pointBounds.y1 - pointBounds.y0);
    // Beam-on decisions use the raw gray values, not the wedge-stretched display.
    const sourceCanvas = imageRef.current && rawCanvasRef.current ? rawCanvasRef.current : canvasRef.current;
    const sourceCtx = sourceCanvas?.getContext("2d");
    if (!sourceCanvas || !sourceCtx) return;
    const sourceData = sourceCtx.getImageData(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE).data;
    const points: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < limit; i++) {
      const x = vectorCustomPoints[2 * i] | 0;
      const y = vectorCustomPoints[2 * i + 1] | 0;
      const worldX = selection.x_start + ((x - pointBounds.x0) / pointXSpan) * worldXSpan;
      const worldY = selection.y_start + ((y - pointBounds.y0) / pointYSpan) * worldYSpan;
      const imageBounds = imageWorldBounds(roi);
      const canvasX = Math.round(worldToCanvasX(worldX, imageBounds, viewportBounds(roi)));
      const canvasY = Math.round(worldToCanvasY(worldY, imageBounds, viewportBounds(roi)));
      if (canvasX < 0 || canvasX >= ROI_CANVAS_EDGE || canvasY < 0 || canvasY >= ROI_CANVAS_EDGE) continue;
      const srcIdx = (canvasY * ROI_CANVAS_EDGE + canvasX) * 4;
      const value = sourceData[srcIdx] ?? 0;
      const selected = grayScaleSelectionContains(grayScaleSelection, value);
      const beamOn = grayScaleSkipped === false ? selected : !selected;
      if (!beamOn) continue;
      points.push({ x: canvasX, y: canvasY });
    }

    if (points.length === 0) {
      if (!keepCompletedOverlay) ctx.clearRect(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);
      return;
    }

    const dotRadius = Math.max(1.4, Math.min(2.4, ROI_CANVAS_EDGE / 1024));
    ctx.save();
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "rgba(100, 0, 0, 0.5732)";
    ctx.strokeStyle = "rgba(246, 8, 8, 0.44)";
    ctx.lineWidth = 0.75;
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      ctx.beginPath();
      ctx.arc(p.x + 0.5, p.y + 0.5, dotRadius, 0, Math.PI * 2);
      ctx.fill();
    }

    const last = points[points.length - 1];
    ctx.beginPath();
    ctx.arc(last.x + 0.5, last.y + 0.5, dotRadius + 0.8, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  function drawLiveScanPathOverlay() {
    // The Processing view owns a full-field/ROI scan overlay independently
    // of the legacy single-selection vector preview below.
    if (processingPreview) return;
    const canvas = scanPathCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);
    if (
      !liveVectorPreview ||
      !roi.vector_show_scan_path ||
      !roi.selection ||
      liveVectorSamples <= 0
    ) {
      return;
    }

    const selection = roi.selection;
    const bounds = viewportBounds(roi);
    const imageBounds = imageWorldBounds(roi);
    const customBounds = vectorCustomPoints ? pointArrayBounds(vectorCustomPoints) : null;
    const customXSpan = customBounds ? Math.max(1e-6, customBounds.x1 - customBounds.x0) : 1;
    const customYSpan = customBounds ? Math.max(1e-6, customBounds.y1 - customBounds.y0) : 1;
    const worldXSpan = Math.max(1e-6, selection.x_end - selection.x_start);
    const worldYSpan = Math.max(1e-6, selection.y_end - selection.y_start);

    const pointAt = (index: number): { x: number; y: number } | null => {
      let worldX: number;
      let worldY: number;
      if (vectorPattern === "custom") {
        if (!vectorCustomPoints || !customBounds || index >= vectorCustomCount) return null;
        const x = vectorCustomPoints[2 * index];
        const y = vectorCustomPoints[2 * index + 1];
        worldX = selection.x_start + ((x - customBounds.x0) / customXSpan) * worldXSpan;
        worldY = selection.y_start + ((y - customBounds.y0) / customYSpan) * worldYSpan;
      } else {
        const point = vectorScanSamplePixel(index, vectorEdge, vectorScanPath);
        if (!point) return null;
        worldX = selection.x_start + (point.x / Math.max(1, vectorEdge - 1)) * worldXSpan;
        worldY = selection.y_start + (point.y / Math.max(1, vectorEdge - 1)) * worldYSpan;
      }
      return {
        x: worldToCanvasX(worldX, imageBounds, bounds),
        y: worldToCanvasY(worldY, imageBounds, bounds),
      };
    };

    const limit = vectorPattern === "custom"
      ? Math.min(liveVectorSamples, vectorCustomCount)
      : Math.min(liveVectorSamples, vectorScanSampleCount(vectorEdge, vectorScanPath));
    const first = Math.max(0, limit - Math.min(160, Math.max(24, vectorEdge >> 2)));
    ctx.save();
    ctx.strokeStyle = "rgba(111, 190, 211, 0.18)";
    ctx.lineWidth = 0.55;
    ctx.beginPath();
    let started = false;
    for (let index = first; index < limit; index++) {
      const point = pointAt(index);
      if (!point) continue;
      if (!started) {
        ctx.moveTo(point.x, point.y);
        started = true;
      } else {
        ctx.lineTo(point.x, point.y);
      }
    }
    ctx.stroke();

    const current = pointAt(limit - 1);
    if (current) {
      ctx.fillStyle = "rgba(151, 210, 224, 0.48)";
      ctx.beginPath();
      ctx.arc(current.x, current.y, 1.15, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "rgba(151, 210, 224, 0.42)";
      ctx.lineWidth = 0.6;
      ctx.beginPath();
      ctx.arc(current.x, current.y, 1.3, 0, Math.PI * 2);
      ctx.moveTo(current.x - 2.3, current.y);
      ctx.lineTo(current.x + 2.3, current.y);
      ctx.moveTo(current.x, current.y - 2.3);
      ctx.lineTo(current.x, current.y + 2.3);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawAnnotationLayer() {
    const canvas = annotationCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE);

    if (roi.calibration_enabled) {
      drawCalibrationViewport(ctx, roi);
    } else {
      ctx.save();
      ctx.strokeStyle = "rgba(95, 184, 255, 0.85)";
      ctx.fillStyle = "rgba(230, 238, 249, 0.92)";
      ctx.lineWidth = 1;
      ctx.font = ROI_AXIS_FONT;
      drawScale(ctx, roi, unitLabel(roi.scale_unit));
      ctx.restore();
    }

    const selected = roi.calibration_enabled || hideSelectionOverlay ? null : roi.selection;
    if (selected) {
      if (resizeTrace && resizeSelectionRef.current) {
        drawSelectionTrace(ctx, resizeSelectionRef.current, resizeTrace, roi);
      } else if (draft) {
        drawSelection(ctx, draft, roi);
      } else {
        drawSelection(ctx, selected, roi);
      }
    }
  }

  function drawSelection(ctx: CanvasRenderingContext2D, selected: ROIRequest, nextROI: ROIState) {
    const bounds = viewportBounds(nextROI);
    const imageBounds = imageWorldBounds(nextROI);
    const x0 = worldToCanvasX(selected.x_start, imageBounds, bounds);
    const x1 = worldToCanvasX(selected.x_end, imageBounds, bounds);
    const y0 = worldToCanvasY(selected.y_start, imageBounds, bounds);
    const y1 = worldToCanvasY(selected.y_end, imageBounds, bounds);
    ctx.save();
    ctx.strokeStyle = "#ff2d2d";
    ctx.fillStyle = "#ff2d2d";
    ctx.lineWidth = 0.75;
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.restore();
  }

  function drawSelectionTrace(
    ctx: CanvasRenderingContext2D,
    selected: ROIRequest,
    trace: { corner: ROISelectionCorner; point: { x: number; y: number } },
    nextROI: ROIState
  ) {
    const bounds = viewportBounds(nextROI);
    const imageBounds = imageWorldBounds(nextROI);
    const corners = {
      "top-left": {
        moved: { x: selected.x_start, y: selected.y_start },
        adjacent: [
          { x: selected.x_end, y: selected.y_start },
          { x: selected.x_start, y: selected.y_end },
        ],
      },
      "top-right": {
        moved: { x: selected.x_end, y: selected.y_start },
        adjacent: [
          { x: selected.x_start, y: selected.y_start },
          { x: selected.x_end, y: selected.y_end },
        ],
      },
      "bottom-left": {
        moved: { x: selected.x_start, y: selected.y_end },
        adjacent: [
          { x: selected.x_start, y: selected.y_start },
          { x: selected.x_end, y: selected.y_end },
        ],
      },
      "bottom-right": {
        moved: { x: selected.x_end, y: selected.y_end },
        adjacent: [
          { x: selected.x_end, y: selected.y_start },
          { x: selected.x_start, y: selected.y_end },
        ],
      },
    }[trace.corner];

    ctx.save();
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = "rgba(124, 255, 107, 0.95)";
    ctx.fillStyle = "rgba(124, 255, 107, 0.95)";
    ctx.lineWidth = 1.25;
    ctx.beginPath();
    ctx.moveTo(worldToCanvasX(corners.moved.x, imageBounds, bounds), worldToCanvasY(corners.moved.y, imageBounds, bounds));
    ctx.lineTo(trace.point.x, trace.point.y);
    ctx.moveTo(trace.point.x, trace.point.y);
    ctx.lineTo(worldToCanvasX(corners.adjacent[0].x, imageBounds, bounds), worldToCanvasY(corners.adjacent[0].y, imageBounds, bounds));
    ctx.moveTo(trace.point.x, trace.point.y);
    ctx.lineTo(worldToCanvasX(corners.adjacent[1].x, imageBounds, bounds), worldToCanvasY(corners.adjacent[1].y, imageBounds, bounds));
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(trace.point.x, trace.point.y, 3, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  function selectionHintPosition(selected: ROIRequest) {
    const bounds = viewportBounds(roi);
    const imageBounds = imageWorldBounds(roi);
    const x0 = worldToCanvasX(selected.x_start, imageBounds, bounds);
    const x1 = worldToCanvasX(selected.x_end, imageBounds, bounds);
    const y0 = worldToCanvasY(selected.y_start, imageBounds, bounds);
    return {
      left: ((Math.min(x0, x1) + Math.max(x0, x1)) / 2 / ROI_CANVAS_EDGE) * 100,
      top: (Math.max(0, Math.min(y0, worldToCanvasY(selected.y_end, imageBounds, bounds)) - 16) / ROI_CANVAS_EDGE) * 100,
    };
  }

  function selectionHintText(selected: ROIRequest) {
    return (
      <>
        <span>Press ctrl to drag a corner</span>
        <span>
          {coordinatePointReadout({ x: selected.x_start, y: selected.y_start })} -{" "}
          {coordinatePointReadout({ x: selected.x_end, y: selected.y_end })}
        </span>
        {pixelSize && <span>{t("canvas.meta.pixelSize")}: {formatPixelSize(pixelSize)}</span>}
      </>
    );
  }

  function drawCalibrationViewport(ctx: CanvasRenderingContext2D, nextROI: ROIState) {
    const bounds = viewportBounds(nextROI, "draft");
    ctx.save();
    ctx.fillStyle = "rgba(3, 7, 18, 0.6)";
    ctx.fillRect(0, 0, ROI_CANVAS_EDGE, bounds.top);
    ctx.fillRect(0, bounds.bottom, ROI_CANVAS_EDGE, ROI_CANVAS_EDGE - bounds.bottom);
    ctx.fillRect(0, bounds.top, bounds.left, bounds.height);
    ctx.fillRect(bounds.right, bounds.top, ROI_CANVAS_EDGE - bounds.right, bounds.height);
    ctx.strokeStyle = "lawngreen";
    ctx.lineWidth = 0.2;
    ctx.strokeRect(bounds.left, bounds.top, bounds.width, bounds.height);
    if (calibrationLine) {
      ctx.strokeStyle = "#ff0000";
      ctx.lineWidth = 0.8;
      ctx.beginPath();
      ctx.moveTo(calibrationLine.start.x, calibrationLine.start.y);
      ctx.lineTo(calibrationLine.end.x, calibrationLine.end.y);
      ctx.stroke();
    }
    ctx.restore();
  }

  function updateCalibrationViewport(handle: CalibrationHandle, clientX: number, clientY: number) {
    const wrap = canvasWrapRef.current;
    if (!wrap) return;
    const rect = wrap.getBoundingClientRect();
    const rawX = ((clientX - rect.left) / rect.width) * ROI_CANVAS_EDGE;
    const rawY = ((clientY - rect.top) / rect.height) * ROI_CANVAS_EDGE;

    if (handle === "x-start") {
      dispatch(
        updateROI({
          calibration_viewport_x_start: clampViewportCoordinate(
            rawX,
            0,
            roi.calibration_viewport_x_end - ROI_VIEWPORT_MIN_SPAN
          ),
        })
      );
      return;
    }
    if (handle === "x-end") {
      dispatch(
        updateROI({
          calibration_viewport_x_end: clampViewportCoordinate(
            rawX,
            roi.calibration_viewport_x_start + ROI_VIEWPORT_MIN_SPAN,
            ROI_CANVAS_EDGE
          ),
        })
      );
      return;
    }
    if (handle === "y-start") {
      dispatch(
        updateROI({
          calibration_viewport_y_start: clampViewportCoordinate(
            rawY,
            0,
            roi.calibration_viewport_y_end - ROI_VIEWPORT_MIN_SPAN
          ),
        })
      );
      return;
    }
    dispatch(
      updateROI({
        calibration_viewport_y_end: clampViewportCoordinate(
          rawY,
          roi.calibration_viewport_y_start + ROI_VIEWPORT_MIN_SPAN,
          ROI_CANVAS_EDGE
        ),
      })
    );
  }

  const imageActionRow = (
    <div className={`button-row roi-image-action-row${autoLoadLastScan !== undefined ? " roi-image-action-row--even" : ""}`} style={{ marginBottom: 10 }}>
      <button className="btn btn--primary" disabled={disabled} onClick={() => fileRef.current?.click()}>
        <Icon name="upload" tone="accent" />
        {t("roi.select")}
      </button>
      {autoLoadLastScan !== undefined ? (
        <label className="checkbox vacuum-switch app-switch roi-image-autoload" title={t("roi.autoLoadLastScan.help")}>
          <input type="checkbox" role="switch" checked={autoLoadLastScan} disabled={disabled}
            aria-label={autoLoadLastScanLabel ?? t("roi.autoLoadLastScan")}
            onChange={event => onAutoLoadLastScanChange?.(event.target.checked)} />
          <span className="vacuum-switch__track"><span className="vacuum-switch__thumb" /></span>
          <span>{autoLoadLastScanLabel ?? t("roi.autoLoadLastScan")}</span>
        </label>
      ) : (
        <button
          className="btn btn--primary"
          disabled={disabled || !lastScanImageUrl || !onLoadLastScan}
          onClick={() => {
            if (fileRef.current) fileRef.current.value = "";
            onLoadLastScan?.(lastScanImageUrl);
          }}
        >
          <Icon name="download" tone="accent" />
          {t("roi.loadLastScan")}
        </button>
      )}
      <button
        className="btn btn--primary"
        disabled={disabled || !imageSource}
        onClick={() => {
          if (fileRef.current) fileRef.current.value = "";
          clearLoadedImage();
        }}
      >
        <Icon name="x" tone="danger" />
        {t("roi.clearImage")}
      </button>
      <span className="muted roi-image-action-row__filename" style={{ fontSize: 12 }}>{roi.imageName}</span>
      <input
        ref={fileRef}
        type="file"
        accept="image/*,.bmp,.png,.jpg,.jpeg,.svg,.webp"
        style={{ display: "none" }}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.currentTarget.value = "";
          if (file) loadFile(file);
        }}
      />
    </div>
  );

  const confirmedBounds = viewportBounds(roi);
  const draftBounds = viewportBounds(roi, "draft");

  return (
    <div className={variant === "canvas" ? "roi-canvas-root" : undefined}>
      {variant === "actions" && imageActionRow}

      {(variant === "controls" || variant === "all") && (
        <>
          {!roi.calibration_enabled && imageActionRow}

          <div className="field">
            <label>{t("roi.scaleUnit")}</label>
            <select
              className="select"
              value={roi.scale_unit}
              disabled={disabled || !roi.calibration_enabled}
              onChange={(e) => dispatch(updateROI({ scale_unit: e.target.value }))}
            >
              {UNITS.map((u) => (
                <option key={u.value} value={u.value}>{u.label}</option>
              ))}
            </select>
          </div>

          {!roi.calibration_enabled ? (
            <>
              <div className="field-row">
                <Num
                  labelKey="roi.xOrigin"
                  value={roi.x_origin}
                  readOnly
                  disabled={disabled}
                  validate={(value) =>
                    value < roi.x_end
                      ? null
                      : t("roi.error.xOriginBeforeEnd", { end: formatOneDecimal(roi.x_end) })
                  }
                  onChange={(value) => {
                    clearBitmapSelectionCache();
                    dispatch(updateROI({ x_origin: value, calibration_x_origin: value }));
                  }}
                />
                <Num
                  labelKey="roi.xEnd"
                  value={roi.x_end}
                  readOnly
                  disabled={disabled}
                  validate={(value) =>
                    value > roi.x_origin
                      ? null
                      : t("roi.error.xEndAfterOrigin", { origin: formatOneDecimal(roi.x_origin) })
                  }
                  onChange={(value) => {
                    clearBitmapSelectionCache();
                    dispatch(updateROI({ x_end: value, calibration_x_end: value }));
                  }}
                />
              </div>
              <div className="field-row">
                <Num
                  labelKey="roi.yOrigin"
                  value={roi.y_origin}
                  readOnly
                  disabled={disabled}
                  validate={(value) =>
                    value < roi.y_end
                      ? null
                      : t("roi.error.yOriginBeforeEnd", { end: formatOneDecimal(roi.y_end) })
                  }
                  onChange={(value) => {
                    clearBitmapSelectionCache();
                    dispatch(updateROI({ y_origin: value, calibration_y_origin: value }));
                  }}
                />
                <Num
                  labelKey="roi.yEnd"
                  value={roi.y_end}
                  readOnly
                  disabled={disabled}
                  validate={(value) =>
                    value > roi.y_origin
                      ? null
                      : t("roi.error.yEndAfterOrigin", { origin: formatOneDecimal(roi.y_origin) })
                  }
                  onChange={(value) => {
                    clearBitmapSelectionCache();
                    dispatch(updateROI({ y_end: value, calibration_y_end: value }));
                  }}
                />
              </div>

              <div className="field-row">
                <CoordinateField
                  labelKey="roi.start"
                  value={selectionStart(roi)}
                  disabled
                  validate={(p) => validateStartPoint(p, roi, tr)}
                  onChange={(p) => {
                    const end = selectionEnd(roi);
                    clearBitmapSelectionCache();
                    dispatch(
                      updateROI({
                        selection: {
                          x_start: p.x,
                          y_start: p.y,
                          x_end: end.x,
                          y_end: end.y,
                        },
                      })
                    );
                  }}
                />
                <CoordinateField
                  labelKey="roi.end"
                  value={selectionEnd(roi)}
                  disabled
                  validate={(p) => validateEndPoint(p, roi, tr)}
                  onChange={(p) => {
                    const start = selectionStart(roi);
                    clearBitmapSelectionCache();
                    dispatch(
                      updateROI({
                        selection: {
                          x_start: start.x,
                          y_start: start.y,
                          x_end: p.x,
                          y_end: p.y,
                        },
                      })
                    );
                  }}
                />
              </div>

              {activeSelection && (
                <div className="muted roi-dac-readout">
                  {(() => {
                    const startX = Math.min(activeSelection.x_start, activeSelection.x_end);
                    const endX = Math.max(activeSelection.x_start, activeSelection.x_end);
                    const widthX = Math.abs(activeSelection.x_end - activeSelection.x_start);
                    const unit = unitLabel(roi.scale_unit);
                    return (
                      <>
                        {t("roi.selectionExtent")}&nbsp;
                        S({formatOneDecimal(startX)} {unit}) → E({formatOneDecimal(endX)} {unit})
                        &nbsp;<span style={{ opacity: 0.7 }}>
                          w : {formatOneDecimal(widthX)} {unit}
                        </span>
                        {pixelSize && (
                          <>
                            &nbsp;·&nbsp;{t("canvas.meta.pixelSize")} {formatPixelSize(pixelSize)}
                          </>
                        )}
                      </>
                    );
                  })()}
                </div>
              )}
            </>
          ) : (
            <div className="roi-calibration-note">{t("roi.calibration.pending")}</div>
          )}
        </>
      )}

      {(variant === "canvas" || variant === "all") && (
        <>
        {millingROI && <div className="milling-live-tools" ref={setLiveToolsHost}/>}
        <div className={`canvas-stage roi-canvas-stage${hideLevelWedge ? " roi-canvas-stage--view" : ""}`}>
        <div className="roi-canvas-frame">
        <div
          ref={canvasWrapRef}
          className={`roi-canvas-wrap${roi.calibration_enabled ? " roi-canvas-wrap--calibrating" : ""}`}
          style={canvasOrientation ? { transform: canvasOrientation, transformOrigin: "center" } : undefined}
        >
          <div className="roi-canvas-mode" aria-live="polite">
            {!roi.calibration_enabled && <span className="roi-source-pill">{roiModeLabel}</span>}
          </div>
          {imageSourceLabel && (
            <div className="roi-canvas-source" aria-live="polite">
              <span className="roi-source-pill">{imageSourceLabel}</span>
            </div>
          )}
          <div
            className={`roi-canvas-layer roi-canvas-layer--base${disabled ? " is-disabled" : ""}${ctrlCursor ? " roi-canvas-layer--ctrl-cursor" : ""}`}
            onContextMenu={(e) => {
              // Reserve Ctrl + right-click for target sampling.
              if (e.ctrlKey && imageRef.current) e.preventDefault();
            }}
            onPointerCancel={() => setCalibrationLine(null)}
            onPointerDown={(e) => {
              if (e.button === 2) {
                if (!e.ctrlKey) return;
                if (disabled || targetGrayRunning || roi.calibration_enabled) return;
                const picked = rawGrayAtClient(e.clientX, e.clientY);
                if (!picked) return;
                e.preventDefault();
                dispatch(setSelectedTargetGray({ value: picked.value, point: { x: picked.x, y: picked.y } }));
                return;
              }
              if (e.button !== 0) return;
              if (disabled || targetGrayRunning) return;
              if (roi.calibration_enabled) {
                if (e.target instanceof Element && e.target.closest("button")) return;
                e.preventDefault();
                const point = rawCanvasPoint(e);
                e.currentTarget.setPointerCapture(e.pointerId);
                setCalibrationLine({ start: point, end: point });
                return;
              }
              e.preventDefault();
              const p = canvasPoint(e);
              setDraft(null);
              if (e.ctrlKey) {
                resizeCornerRef.current = null;
                resizeSelectionRef.current = null;
                dragStartRef.current = null;
                setCtrlCursor({ x: p.x, y: p.y, captured: false });
                const d = toDut(p);
                setTip({ x: e.clientX, y: e.clientY, text: coordinateReadout(d) });
                return;
              }
              e.currentTarget.setPointerCapture(e.pointerId);
              resizeCornerRef.current = null;
              resizeSelectionRef.current = null;
              dragStartRef.current = p;
              setCtrlCursor(null);
              const d = toDut(p);
              setTip({ x: e.clientX, y: e.clientY, text: coordinateReadout(d) });
            }}
            onPointerMove={(e) => {
              const hovered = e.pointerType === "touch" ? null : rawGrayAtClient(e.clientX, e.clientY);
              setGrayTip(hovered ? { clientX: e.clientX, clientY: e.clientY, value: hovered.value } : null);
              if (resizeCornerRef.current) return;
              if (disabled || targetGrayRunning) return;
              if (roi.calibration_enabled) {
                if (!calibrationLine) return;
                e.preventDefault();
                setCalibrationLine((current) =>
                  current ? { ...current, end: (() => {
                    const point = rawCanvasPoint(e);
                    return Math.abs(point.x - current.start.x) >= Math.abs(point.y - current.start.y)
                      ? { x: point.x, y: current.start.y } : { x: current.start.x, y: point.y };
                  })() } : current
                );
                return;
              }
              e.preventDefault();
              const p = canvasPoint(e);
              const d = toDut(p);
              const hoverCorner = e.ctrlKey ? selectionCornerAt(p) : null;
              if (e.ctrlKey) {
                const snapped = hoverCorner ? cornerCanvasPoint(hoverCorner) ?? p : p;
                setCtrlCursor({ x: snapped.x, y: snapped.y, captured: Boolean(hoverCorner) });
              } else {
                setCtrlCursor(null);
              }
              if (dragStartRef.current) {
                const dx = Math.abs(p.x - dragStartRef.current.x);
                const dy = Math.abs(p.y - dragStartRef.current.y);
                if (Math.max(dx, dy) >= ROI_DRAG_THRESHOLD) {
                  const next = rectFromPoints(dragStartRef.current, p);
                  setDraft(next);
                }
                setTip({ x: e.clientX, y: e.clientY, text: coordinateReadout(d) });
              }
            }}
            onPointerUp={(e) => {
              if (resizeCornerRef.current) return;
              if (disabled) return;
              if (roi.calibration_enabled) {
                const line = calibrationLine;
                if (!line) return;
                e.preventDefault();
                const point = rawCanvasPoint(e);
                const dx = Math.abs(point.x - line.start.x);
                const dy = Math.abs(point.y - line.start.y);
                const axis = dx >= dy ? "x" : "y";
                const pixels = Math.max(dx, dy);
                setCalibrationLine(null);
                if (pixels < ROI_DRAG_THRESHOLD) return;
                const span = axis === "x" ? roi.x_end - roi.x_origin : roi.y_end - roi.y_origin;
                setCalibrationCorrection({ axis, pixels, length: (span * pixels / ROI_CANVAS_EDGE).toFixed(2) });
                setCalibrationCorrectionError(null);
                setCalibrationLine(null);
                return;
              }
              e.preventDefault();
              const nextPoint = canvasPoint(e);
              const start = dragStartRef.current;
              if (!start) {
                setCtrlCursor(e.ctrlKey ? { x: nextPoint.x, y: nextPoint.y, captured: false } : null);
                setTip(null);
                return;
              }
              const dx = Math.abs(nextPoint.x - start.x);
              const dy = Math.abs(nextPoint.y - start.y);
              const didDrag = Math.max(dx, dy) >= ROI_DRAG_THRESHOLD;
              dragStartRef.current = null;
              setDraft(null);
              if (!didDrag) {
                setTip(null);
                return;
              }
              const next = rectFromPoints(start, nextPoint);
              clearBitmapSelectionCache();
              dispatch(updateROI({ selection: next }));
              setTip(null);
            }}
            onPointerLeave={() => {
              setGrayTip(null);
              if (resizeCornerRef.current) return;
              dragStartRef.current = null;
              resizeCornerRef.current = null;
              resizeSelectionRef.current = null;
              resizeCleanupRef.current?.();
              resizeCleanupRef.current = null;
              setResizeTrace(null);
              setDraft(null);
              setTip(null);
              setCtrlCursor(null);
            }}
          >
            <canvas
              ref={canvasRef}
              className="roi-canvas-layer roi-canvas-layer--base-canvas"
              width={ROI_CANVAS_EDGE}
              height={ROI_CANVAS_EDGE}
              onDragStart={(event) => event.preventDefault()}
            />
            {activeSelection && !roi.calibration_enabled && (
                <>
                  <span
                    className="roi-selection-hint"
                    style={{
                      left: `${selectionHintPosition(activeSelection).left}%`,
                      top: `${selectionHintPosition(activeSelection).top}%`,
                      transform: "translate(-50%, -100%)",
                      pointerEvents: "none",
                    }}
                    aria-hidden="true"
                  >
                    {selectionHintText(activeSelection)}
                  </span>
                  {(["top-left", "top-right", "bottom-left", "bottom-right"] as ROISelectionCorner[]).map(
                    (corner) => {
                      const pos = cornerCanvasPoint(corner);
                      if (!pos) return null;
                      return (
                        <button
                          key={corner}
                          type="button"
                          className="roi-corner-handle"
                          data-corner={corner}
                          data-captured={resizeCornerRef.current === corner ? "true" : "false"}
                          style={{
                            left: `${(pos.x / ROI_CANVAS_EDGE) * 100}%`,
                            top: `${(pos.y / ROI_CANVAS_EDGE) * 100}%`,
                          }}
                          onPointerDown={(event) => {
                            beginCornerResize(corner, event);
                          }}
                        />
                      );
                    }
                  )}
                </>
              )}
          </div>
          <canvas
            ref={maskCanvasRef}
            className="roi-canvas-layer roi-canvas-layer--mask"
            width={ROI_CANVAS_EDGE}
            height={ROI_CANVAS_EDGE}
            aria-hidden="true"
          />
          <canvas
            ref={liveCanvasRef}
            className="roi-canvas-layer roi-canvas-layer--live"
            width={ROI_CANVAS_EDGE}
            height={ROI_CANVAS_EDGE}
            aria-hidden="true"
          />
          <canvas
            ref={scanPathCanvasRef}
            className="roi-canvas-layer roi-canvas-layer--scan-path"
            width={ROI_CANVAS_EDGE}
            height={ROI_CANVAS_EDGE}
            aria-hidden="true"
          />
          <canvas
            ref={annotationCanvasRef}
            className="roi-canvas-layer roi-canvas-layer--annotation"
            width={ROI_CANVAS_EDGE}
            height={ROI_CANVAS_EDGE}
            aria-hidden="true"
          />
          {renderCanvasOverlay?.({
            displayLevels: levels,
            pointFromClient: (clientX, clientY) => canvasPointFromClient(clientX, clientY, true),
            toWorld: toDut,
            sampleGrayAtClient: rawGrayAtClient,
            imageDataUrl: () => rawCanvasRef.current?.toDataURL("image/png") ?? null,
          })}
          {profileCapture && profileRect ? <div className="milling-live-layer">
            <div className="milling-live-window roi-profile-capture"
              style={{
                left: `${profileRect.left / ROI_CANVAS_EDGE * 100}%`,
                top: `${profileRect.top / ROI_CANVAS_EDGE * 100}%`,
                width: `${profileRect.width / ROI_CANVAS_EDGE * 100}%`,
                height: `${profileRect.height / ROI_CANVAS_EDGE * 100}%`,
              }}>
              <img src={profileCapture.image} alt={t("processing.customPatterns.profileSavedCapture")} draggable={false}
                style={{ objectFit: profileCapture.bounds ? "fill" : "contain" }} />
              <span>LiveView · {viewZoom}×</span>
            </div>
          </div> : milling && <LiveViewCanvas contrastHost={liveContrastHost} toolsHost={liveToolsHost}
            pointerWorld={(x,y)=>toDut(canvasPointFromClient(x,y,true))} />}
          {ctrlCursor && !roi.calibration_enabled && (
              <span
              className="roi-corner-cursor"
              data-captured={ctrlCursor.captured ? "true" : "false"}
              style={{
                left: `${(ctrlCursor.x / ROI_CANVAS_EDGE) * 100}%`,
                top: `${(ctrlCursor.y / ROI_CANVAS_EDGE) * 100}%`,
              }}
              aria-hidden="true"
            />
          )}
          {hasLoadedImage && selectedTargetGrayPoint && !roi.calibration_enabled && (
            <span
              className="roi-target-gray-mark"
              style={{
                left: `${((selectedTargetGrayPoint.x + 0.5) / ROI_CANVAS_EDGE) * 100}%`,
                top: `${((selectedTargetGrayPoint.y + 0.5) / ROI_CANVAS_EDGE) * 100}%`,
              }}
              title={selectedTargetGray === null ? undefined : t("roi.targetGray.tooltip", { value: selectedTargetGray })}
              aria-hidden="true"
            />
          )}
          {targetGrayRunning && selectedTargetGray !== null && (
            <span
              className="roi-target-gray-status"
              style={{ transform: uprightOverlayTransform("translateX(-50%)") }}
              aria-live="polite"
            >
              {t("roi.targetGray.running", {
                value: selectedTargetGray,
                passes: targetGrayRun.passes,
                spot: targetGrayRun.spot,
                skip: targetGrayRun.skip,
              })}
            </span>
          )}
          {workspaceActive && grayTip &&
            createPortal(
              <div
                className="roi-gray-tooltip"
                style={{ left: grayTip.clientX, top: grayTip.clientY }}
                role="tooltip"
              >
                <span
                  className="roi-gray-tooltip__swatch"
                  style={{ background: `rgb(${grayTip.value}, ${grayTip.value}, ${grayTip.value})` }}
                  aria-hidden="true"
                />
                {t("roi.targetGray.tooltip", { value: grayTip.value })}
              </div>,
              document.body,
            )}
          {!roi.calibration_enabled && <ROIAxisOverlay roi={roi} pixelSize={pixelSize} textCounterTransform={axisTextCounterTransform} />}
          {roi.calibration_enabled && (
            <ROICalibrationAxisOverlay roi={roi} showGrid={roi.show_grid} textCounterTransform={axisTextCounterTransform} />
          )}
          {roi.calibration_enabled && calibrationLine && (() => {
            const startWorld = calibrationWorldPoint(calibrationLine.start);
            const endWorld = calibrationWorldPoint(calibrationLine.end);
            const x1 = startWorld.x;
            const y1 = startWorld.y;
            const xLength = Math.abs(endWorld.x - startWorld.x);
            const yLength = Math.abs(endWorld.y - startWorld.y);
            const x2 = x1 + xLength;
            const y2 = y1 + yLength;
            const left = ((calibrationLine.start.x + calibrationLine.end.x) / 2 / ROI_CANVAS_EDGE) * 100;
            const top = ((calibrationLine.start.y + calibrationLine.end.y) / 2 / ROI_CANVAS_EDGE) * 100;
            return (
              <div
                className="calibration-line-readout"
                style={{
                  left: `${left}%`,
                  top: `${top}%`,
                  transform: uprightOverlayTransform("translate(-50%, -115%)"),
                }}
                aria-live="polite"
              >
                <span>X1: {formatDimensionValue(x1, roi.scale_unit)} | Y1: {formatDimensionValue(y1, roi.scale_unit)}</span>
                <span>X2: {formatDimensionValue(x2, roi.scale_unit)} | Y2: {formatDimensionValue(y2, roi.scale_unit)}</span>
                {pixelSize && <span>{t("canvas.meta.pixelSize")}: {formatPixelSize(pixelSize)}</span>}
              </div>
            );
          })()}
          {roi.calibration_enabled && (
            <>
              {(["x-start", "x-end", "y-start", "y-end"] as CalibrationHandle[]).map((handle) => {
                const vertical = handle.startsWith("x-");
                const position = handle === "x-start" ? draftBounds.left
                  : handle === "x-end" ? draftBounds.right
                  : handle === "y-start" ? draftBounds.top : draftBounds.bottom;
                const label = handle === "x-start" ? "roi.xOrigin"
                  : handle === "x-end" ? "roi.xEnd"
                  : handle === "y-start" ? "roi.yOrigin" : "roi.yEnd";
                return (
                  <button
                    key={handle}
                    type="button"
                    className={`roi-calibration-boundary roi-calibration-boundary--${vertical ? "vertical" : "horizontal"}`}
                    data-active={activeHandle === handle ? "true" : "false"}
                    style={vertical ? {
                      left: `${position / ROI_CANVAS_EDGE * 100}%`,
                      top: `${draftBounds.top / ROI_CANVAS_EDGE * 100}%`,
                      height: `${draftBounds.height / ROI_CANVAS_EDGE * 100}%`,
                    } : {
                      top: `${position / ROI_CANVAS_EDGE * 100}%`,
                      left: `${draftBounds.left / ROI_CANVAS_EDGE * 100}%`,
                      width: `${draftBounds.width / ROI_CANVAS_EDGE * 100}%`,
                    }}
                    disabled={disabled}
                    aria-label={t(label)}
                    title={t(label)}
                    onPointerDown={(event) => {
                      if (event.button !== 0) return;
                      event.preventDefault();
                      event.stopPropagation();
                      setActiveHandle(handle);
                    }}
                  />
                );
              })}
              <div className="roi-calibration-ruler roi-calibration-ruler--top">
                <div
                  className="roi-calibration-ruler__track"
                  style={{ left: `${draftBounds.left / ROI_CANVAS_EDGE * 100}%`, width: `${draftBounds.width / ROI_CANVAS_EDGE * 100}%` }}
                />
                <button
                  className="roi-calibration-handle roi-calibration-handle--top roi-calibration-handle--blink"
                  style={{ left: `${draftBounds.left / ROI_CANVAS_EDGE * 100}%` }}
                  disabled={disabled}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    setActiveHandle("x-start");
                  }}
                  aria-label={t("roi.xOrigin")}
                />
                <span
                  className="roi-calibration-handle-value roi-calibration-handle-value--top-start"
                  style={{
                    left: `${draftBounds.left / ROI_CANVAS_EDGE * 100}%`,
                    transform: uprightOverlayTransform("translate(8px, 16px)"),
                  }}
                >
                  {formatDimensionValue(calibrationXValueAt(roi, draftBounds.left), roi.scale_unit)}
                </span>
                <button
                  className="roi-calibration-handle roi-calibration-handle--top roi-calibration-handle--end roi-calibration-handle--blink"
                  style={{ left: `${draftBounds.right / ROI_CANVAS_EDGE * 100}%` }}
                  disabled={disabled}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    setActiveHandle("x-end");
                  }}
                  aria-label={t("roi.xEnd")}
                />
                <span
                  className="roi-calibration-handle-value roi-calibration-handle-value--top-end"
                  style={{
                    left: `${draftBounds.right / ROI_CANVAS_EDGE * 100}%`,
                    transform: uprightOverlayTransform("translate(-100%, 16px)"),
                  }}
                >
                  {formatDimensionValue(calibrationXValueAt(roi, draftBounds.right), roi.scale_unit)}
                </span>
              </div>
              <div className="roi-calibration-ruler roi-calibration-ruler--left">
                <div
                  className="roi-calibration-ruler__track roi-calibration-ruler__track--vertical"
                  style={{ top: `${draftBounds.top / ROI_CANVAS_EDGE * 100}%`, height: `${draftBounds.height / ROI_CANVAS_EDGE * 100}%` }}
                />
                <button
                  className="roi-calibration-handle roi-calibration-handle--left roi-calibration-handle--blink"
                  style={{ top: `${draftBounds.top / ROI_CANVAS_EDGE * 100}%` }}
                  disabled={disabled}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    setActiveHandle("y-start");
                  }}
                  aria-label={t("roi.yOrigin")}
                />
                <span
                  className="roi-calibration-handle-value roi-calibration-handle-value--left-start"
                  style={{
                    top: `${draftBounds.top / ROI_CANVAS_EDGE * 100}%`,
                    transform: uprightOverlayTransform("translate(16px, -50%)"),
                  }}
                >
                  {formatDimensionValue(calibrationYValueAt(roi, draftBounds.top), roi.scale_unit)}
                </span>
                <button
                  className="roi-calibration-handle roi-calibration-handle--left roi-calibration-handle--end roi-calibration-handle--blink"
                  style={{ top: `${draftBounds.bottom / ROI_CANVAS_EDGE * 100}%` }}
                  disabled={disabled}
                  onPointerDown={(event) => {
                    event.preventDefault();
                    setActiveHandle("y-end");
                  }}
                  aria-label={t("roi.yEnd")}
                />
                <span
                  className="roi-calibration-handle-value roi-calibration-handle-value--left-end"
                  style={{
                    top: `${draftBounds.bottom / ROI_CANVAS_EDGE * 100}%`,
                    transform: uprightOverlayTransform("translate(16px, -100%)"),
                  }}
                >
                  {formatDimensionValue(calibrationYValueAt(roi, draftBounds.bottom), roi.scale_unit)}
                </span>
              </div>
              <span
                className="roi-calibration-span-value roi-calibration-span-value--top"
                style={{
                  left: `${(draftBounds.left + draftBounds.width / 2) / ROI_CANVAS_EDGE * 100}%`,
                  top: `${(draftBounds.top + 8) / ROI_CANVAS_EDGE * 100}%`,
                  transform: uprightOverlayTransform("translate(-50%, 0)"),
                }}
              >
                {formatAxisSpanLabel(
                  "w",
                  Math.abs(calibrationXValueAt(roi, draftBounds.right) - calibrationXValueAt(roi, draftBounds.left)),
                  roi.scale_unit
                )}
              </span>
              <span
                className="roi-calibration-span-value roi-calibration-span-value--left"
                style={{
                  left: `${Math.max(0, draftBounds.left - 2) / ROI_CANVAS_EDGE * 100}%`,
                  top: `${(draftBounds.top + draftBounds.height / 2) / ROI_CANVAS_EDGE * 100}%`,
                  transform: uprightOverlayTransform("translate(-100%, -50%) rotate(-90deg)"),
                }}
              >
                {formatAxisSpanLabel(
                  "h",
                  Math.abs(calibrationYValueAt(roi, draftBounds.bottom) - calibrationYValueAt(roi, draftBounds.top)),
                  roi.scale_unit
                )}
              </span>
            </>
          )}
          {!roi.calibration_enabled && confirmedBounds.width > 0 && confirmedBounds.height > 0 && (
            <div
              className="roi-canvas-viewport"
              style={{
                left: `${confirmedBounds.left / ROI_CANVAS_EDGE * 100}%`,
                top: `${confirmedBounds.top / ROI_CANVAS_EDGE * 100}%`,
                width: `${confirmedBounds.width / ROI_CANVAS_EDGE * 100}%`,
                height: `${confirmedBounds.height / ROI_CANVAS_EDGE * 100}%`,
              }}
            />
          )}
          {tip && (
            <div className="roi-tooltip" style={{ left: tip.x + 10, top: tip.y + 10 }}>
              {tip.text}
            </div>
          )}
          {liveVectorPreview && (
            <>
              <div className="progress roi-canvas-progress">
                <span
                  style={{
                    width: `${liveVectorProgressPct}%`,
                  }}
                />
              </div>
              <div className="canvas-meta roi-canvas-meta">
                <span>
                  {t("canvas.meta.phase")} <b>{t(`phase.${vectorPhase}` as TranslationKey)}</b>
                </span>
                <span>
                  {t("canvas.meta.chunks")} <b>{formatCount(chunksReceived)}</b>
                </span>
                <span>
                  {t("canvas.meta.bytes")} <b>{formatCount(bytesReceived)}</b>
                </span>
                <span>
                  {t("canvas.meta.samples")}{" "}
                  <b>
                    {formatCount(liveVectorSamples)}
                    {vectorPattern === "custom" && vectorCustomCount > 0 ? ` / ${formatCount(vectorCustomCount)}` : ""}
                  </b>
                </span>
                <span>
                  {t("canvas.meta.progress")} <b>{Math.round(liveVectorProgressPct)}%</b>
                </span>
              </div>
            </>
          )}
          {!roi.calibration_enabled && grayScaleSelection !== null && grayScaleSkipped === false && (
            <div className="roi-beam-legend" aria-live="polite">
              <span className="roi-beam-legend__swatch" />
              <span>Spot beam-on pixels</span>
            </div>
          )}
        </div>
        {processingPreview && <ImageScaleChip extent={fullCanvasImageExtent(roi, globalPixelSize)}
          rotate90={streamTransforms.rotate90} zoom={roi.scan_zoom} />}
        </div>
        {!hideLevelWedge && <div className={millingROI ? "milling-contrast-split" : "roi-contrast-single"}>
          {millingROI && <div className="milling-contrast-upper" ref={setLiveContrastHost} />}
          <div className={millingROI ? "milling-contrast-lower" : "roi-contrast-full"}>
          <LevelWedge
          scopeLabel={processingPreview ? "Full image" : undefined}
          histogram={grayHist}
          levels={levels}
          auto={levelSetting.mode === "auto"}
          onChange={handleWedgeChange}
          onAuto={handleWedgeAuto}
          sharpness={sharpness} onSharpnessChange={setSharpness}
          disabled={!grayHist || grayHist.total <= 0 || roi.calibration_enabled}
          fullScale={ROI_GRAY_FULL_SCALE}
          codeDivisor={ROI_GRAY_SAMPLE_SCALE}
        /></div></div>}
        </div>
        </>
      )}
      {calibrationCorrection && (
        <div className="modal-backdrop" role="presentation">
          <div className="modal" role="dialog" aria-modal="true" aria-labelledby="calibration-correction-title">
            <div className="modal__header"><h3 id="calibration-correction-title">Calibrate {calibrationCorrection.axis.toUpperCase()} length</h3></div>
            <div className="modal__body">
              <label className="field">
                <span>Texture length ({unitLabel(roi.scale_unit)})</span>
                <input className="input" inputMode="decimal" value={calibrationCorrection.length}
                  onChange={(event) => setCalibrationCorrection({ ...calibrationCorrection, length: event.target.value })} />
              </label>
              <p className="muted">The full field will be calculated from this measured texture. The other axis keeps its current length.</p>
              {calibrationCorrectionError && <div className="field-warning">{calibrationCorrectionError}</div>}
            </div>
            <div className="modal__footer">
              <button className="btn btn--cancel" onClick={() => setCalibrationCorrection(null)}>Cancel</button>
              <button className="btn btn--primary" onClick={() => {
                try {
                  const span = measuredFieldSpan(Number(calibrationCorrection.length), calibrationCorrection.pixels);
                  const values = {
                    x_origin: 0, y_origin: 0,
                    x_end: calibrationCorrection.axis === "x" ? span : roi.x_end - roi.x_origin,
                    y_end: calibrationCorrection.axis === "y" ? span : roi.y_end - roi.y_origin,
                    viewport_x_start: 0, viewport_x_end: ROI_CANVAS_EDGE,
                    viewport_y_start: 0, viewport_y_end: ROI_CANVAS_EDGE,
                    scale_unit: roi.scale_unit,
                    source: { kind: "manual" as const, set_at: new Date().toISOString() },
                  };
                  clearBitmapSelectionCache();
                  dispatch(setScanGeometry(null));
                  dispatch(saveDimensionCalibration(values));
                  dispatch(applyPersistedDimensionCalibration(values));
                  dispatch(updateROI({ imageBounds: null }));
                  const equipmentId = selectedEquipmentId();
                  if (equipmentId !== null) void saveDimensionCalibrationRemote(equipmentId, values);
                  setCalibrationCorrection(null);
                } catch (error) {
                  setCalibrationCorrectionError((error as Error).message);
                }
              }}>Confirm length</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function imageToDataUrl(img: HTMLImageElement, fillStyle = "#11203a"): string | null {
  const width = img.naturalWidth || img.width;
  const height = img.naturalHeight || img.height;
  if (width <= 0 || height <= 0) return null;

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  try {
    ctx.fillStyle = fillStyle;
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

function getCssColor(el: Element, variable: string, fallback: string): string {
  const value = getComputedStyle(el).getPropertyValue(variable).trim();
  return value || fallback;
}

function tintHighlighterPixel(
  r: number,
  g: number,
  b: number
): { r: number; g: number; b: number; a: number } {
  const opacity = 0.78;
  const hl = { r: 255, g: 255, b: 72 };
  return tintPixel(r, g, b, hl, opacity);
}

function tintBeamHitPixel(
  r: number,
  g: number,
  b: number
): { r: number; g: number; b: number; a: number } {
  const opacity = 0.96;
  const hl = { r: 255, g: 236, b: 96 };
  return tintPixel(r, g, b, hl, opacity);
}

function tintPixel(
  r: number,
  g: number,
  b: number,
  hl: { r: number; g: number; b: number },
  opacity: number
): { r: number; g: number; b: number; a: number } {
  return {
    r: Math.max(0, Math.min(255, Math.round(r * (1 - opacity) + hl.r * opacity))),
    g: Math.max(0, Math.min(255, Math.round(g * (1 - opacity) + hl.g * opacity))),
    b: Math.max(0, Math.min(255, Math.round(b * (1 - opacity) + hl.b * opacity))),
    a: Math.round(255 * opacity),
  };
}

function Num(props: {
  labelKey: TranslationKey;
  value: number;
  readOnly?: boolean;
  disabled: boolean;
  validate: (value: number) => string | null;
  onChange: (v: number) => void;
}) {
  const { t } = useTranslation();
  const label = t(props.labelKey);
  const [text, setText] = useState(formatOneDecimal(props.value));
  const [warning, setWarning] = useState<string | null>(null);

  useEffect(() => {
    setText(formatOneDecimal(props.value));
    setWarning(null);
  }, [props.value]);

  function commit(next: string) {
    setText(next);
    if (next === "") {
      setWarning(t("roi.error.pointValueRequired", { label }));
      return;
    }

    const parsed = Number(next);
    if (!Number.isFinite(parsed) || !hasAtMostOneDecimal(next)) {
      setWarning(t("roi.error.pointValueRequired", { label }));
      return;
    }

    const validation = props.validate(parsed);
    if (validation) {
      setWarning(validation);
      return;
    }

    setWarning(null);
    setText(formatOneDecimal(parsed));
    props.onChange(parsed);
  }

  return (
    <div className="field">
      <label>{label}</label>
      <NumberStepperInput
        value={text}
        step={0.1}
        disabled={props.disabled || props.readOnly === true}
        readOnly={props.readOnly}
        invalid={Boolean(warning)}
        inputMode="decimal"
        onValueChange={commit}
      />
      {warning && <div className="field-warning">{warning}</div>}
    </div>
  );
}

function CoordinateField(props: {
  labelKey: TranslationKey;
  value: { x: number; y: number };
  disabled: boolean;
  validate: (p: { x: number; y: number }) => string | null;
  onChange: (p: { x: number; y: number }) => void;
}) {
  const { t } = useTranslation();
  const label = t(props.labelKey);
  const [text, setText] = useState(formatPointText(props.value));
  const [warning, setWarning] = useState<string | null>(null);

  useEffect(() => {
    setText(formatPointText(props.value));
    setWarning(null);
  }, [props.value.x, props.value.y]);

  function commit(next: string) {
    setText(next);
    const parsed = parsePointText(next);
    if (!parsed) {
      setWarning(t("roi.error.pointFormat", { label }));
      return;
    }

    const validation = props.validate(parsed);
    if (validation) {
      setWarning(validation);
      return;
    }

    setWarning(null);
    props.onChange(parsed);
  }

  return (
    <div className="field">
      <label>{label}</label>
      <input
        className={`input${warning ? " input--invalid" : ""}`}
        value={text}
        disabled={props.disabled}
        aria-invalid={warning ? "true" : "false"}
        onChange={(e) => commit(e.target.value)}
      />
      {warning && <div className="field-warning">{warning}</div>}
    </div>
  );
}

export function unitLabel(value: string) {
  return UNITS.find((u) => u.value === value)?.label ?? value;
}

function formatDimensionValue(value: number, unit: string) {
  return `${formatOneDecimal(value)} ${unitLabel(unit)}`;
}

function formatAxisSpanLabel(axis: "w" | "h", value: number, unit: string) {
  return `${axis.toUpperCase()} : ${formatDimensionValue(value, unit)}`;
}

function formatCount(value: number) {
  return Number.isFinite(value) ? Math.round(value).toLocaleString() : "0";
}

function pointArrayBounds(points: Float32Array): { x0: number; x1: number; y0: number; y1: number } {
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < points.length; i += 2) {
    const x = points[i];
    const y = points[i + 1];
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  if (!Number.isFinite(x0) || !Number.isFinite(x1)) {
    return { x0: 0, x1: 1, y0: 0, y1: 1 };
  }
  return { x0, x1, y0, y1 };
}

function calibrationXValueAt(roi: ROIState, canvasX: number) {
  return interpolateCanvasPosition(
    canvasX,
    0,
    roi.x_end - roi.x_origin
  );
}

function calibrationYValueAt(roi: ROIState, canvasY: number) {
  return interpolateCanvasPosition(
    canvasY,
    0,
    roi.y_end - roi.y_origin
  );
}

function interpolateCanvasPosition(position: number, start: number, end: number) {
  const t = Math.min(1, Math.max(0, position / ROI_CANVAS_EDGE));
  return start + (end - start) * t;
}

function drawScale(
  ctx: CanvasRenderingContext2D,
  roi: ROIState,
  unit: string,
) {
  const bounds = viewportBounds(roi);
  const major = 4;
  const minorPerMajor = 5;
  const minorTicks = major * minorPerMajor;

  ctx.save();
  ctx.strokeStyle = "rgba(95, 184, 255, 0.9)";
  ctx.lineWidth = 1;
  ctx.font = ROI_AXIS_FONT;

  ctx.beginPath();
  ctx.moveTo(bounds.left, bounds.top);
  ctx.lineTo(bounds.right, bounds.top);
  ctx.moveTo(bounds.left, bounds.top);
  ctx.lineTo(bounds.left, bounds.bottom);
  ctx.stroke();

  for (let i = 0; i <= minorTicks; i++) {
    const isMajor = i % minorPerMajor === 0;
    const t = i / minorTicks;
    const x = bounds.left + bounds.width * t;
    const y = bounds.top + bounds.height * t;
    const len = isMajor ? 10 : 5;
    ctx.beginPath();
    ctx.moveTo(x, bounds.top);
    ctx.lineTo(x, bounds.top + len);
    ctx.moveTo(bounds.left, y);
    ctx.lineTo(bounds.left + len, y);
    ctx.stroke();

    if (roi.show_grid && isMajor) {
      ctx.save();
      ctx.fillStyle = "rgba(95, 184, 255, 0.14)";
      ctx.fillRect(x - 0.5, bounds.top, 1, bounds.height);
      ctx.fillRect(bounds.left, y - 0.5, bounds.width, 1);
      ctx.restore();
    }
  }
  ctx.restore();
}

function ROIAxisOverlay({
  roi,
  pixelSize,
  textCounterTransform,
}: {
  roi: ROIState;
  pixelSize: PixelSize | null;
  textCounterTransform: string;
}) {
  const { t } = useTranslation();
  const ticks = Array.from({ length: 21 }, (_, i) => {
    const ratio = i / 20;
    return {
      key: i,
      ratio,
      major: i % 5 === 0,
      xLabel: formatOneDecimal(roi.x_origin + (roi.x_end - roi.x_origin) * ratio),
      yLabel: formatOneDecimal(roi.y_origin + (roi.y_end - roi.y_origin) * ratio),
    };
  });

  return (
    <div className="canvas-axis-overlay" aria-hidden="true">
      {ticks.filter((tick) => tick.major).map((tick) => (
        <span
          key={`x-${tick.key}`}
          className="canvas-axis-overlay__value canvas-axis-overlay__value--x"
          style={{
            left: `${tick.ratio * 100}%`,
            transform: composeOverlayCounterTransform(
              textCounterTransform,
              `translateX(${tick.ratio === 0 ? "0" : tick.ratio === 1 ? "-100%" : "-50%"})`,
            ),
          }}
        >
          {tick.xLabel}
        </span>
      ))}
      {ticks.filter((tick) => tick.major).map((tick) => (
        <span
          key={`y-${tick.key}`}
          className="canvas-axis-overlay__value canvas-axis-overlay__value--y"
          style={{
            top: `${tick.ratio * 100}%`,
            transform: composeOverlayCounterTransform(
              textCounterTransform,
              `translateY(${tick.ratio === 0 ? "0" : tick.ratio === 1 ? "-100%" : "-50%"})`,
            ),
          }}
        >
          {tick.yLabel}
        </span>
      ))}
      <span className="canvas-axis-overlay__label canvas-axis-overlay__label--start" style={{ transform: textCounterTransform }}>
        {t("roi.canvas.start", {
          point: `(${formatOneDecimal(roi.x_origin)}, ${formatOneDecimal(roi.y_origin)})`,
          unit: unitLabel(roi.scale_unit),
        })}
        {pixelSize && ` · ${t("canvas.meta.pixelSize")} ${formatPixelSize(pixelSize)}`}
      </span>
      <span className="canvas-axis-overlay__label canvas-axis-overlay__label--end" style={{ transform: textCounterTransform }}>
        {t("roi.canvas.end", {
          point: `(${formatOneDecimal(roi.x_end)}, ${formatOneDecimal(roi.y_end)})`,
          unit: unitLabel(roi.scale_unit),
        })}
        {pixelSize && ` · ${t("canvas.meta.pixelSize")} ${formatPixelSize(pixelSize)}`}
      </span>
    </div>
  );
}

function ROICalibrationAxisOverlay({
  roi,
  showGrid,
  textCounterTransform,
}: {
  roi: ROIState;
  showGrid: boolean;
  textCounterTransform: string;
}) {
  const { t } = useTranslation();
  const pixelSize = useAppSelector(selectGlobalPixelSize);
  const draftBounds = viewportBounds(roi, "draft");
  const ticks = Array.from({ length: 21 }, (_, i) => {
    const ratio = i / 20;
    return {
      key: i,
      ratio,
      major: i % 5 === 0,
      xLabel: `${formatOneDecimal(
        (roi.x_end - roi.x_origin) * ratio
      )} ${unitLabel(roi.scale_unit)}`,
      yLabel: `${formatOneDecimal(
        (roi.y_end - roi.y_origin) * ratio
      )} ${unitLabel(roi.scale_unit)}`,
      x: `${ratio * 100}%`,
      y: `${ratio * 100}%`,
    };
  });

  return (
    <div className="canvas-axis-overlay" aria-hidden="true">
      {showGrid &&
        ticks.filter((tick) => tick.major).map((tick) => (
          <span
            key={`grid-x-${tick.key}`}
            className="canvas-axis-overlay__calibration-grid canvas-axis-overlay__calibration-grid--x"
            style={{
              left: tick.x,
              top: "0%",
              height: "100%",
            }}
          />
        ))}
      {showGrid &&
        ticks.filter((tick) => tick.major).map((tick) => (
          <span
            key={`grid-y-${tick.key}`}
            className="canvas-axis-overlay__calibration-grid canvas-axis-overlay__calibration-grid--y"
            style={{
              left: "0%",
              top: tick.y,
              width: "100%",
            }}
          />
        ))}
      <span
        className="canvas-axis-overlay__axis canvas-axis-overlay__axis--x"
        style={{ left: "0%", top: "0%", width: "100%" }}
      />
      <span
        className="canvas-axis-overlay__axis canvas-axis-overlay__axis--y"
        style={{ left: "0%", top: "0%", height: "100%" }}
      />
      {ticks.filter((tick) => tick.major).map((tick) => (
        <span
          key={`tick-x-${tick.key}`}
          className="canvas-axis-overlay__tick canvas-axis-overlay__tick--x canvas-axis-overlay__tick--major"
          style={{ left: tick.x, top: "0%" }}
        />
      ))}
      {ticks.filter((tick) => tick.major).map((tick) => (
        <span
          key={`tick-y-${tick.key}`}
          className="canvas-axis-overlay__tick canvas-axis-overlay__tick--y canvas-axis-overlay__tick--major"
          style={{ left: "0%", top: tick.y }}
        />
      ))}
      {ticks.filter((tick) => tick.major).map((tick) => (
        <span
          key={`x-${tick.key}`}
          className="canvas-axis-overlay__value canvas-axis-overlay__value--x"
          style={{
            left: tick.x,
            top: "16px",
            transform: composeOverlayCounterTransform(
              textCounterTransform,
              `translateX(${tick.ratio === 0 ? "0" : tick.ratio === 1 ? "-100%" : "-50%"})`,
            ),
          }}
        >
          {tick.xLabel}
        </span>
      ))}
      {ticks.filter((tick) => tick.major).map((tick) => (
        <span
          key={`y-${tick.key}`}
          className="canvas-axis-overlay__value canvas-axis-overlay__value--y"
          style={{
            left: "14px",
            top: tick.y,
            transform: composeOverlayCounterTransform(
              textCounterTransform,
              `translateY(${tick.ratio === 0 ? "0" : tick.ratio === 1 ? "-100%" : "-50%"})`,
            ),
          }}
        >
          {tick.yLabel}
        </span>
      ))}
      <span
        className="canvas-axis-overlay__label canvas-axis-overlay__label--start"
        style={{
          left: "12px",
          top: "12px",
          right: "auto",
          bottom: "auto",
          transform: textCounterTransform,
        }}
      >
        {t("roi.canvas.start", {
          point: `(${formatOneDecimal(0)}, ${formatOneDecimal(0)})`,
          unit: unitLabel(roi.scale_unit),
        })}
        {pixelSize && ` · ${t("canvas.meta.pixelSize")} ${formatPixelSize(pixelSize)}`}
      </span>
      <span
        className="canvas-axis-overlay__label canvas-axis-overlay__label--end"
        style={{
          left: "12px",
          top: "34px",
          right: "auto",
          bottom: "auto",
          transform: textCounterTransform,
        }}
      >
        {t("roi.canvas.end", {
          point: `(${formatOneDecimal(roi.x_end - roi.x_origin)}, ${formatOneDecimal(roi.y_end - roi.y_origin)})`,
          unit: unitLabel(roi.scale_unit),
        })}
        {pixelSize && ` · ${t("canvas.meta.pixelSize")} ${formatPixelSize(pixelSize)}`}
      </span>
    </div>
  );
}

function selectionStart(roi: ROIState) {
  const r = roi.selection;
  return r ? { x: r.x_start, y: r.y_start } : { x: roi.x_origin, y: roi.y_origin };
}

function selectionEnd(roi: ROIState) {
  const r = roi.selection;
  return r ? { x: r.x_end, y: r.y_end } : { x: roi.x_end, y: roi.y_end };
}

function formatPointText(p: { x: number; y: number }) {
  return `(${formatOneDecimal(p.x)}, ${formatOneDecimal(p.y)})`;
}

function parsePointText(text: string): { x: number; y: number } | null {
  const cleaned = text.trim().replace(/[()]/g, "");
  const parts = cleaned.split(/[,\s]+/).filter(Boolean);
  if (parts.length !== 2) return null;
  const x = Number(parts[0]);
  const y = Number(parts[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (!hasAtMostOneDecimal(parts[0]) || !hasAtMostOneDecimal(parts[1])) return null;
  return { x, y };
}

function validateStartPoint(
  p: { x: number; y: number },
  roi: ROIState,
  tr: TranslationApi,
): string | null {
  const { t } = tr;
  const end = selectionEnd(roi);
  const xLo = Math.min(roi.x_origin, roi.x_end);
  const xHi = Math.max(roi.x_origin, roi.x_end);
  const yLo = Math.min(roi.y_origin, roi.y_end);
  const yHi = Math.max(roi.y_origin, roi.y_end);
  if (p.x < xLo || p.x > xHi) {
    return t("roi.error.startXBounds", { origin: roi.x_origin, end: roi.x_end });
  }
  if (p.y < yLo || p.y > yHi) {
    return t("roi.error.startYBounds", { origin: roi.y_origin, end: roi.y_end });
  }
  if (p.x >= end.x) return t("roi.error.startXLessThanEnd", { end: end.x });
  if (p.y >= end.y) return t("roi.error.startYLessThanEnd", { end: end.y });
  return null;
}

function validateEndPoint(
  p: { x: number; y: number },
  roi: ROIState,
  tr: TranslationApi,
): string | null {
  const { t } = tr;
  const start = selectionStart(roi);
  const xLo = Math.min(roi.x_origin, roi.x_end);
  const xHi = Math.max(roi.x_origin, roi.x_end);
  const yLo = Math.min(roi.y_origin, roi.y_end);
  const yHi = Math.max(roi.y_origin, roi.y_end);
  if (p.x < xLo || p.x > xHi) {
    return t("roi.error.endXBounds", { origin: roi.x_origin, end: roi.x_end });
  }
  if (p.y < yLo || p.y > yHi) {
    return t("roi.error.endYBounds", { origin: roi.y_origin, end: roi.y_end });
  }
  if (p.x <= start.x) return t("roi.error.endXGreaterThanStart", { start: start.x });
  if (p.y <= start.y) return t("roi.error.endYGreaterThanStart", { start: start.y });
  return null;
}

function roundScale(v: number) {
  return formatOneDecimal(v);
}

function fmtRange(a: number, b: number): string {
  const lo = Math.min(a, b);
  const hi = Math.max(a, b);
  return `${formatOneDecimal(lo)}..${formatOneDecimal(hi)}`;
}

function formatOneDecimal(v: number): string {
  return Number.isFinite(v) ? v.toFixed(1) : "0.0";
}

function hasAtMostOneDecimal(text: string): boolean {
  return /^-?\d+(?:\.\d)?$/.test(text.trim());
}
