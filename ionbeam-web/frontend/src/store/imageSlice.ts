import type { MillingProjection } from "../lib/millingLiveView";
import type { LatticeRequest } from "../types/api";
import { createSlice, type PayloadAction } from "@reduxjs/toolkit";
import type { ROIRequest, VectorPoint, VectorPointTuple, VectorScanPath } from "../types/api";
import { vectorScanSampleCount, vectorScanSampleXY } from "../lib/vectorScanPath.js";
import { fullFrameAxisMaps, scanPixelAxisMaps, scanRegionPixelBounds, type ScanPixelAxisMaps } from "../lib/scanRegions.js";

/**
 * Image / pixel buffers, kept here (outside the serialisability check)
 * because Uint16Arrays don't round-trip cleanly through Redux DevTools.
 *
 * Raster:
 *   `frame` is a flat Uint16Array of size resolution^2, written row-major
 *   in the order the FPGA emits samples. Painter auto-levels at display.
 *
 * Vector:
 *   The FPGA streams uint16 ADC samples in the same order the host's
 *   point script (default sweep or custom list) sent the (x, y) commands.
 *   We render into a 2048x2048 image whose pixel coordinates come from
 *   that script. For default the mapping is closed-form (`i // edge`,
 *   `i % edge`); for custom we need the actual point list, which the WS
 *   handler passes in via `setupVector` at scan start.
 */

export type VectorPattern = "default" | "custom";
export type VectorSource = "vector" | "roi";

export interface MillingFrame { lattice?:LatticeRequest; lattices?:LatticeRequest[]; projection?:MillingProjection; aggregate?:boolean; changePercent: Float32Array; key: string; bounds: ROIRequest; resolution: number; pixels: Uint16Array; valid: Uint8Array; revision: number;
  referenceKey: string; pass: number; passComplete: boolean; completedPassCount?: number; sums: Float64Array; counts: Uint32Array;
  previousMeans: Float64Array | null; previousValid: Uint8Array | null; previousCounts: Uint32Array|null;
  completedMeans: Float64Array | null; completedValid: Uint8Array | null; completedCounts: Uint32Array|null;
}
export interface MillingHistory {resolution?:number; referenceKey:string; key:string; bounds:ROIRequest; means:Float64Array; valid:Uint8Array; counts:Uint32Array}
interface ImageState {
  /** Last successfully completed pass/step, retained independently of the current preview. */
  millingHistory: MillingHistory | null;
  millingHistoryPersisted:boolean;
  millingFrame: MillingFrame | null;
  /** Temporary raster frames from the in-flight Exposure View scan, keyed to pattern ROI world bounds. */
  exposureViewFrames: Array<{ key: string; pass?: number; bounds: ROIRequest; resolution: number; pixels: Uint16Array }>;
  // ---------- raster -----------------------------------------------------
  resolution: number;
  /** Index of the next raster pixel to be written (the beam position). */
  cursor: number;
  /** Pixels of `frame` that hold valid data. Equals `cursor` for a single
   *  frame; once a live (continuous) scan wraps, the whole frame stays
   *  valid and new samples overwrite the previous frame in place — OBI's
   *  Frame.fill_lines roll-over — so the canvas never blanks. */
  filled: number;
  /** Live scan: wrap `cursor` to 0 at the frame end instead of dropping
   *  the extra samples. */
  rasterContinuous: boolean;
  /** Completed frames in the current live scan. */
  rasterFrames: number;
  rasterROI: ROIRequest | null;
  rasterParallelROIs: ROIRequest[] | null;
  rasterCompositeMask: Uint8Array | null;
  rasterPreserveZeroSamples: boolean;
  pendingRasterDisplay: LiveDisplayGeometry | null;
  frame: Uint16Array;

  // ---------- vector -----------------------------------------------------
  vectorPattern: VectorPattern;
  vectorScanPath: VectorScanPath;
  vectorSource: VectorSource;
  /** Edge length of the square render target. 2048 matches the default
   *  sweep and the FPGA DAC range. */
  vectorEdge: number;
  /** edge*edge uint16 grayscale image written sparsely in custom mode and
   *  densely in default mode. */
  vectorImage: Uint16Array;
  /** Marks cells written by the current vector scan, distinct from a loaded-image underlay. */
  vectorSampledMask: Uint8Array;
  /** For custom pattern only: flat (x, y) pairs, length 2*N. */
  vectorCustomPoints: Float32Array | null;
  /** For custom pattern only: flat render-space (x, y) pairs, length 2*N. */
  vectorCustomRenderPoints: Float32Array | null;
  /** Workflow points retain exact source-image pixels rather than stretching into an ROI. */
  vectorCustomRenderInFrame: boolean;
  /** For custom pattern only: 1 when the point is explicitly beam-blanked. */
  vectorCustomBlankMask: Uint8Array | null;
  /** For custom pattern only: 1 when the point is a selected Spot beam-on pixel. */
  vectorCustomSpotMask: Uint8Array | null;
  vectorCustomCount: number;
  /** Sample index of the next vector sample (the beam position). */
  vectorCursor: number;
  /** Samples of the current pass layout that hold valid data. Stays at the
   *  full pass once a live scan wraps, so the whole image keeps rendering
   *  and new samples overwrite it in place (OBI live scan behavior). */
  vectorFilled: number;
  /** Live scan: wrap `vectorCursor` to 0 at the pass end. */
  vectorContinuous: boolean;
  /** Completed passes in the current live scan. */
  vectorPasses: number;
  vectorROI: ROIRequest | null;
  vectorParallelROIs: ROIRequest[] | null;
  vectorCompositeMask: Uint8Array | null;
  vectorPreserveZeroSamples: boolean;
  pendingVectorDisplay: LiveDisplayGeometry | null;
  /** Whether ROI gray feedback should be composited after this cycle completes. */
  retainVectorFeedbackOnComplete: boolean;

  // ---------- repaint trigger -------------------------------------------
  revision: number;
}

interface LiveDisplayGeometry {
  roi: ROIRequest | null;
  parallelROIs: ROIRequest[] | null;
  compositeROIs: ROIRequest[] | null;
  /** Fresh source pixels under blanked samples after a simulation zoom. */
  initialImage?: Uint16Array | null;
}

const RES = 512;
const VEC_EDGE = 2048;

const initialState: ImageState = {
  millingHistory: null,
  millingHistoryPersisted:false,
  millingFrame: null,
  exposureViewFrames: [],
  resolution: RES,
  cursor: 0,
  filled: 0,
  rasterContinuous: false,
  rasterFrames: 0,
  rasterROI: null,
  rasterParallelROIs: null,
  rasterCompositeMask: null,
  rasterPreserveZeroSamples: false,
  pendingRasterDisplay: null,
  frame: new Uint16Array(RES * RES),

  vectorPattern: "default",
  vectorScanPath: "vertical_raster",
  vectorSource: "vector",
  vectorEdge: VEC_EDGE,
  vectorImage: new Uint16Array(VEC_EDGE * VEC_EDGE),
  vectorSampledMask: new Uint8Array(VEC_EDGE * VEC_EDGE),
  vectorCustomPoints: null,
  vectorCustomRenderPoints: null,
  vectorCustomRenderInFrame: false,
  vectorCustomBlankMask: null,
  vectorCustomSpotMask: null,
  vectorCustomCount: 0,
  vectorCursor: 0,
  vectorFilled: 0,
  vectorContinuous: false,
  vectorPasses: 0,
  vectorROI: null,
  vectorParallelROIs: null,
  vectorCompositeMask: null,
  vectorPreserveZeroSamples: false,
  pendingVectorDisplay: null,
  retainVectorFeedbackOnComplete: true,

  revision: 0,
};

interface SetupVectorPayload {
  pattern: VectorPattern;
  scanPath?: VectorScanPath;
  /** Custom points copied from VectorRequest.points for custom mode. */
  points?: Array<VectorPointTuple | VectorPoint> | null;
  /** Exact full-frame source pixel for each custom point (UI metadata only). */
  pointPixelIndices?: number[];
  /** Edge of the render target. Defaults to 2048 (FPGA DAC range). */
  edge?: number;
  /** Active ROI in 14-bit DAC coordinates. Used to map custom points to pixels. */
  roi?: ROIRequest | null;
  /** Unmagnified destination rectangle. The scanned ROI may be narrower when Zoom > 1. */
  displayROI?: ROIRequest | null;
  parallelROIs?: ROIRequest[] | null;
  /** Display ROIs that replace the full-field background in a composite scan. */
  compositeROIs?: ROIRequest[] | null;
  /** Loaded image used as the untouched background for a partial ROI scan. */
  initialImage?: Uint16Array | null;
  simulationBitmap?: { width: number; height: number } | null;
  /** Live scan: wrap at the pass end instead of stopping. */
  continuous?: boolean;
  /** Keep the current image (and its filled count) at the same display size,
   *  like OBI's FrameBuffer._set_current_frame: only the write
   *  position returns to the start, the previous pixels stay on screen. */
  preserveImage?: boolean;
  /** Simulation ROI scans use zero-valued blank samples; keep the loaded image beneath them. */
  preserveZeroSamples?: boolean;
}

const slice = createSlice({
  name: "image",
  initialState,
  reducers: {
    restoreMillingHistory(state,a:PayloadAction<MillingHistory>) {
      if(!state.millingHistory){state.millingHistory=a.payload;state.millingHistoryPersisted=true;}
    },
    markMillingHistorySaved(state,a:PayloadAction<{referenceKey:string;saved:boolean}>) {
      if(state.millingHistory?.referenceKey===a.payload.referenceKey)state.millingHistoryPersisted=a.payload.saved;
    },
    resetMillingFrame(state, a: PayloadAction<{key: string; bounds: ROIRequest; referenceKey?:string; resolution?:number; lattice?:LatticeRequest; lattices?:LatticeRequest[]; projection?:MillingProjection; aggregate?:boolean; preserveDisplay?:boolean; restoreDisplay?:boolean} | null>) {
      if(!a.payload){state.millingFrame=null;return;}
      const selected = a.payload?.resolution ?? 256;
      const resolution = Number.isFinite(selected) ? Math.max(1, Math.min(2048, Math.trunc(selected))) : 512;
      const size = resolution*resolution;
      const referenceKey=a.payload?.referenceKey??JSON.stringify([a.payload?.key,a.payload?.bounds,resolution]);
      const candidate=state.millingHistory?.referenceKey===referenceKey?state.millingHistory:null;
      const history=candidate?.means.length===size && candidate.valid.length===size && candidate.counts.length===size ? candidate : null;
      const previous=state.millingFrame;
      const keepPrevious=Boolean(a.payload?.preserveDisplay && previous?.referenceKey===referenceKey && previous.resolution===resolution);
      const restoreHistory=Boolean(!keepPrevious && a.payload?.restoreDisplay && history);
      const displayPixels=keepPrevious ? previous!.pixels.slice() : restoreHistory ? Uint16Array.from(history!.means, value=>Math.max(0,Math.min(65535,Math.round(value)))) : new Uint16Array(size);
      const displayValid=keepPrevious ? previous!.valid.slice() : restoreHistory ? history!.valid.slice() : new Uint8Array(size);
      const framePayload={...a.payload};delete framePayload.preserveDisplay;delete framePayload.restoreDisplay;
      state.millingFrame = {...framePayload, resolution, changePercent:new Float32Array(size).fill(-1), revision: 0,
        referenceKey,pass:0, passComplete:false, completedPassCount:0, sums:new Float64Array(size),counts:new Uint32Array(size),previousMeans:null,previousValid:null,previousCounts:null,completedMeans:history?.means??null,completedValid:history?.valid??null,completedCounts:history?.counts??null,
        pixels:displayPixels,valid:displayValid};
    },
    beginMillingPass(state,a:PayloadAction<string>) {
      const frame=state.millingFrame;if(!frame||frame.key!==a.payload)return;
      frame.previousMeans=frame.completedMeans;frame.previousValid=frame.completedValid;frame.previousCounts=frame.completedCounts;
      // Keep the displayed image while the next pass replaces pixels as they arrive.
      frame.sums=new Float64Array(frame.pixels.length);frame.counts=new Uint32Array(frame.pixels.length);
      frame.pass++;frame.passComplete=false;frame.revision++;
    },
    completeMillingPass(state,a:PayloadAction<string>) {
      const frame=state.millingFrame;if(!frame||frame.key!==a.payload)return;
      const means=new Float64Array(frame.pixels.length),counts=frame.counts.slice();
      for(let i=0;i<means.length;i++) {
        if(frame.counts[i])means[i]=frame.sums[i]/frame.counts[i];
        else if(frame.completedValid?.[i]) {means[i]=frame.completedMeans![i];counts[i]=frame.completedCounts?.[i]??1;}
      }
      frame.completedMeans=means;frame.completedValid=Uint8Array.from(counts, count => count > 0 ? 1 : 0);frame.completedCounts=counts;
      frame.completedPassCount=(frame.completedPassCount??0)+1;frame.passComplete=true;frame.revision++;
      state.millingHistoryPersisted=false;
      state.millingHistory={resolution:frame.resolution,referenceKey:frame.referenceKey,key:frame.key,bounds:{...frame.bounds},means,valid:frame.completedValid,counts:frame.completedCounts};
    },
    appendMillingSamples(state, a: PayloadAction<{key: string; samples: number[]; changes?:number[]}>) {
      const frame = state.millingFrame;
      if (!frame || frame.key !== a.payload.key) return;
      for (let i=0; i<a.payload.samples.length; i+=2) {
        const index = a.payload.samples[i];
        if (index >= 0 && index < frame.pixels.length) {
          const change=a.payload.changes?.[i/2] ?? -1;
          frame.changePercent[index]=frame.counts[index] ? Math.max(frame.changePercent[index],change) : change;
          frame.pixels[index] = a.payload.samples[i+1]; frame.valid[index] = 1; frame.sums[index] += a.payload.samples[i+1]; frame.counts[index]++; }
      }
      frame.revision++;
    },
    clearExposureViewFrames(state) { state.exposureViewFrames = []; },
    appendExposureViewFrame(state, a: PayloadAction<{ key: string; pass?: number; bounds: ROIRequest; resolution: number; pixels: Uint16Array }>) {
      const index = state.exposureViewFrames.findIndex(frame => frame.key === a.payload.key);
      if (index < 0) state.exposureViewFrames.push(a.payload);
      else state.exposureViewFrames[index] = a.payload;
    },
    bumpRevision(state) {
      state.revision++;
    },

    setRetainVectorFeedbackOnComplete(state, a: PayloadAction<boolean>) {
      state.retainVectorFeedbackOnComplete = a.payload;
    },

    /* ---------- raster -------------------------------------------------- */

    resetRaster(
      state,
      a: PayloadAction<{
        resolution: number;
        preserveFrame?: boolean;
        continuous?: boolean;
        roi?: ROIRequest | null;
        parallelROIs?: ROIRequest[] | null;
        compositeROIs?: ROIRequest[] | null;
        initialFrame?: Uint16Array | null;
        preserveZeroSamples?: boolean;
      }>,
    ) {
      const keepExistingFrame =
        a.payload.preserveFrame === true &&
        state.resolution === a.payload.resolution &&
        state.frame.length === a.payload.resolution * a.payload.resolution;
      state.resolution = a.payload.resolution;
      if (!keepExistingFrame) {
        const length = a.payload.resolution * a.payload.resolution;
        const initialFrame = a.payload.initialFrame;
        state.frame = initialFrame?.length === length
          ? initialFrame.slice()
          : new Uint16Array(length);
        state.filled = initialFrame?.length === length ? length : 0;
      }
      // A preserved frame keeps its `filled` count, so the previous image
      // stays on screen while the new pass overwrites it from the top.
      state.cursor = 0;
      state.rasterContinuous = a.payload.continuous === true;
      state.rasterFrames = 0;
      state.rasterROI = a.payload.roi ?? null;
      state.rasterParallelROIs = a.payload.parallelROIs ?? null;
      state.rasterCompositeMask = makeCompositeMask(a.payload.compositeROIs, state.resolution);
      state.rasterPreserveZeroSamples = a.payload.preserveZeroSamples === true;
      state.pendingRasterDisplay = null;
      state.revision++;
    },
    /** Re-seed the underlay of the given display regions from `image` (the
     *  source picture drawn at the current Zoom). Sequential ROI passes keep
     *  one shared buffer, so after a Zoom change the pixels a blanked sample
     *  would keep must come from the new zoom, not the one already acquired. */
    seedVectorRegions(state, a: PayloadAction<{ image: Uint16Array; regions: ROIRequest[] }>) {
      const edge = state.vectorEdge;
      const { image, regions } = a.payload;
      if (image.length !== edge * edge || state.vectorImage.length !== edge * edge) return;
      for (const region of regions) {
        const bounds = scanRegionPixelBounds(region, edge);
        for (let y = bounds.y0; y < bounds.y1; y++) {
          const start = y * edge + bounds.x0;
          const end = y * edge + bounds.x1;
          state.vectorImage.set(image.subarray(start, end), start);
          state.vectorSampledMask.fill(0, start, end);
        }
      }
      state.revision++;
    },
    queueLiveScanDisplay(state, a: PayloadAction<{ kind: "raster" | "vector"; display: LiveDisplayGeometry }>) {
      if (a.payload.kind === "raster" && state.rasterContinuous) state.pendingRasterDisplay = a.payload.display;
      if (a.payload.kind === "vector" && state.vectorContinuous) state.pendingVectorDisplay = a.payload.display;
    },
    appendRaster(state, a: PayloadAction<{ pixels: Uint16Array }>) {
      const { pixels } = a.payload;
      const length = state.frame.length;
      if (length === 0) return;
      let offset = 0;
      // The per-sample loops below run on plain locals: reading `state.*` goes
      // through the Immer draft proxy and made partial-ROI scans ~60x slower
      // than a full frame. Destination indices come from per-axis tables.
      if (state.rasterParallelROIs?.length || state.rasterROI) {
        const size = state.resolution;
        const frame = state.frame;
        const preserveZero = state.rasterPreserveZeroSamples;
        const buildMaps = (regions: ROIRequest[]): ScanPixelAxisMaps[] =>
          regions.map((region) => scanPixelAxisMaps(scanRegionPixelBounds(region, size), size));
        // Only the parallel layout honours the composite mask and live display swaps.
        const parallel = Boolean(state.rasterParallelROIs?.length);
        let maps = parallel
          ? buildMaps(state.rasterParallelROIs!)
          : [scanPixelAxisMaps(scanRegionPixelBounds(state.rasterROI, size), size)];
        let mask = parallel ? state.rasterCompositeMask : null;
        let cursor = state.cursor;
        let passLength = length * maps.length;
        let rasterFrames = state.rasterFrames;
        while (offset < pixels.length) {
          const regionCount = maps.length;
          const n = Math.min(pixels.length - offset, passLength - cursor);
          // cursor = localIndex * regionCount + regionIndex (round-robin).
          let region = cursor % regionCount;
          const local = (cursor - region) / regionCount;
          let lx = local % size;
          let ly = (local - lx) / size;
          let m = maps[region];
          for (let i = 0; i < n; i++) {
            const destinationIndex = m.ys[ly] + m.xs[lx];
            const sample = pixels[offset + i];
            if ((preserveZero ? sample !== 0 : true) && !(region === 0 && mask !== null && mask[destinationIndex] !== 0)) {
              frame[destinationIndex] = sample;
            }
            if (++region === regionCount) {
              region = 0;
              if (++lx === size) { lx = 0; ly++; }
            }
            m = maps[region];
          }
          cursor += n;
          offset += n;
          state.filled = length;
          if (cursor < passLength) break;
          if (!state.rasterContinuous) break;
          cursor = 0;
          rasterFrames++;
          if (parallel && state.pendingRasterDisplay) {
            const display = state.pendingRasterDisplay;
            state.rasterROI = display.roi;
            state.rasterParallelROIs = display.parallelROIs;
            state.rasterCompositeMask = makeCompositeMask(display.compositeROIs, size);
            state.pendingRasterDisplay = null;
            mask = state.rasterCompositeMask;
            if (display.parallelROIs?.length) {
              maps = buildMaps(display.parallelROIs);
              passLength = length * maps.length;
            }
          }
        }
        state.cursor = cursor;
        state.rasterFrames = rasterFrames;
        state.revision++;
        return;
      }
      while (offset < pixels.length) {
        const remaining = length - state.cursor;
        const n = Math.min(pixels.length - offset, remaining);
        if (!state.rasterPreserveZeroSamples) {
          state.frame.set(pixels.subarray(offset, offset + n), state.cursor);
        } else {
          for (let i = 0; i < n; i++) {
            const sample = pixels[offset + i];
            if (sample !== 0) state.frame[state.cursor + i] = sample;
          }
        }
        state.cursor += n;
        offset += n;
        if (state.cursor > state.filled) state.filled = state.cursor;
        if (state.cursor < length) break;
        // Frame end. A single frame drops anything extra (unchanged
        // behavior); a live scan rolls over and keeps painting.
        if (!state.rasterContinuous) break;
        state.cursor = 0;
        state.filled = length;
        state.rasterFrames++;
      }
      state.revision++;
    },

    /* ---------- vector -------------------------------------------------- */

    /**
     * Configure the vector render target for a new scan. Called once by
     * the WS hook at scan start with the request's pattern and points.
     */
    setupVector(state, a: PayloadAction<SetupVectorPayload>) {
      const pattern = a.payload.pattern;
      const edge = a.payload.edge ?? VEC_EDGE;
      const scanPath = a.payload.scanPath ?? "vertical_raster";
      const source: VectorSource = pattern === "custom" && a.payload.roi ? "roi" : "vector";
      const keepImage =
        a.payload.preserveImage === true &&
        state.vectorEdge === edge &&
        state.vectorImage.length === edge * edge;
      // Sequential regions can have different point counts and alternate
      // between a default background sweep and custom ROI passes. These
      // change sample mapping, not the shared display buffer's dimensions.
      state.vectorPattern = pattern;
      state.vectorScanPath = scanPath;
      state.vectorSource = source;
      state.vectorEdge = edge;
      if (!keepImage) {
        const initialImage = a.payload.initialImage;
        state.vectorImage = initialImage?.length === edge * edge
          ? initialImage.slice()
          : new Uint16Array(edge * edge);
        state.vectorFilled = initialImage?.length === edge * edge ? edge * edge : 0;
        state.vectorSampledMask = new Uint8Array(edge * edge);
      }
      state.vectorCursor = 0;
      state.vectorContinuous = a.payload.continuous === true;
      state.vectorPasses = 0;
      state.vectorROI = a.payload.displayROI === undefined
        ? a.payload.roi ?? null
        : a.payload.displayROI;
      state.vectorParallelROIs = a.payload.parallelROIs ?? null;
      state.vectorCompositeMask = makeCompositeMask(a.payload.compositeROIs, edge);
      state.vectorPreserveZeroSamples = a.payload.preserveZeroSamples === true;
      state.pendingVectorDisplay = null;

      state.vectorCustomRenderInFrame = false;
      if (pattern === "custom" && a.payload.points && a.payload.points.length) {
        const pts = a.payload.points;
        const sourcePixels = a.payload.pointPixelIndices;
        if (sourcePixels && (sourcePixels.length !== pts.length || sourcePixels.some(index => !Number.isInteger(index) || index < 0 || index >= edge * edge))) {
          throw new Error("Custom scan source pixel map does not match the display frame");
        }
        state.vectorCustomRenderInFrame = Boolean(sourcePixels);
        const flat = new Float32Array(pts.length * 2);
        const renderFlat = new Float32Array(pts.length * 2);
        const blankMask = new Uint8Array(pts.length);
        const spotMask = new Uint8Array(pts.length);
        const bounds = customPointBounds(pts, a.payload.roi);
        for (let i = 0; i < pts.length; i++) {
          const [x, y] = pointCoords(pts[i]);
          flat[2 * i] = x;
          flat[2 * i + 1] = y;
          renderFlat[2 * i] = sourcePixels ? sourcePixels[i] % edge : mapCoordToPixel(x, bounds.x0, bounds.x1, edge);
          renderFlat[2 * i + 1] = sourcePixels ? Math.floor(sourcePixels[i] / edge) : mapCoordToPixel(y, bounds.y0, bounds.y1, edge);
          blankMask[i] = pointBlanked(pts[i]) ? 1 : 0;
          spotMask[i] = pointSpotHighlighted(pts[i]) ? 1 : 0;
        }
        state.vectorCustomPoints = flat;
        state.vectorCustomRenderPoints = renderFlat;
        state.vectorCustomBlankMask = blankMask;
        state.vectorCustomSpotMask = spotMask;
        state.vectorCustomCount = pts.length;
      } else if (pattern === "custom" && a.payload.simulationBitmap) {
        const width = Math.max(1, a.payload.simulationBitmap.width | 0);
        const height = Math.max(1, a.payload.simulationBitmap.height | 0);
        const count = width * height;
        const flat = new Float32Array(count * 2);
        const renderFlat = new Float32Array(count * 2);
        const bounds = a.payload.roi
          ? {
              x0: Math.min(a.payload.roi.x_start, a.payload.roi.x_end),
              x1: Math.max(a.payload.roi.x_start, a.payload.roi.x_end),
              y0: Math.min(a.payload.roi.y_start, a.payload.roi.y_end),
              y1: Math.max(a.payload.roi.y_start, a.payload.roi.y_end),
            }
          : { x0: 0, x1: 16383, y0: 0, y1: 16383 };
        for (let x = 0; x < width; x++) {
          for (let y = 0; y < height; y++) {
            const i = x * height + y;
            flat[2 * i] = lerp(bounds.x0, bounds.x1, width <= 1 ? 0 : x / (width - 1));
            flat[2 * i + 1] = lerp(bounds.y0, bounds.y1, height <= 1 ? 0 : y / (height - 1));
            renderFlat[2 * i] = mapCoordToPixel(x, 0, Math.max(1, width - 1), edge);
            renderFlat[2 * i + 1] = mapCoordToPixel(y, 0, Math.max(1, height - 1), edge);
          }
        }
        state.vectorCustomPoints = flat;
        state.vectorCustomRenderPoints = renderFlat;
        state.vectorCustomBlankMask = null;
        state.vectorCustomSpotMask = null;
        state.vectorCustomCount = count;
      } else {
        state.vectorCustomPoints = null;
        state.vectorCustomRenderPoints = null;
        state.vectorCustomBlankMask = null;
        state.vectorCustomSpotMask = null;
        state.vectorCustomCount = 0;
      }
      state.revision++;
    },

    setLiveVectorCustomPoints(state, a: PayloadAction<Array<VectorPointTuple | VectorPoint>>) {
      if (state.vectorPattern !== "custom" || a.payload.length !== state.vectorCustomCount) return;
      const flat = new Float32Array(a.payload.length * 2);
      a.payload.forEach((point, index) => {
        const [x, y] = pointCoords(point);
        flat[2 * index] = x;
        flat[2 * index + 1] = y;
      });
      state.vectorCustomPoints = flat;
      state.revision++;
    },

    /**
     * Append uint16 ADC samples in the order they arrive from the FPGA.
     * Each sample's pixel coordinate is derived from its sample index and
     * the active pattern.
     *
     * Default sweep mapping mirrors `service._default_vector_iter`:
     *     for x in range(edge):
     *         for y in range(edge):
     *             yield x, y
     * so sample i lands at column = i // edge, row = i % edge. Storing
     * row-major as `image[row*edge + col]` makes that
     * `image[(i % edge) * edge + (i // edge)]`.
     */
    appendVectorSamples(state, a: PayloadAction<{ values: Uint16Array }>) {
      const values = a.payload.values;
      const N = values.length;
      const edge = state.vectorEdge;
      const isDefault = state.vectorPattern === "default";
      const pts = state.vectorCustomRenderPoints;
      // Hot loops use plain locals and per-axis lookup tables: reading `state.*`
      // per sample goes through the Immer draft proxy and was the main cost of
      // partial-ROI (sequential) rendering.
      const buildMaps = (regions: ROIRequest[]): ScanPixelAxisMaps[] =>
        regions.map((region) => scanPixelAxisMaps(scanRegionPixelBounds(region, edge), edge));
      let roiMaps: ScanPixelAxisMaps | null = state.vectorROI
        ? scanPixelAxisMaps(scanRegionPixelBounds(state.vectorROI, edge), edge)
        : null;
      let parallelMaps: ScanPixelAxisMaps[] | null = state.vectorParallelROIs?.length
        ? buildMaps(state.vectorParallelROIs)
        : null;
      const fullMaps = fullFrameAxisMaps(edge);
      const image = state.vectorImage;
      const sampledMask = state.vectorSampledMask;
      const preserveZero = state.vectorPreserveZeroSamples;
      const scanPath = state.vectorScanPath;
      let compositeMask = state.vectorCompositeMask;
      const xy = { x: 0, y: 0 };
      // Samples in one pass: the default sweep covers edge x edge, custom
      // replays its point list.
      const regionSamples = vectorScanSampleCount(edge, scanPath);
      const passLength = isDefault
        ? regionSamples * (parallelMaps?.length ?? 1)
        : state.vectorCustomCount;

      let k = 0;
      while (k < N) {
        const cur = state.vectorCursor;
        const room = passLength > 0 ? passLength - cur : N - k;
        const n = Math.max(0, Math.min(N - k, room));
        if (isDefault) {
          const regionCount = parallelMaps?.length ?? 1;
          const sequentialMaps = roiMaps ?? fullMaps;
          for (let m = 0; m < n; m++) {
            const sampleIndex = cur + m;
            let regionIndex = 0;
            let localSampleIndex = sampleIndex;
            if (parallelMaps) {
              regionIndex = sampleIndex % regionCount;
              localSampleIndex = (sampleIndex - regionIndex) / regionCount;
            }
            if (!vectorScanSampleXY(localSampleIndex % regionSamples, edge, scanPath, xy)) continue;
            const maps = parallelMaps ? parallelMaps[regionIndex] : sequentialMaps;
            const destinationIndex = maps.ys[xy.y] + maps.xs[xy.x];
            if (regionIndex === 0 && compositeMask !== null && compositeMask[destinationIndex] !== 0) continue;
            const sample = values[k + m];
            if (!preserveZero || sample !== 0) {
              image[destinationIndex] = sample;
              sampledMask[destinationIndex] = 1;
            }
          }
        } else if (pts) {
          const maps = state.vectorCustomRenderInFrame ? null : roiMaps;
          for (let m = 0; m < n; m++) {
            const i = cur + m;
            if (state.vectorCustomBlankMask?.[i] === 1) continue;
            const x = pts[2 * i] | 0;
            const y = pts[2 * i + 1] | 0;
            if (x >= 0 && x < edge && y >= 0 && y < edge) {
              const destinationIndex = maps ? maps.ys[y] + maps.xs[x] : y * edge + x;
              const sample = values[k + m];
              if (!preserveZero || sample !== 0 || state.vectorCustomBlankMask !== null) {
                image[destinationIndex] = sample;
                sampledMask[destinationIndex] = 1;
              }
            }
          }
        }
        k += n;
        state.vectorCursor = cur + n;
        if (state.vectorCursor > state.vectorFilled) state.vectorFilled = state.vectorCursor;
        if (passLength <= 0 || state.vectorCursor < passLength) break;
        if (!state.vectorContinuous) {
          // Single pass: count (but do not paint) anything past the end,
          // matching the previous cursor behavior.
          state.vectorCursor += N - k;
          break;
        }
        // Pass end in a live scan: roll over and keep painting in place.
        state.vectorCursor = 0;
        state.vectorFilled = passLength;
        state.vectorPasses++;
        if (state.pendingVectorDisplay) {
          const display = state.pendingVectorDisplay;
          state.vectorROI = display.roi;
          state.vectorParallelROIs = display.parallelROIs;
          state.vectorCompositeMask = makeCompositeMask(display.compositeROIs, edge);
          compositeMask = state.vectorCompositeMask;
          if (display.initialImage?.length === state.vectorImage.length) {
            const regions = display.compositeROIs ?? display.parallelROIs ?? [display.roi];
            for (const region of regions) {
              const bounds = scanRegionPixelBounds(region, edge);
              for (let y = bounds.y0; y < bounds.y1; y++) {
                const start = y * edge + bounds.x0;
                const end = y * edge + bounds.x1;
                state.vectorImage.set(display.initialImage.subarray(start, end), start);
                state.vectorSampledMask.fill(0, start, end);
              }
            }
          }
          state.pendingVectorDisplay = null;
          roiMaps = state.vectorROI
            ? scanPixelAxisMaps(scanRegionPixelBounds(state.vectorROI, edge), edge)
            : null;
          parallelMaps = state.vectorParallelROIs?.length ? buildMaps(state.vectorParallelROIs) : null;
        }
      }
      state.revision++;
    },

    /**
     * Apply the vector line-shift correction after a completed live scan.
     *
     * Backend figure rendering uses `lineShiftPerXRow` from streamData.json
     * to deskew each X row in scan order. The live canvas stores default
     * vector data transposed as image[row * edge + col], so the equivalent
     * operation is a roll down each rendered X column.
     */
    correctVectorLineShift(
      state,
      a: PayloadAction<{ lineShiftPerXRow: number }>
    ) {
      const lineShift = Number(a.payload.lineShiftPerXRow);
      const edge = state.vectorEdge;
      if (
        state.vectorPattern !== "default" ||
        state.vectorScanPath !== "vertical_raster" ||
        !Number.isFinite(lineShift) ||
        lineShift === 0 ||
        edge <= 1 ||
        state.vectorCursor <= 0
      ) {
        return;
      }

      const corrected = new Uint16Array(state.vectorImage.length);
      for (let col = 0; col < edge; col++) {
        const shift = Math.round(col * lineShift);
        const normalizedShift = ((shift % edge) + edge) % edge;
        for (let row = 0; row < edge; row++) {
          const srcRow = (row - normalizedShift + edge) % edge;
          corrected[row * edge + col] = state.vectorImage[srcRow * edge + col];
        }
      }
      state.vectorImage = corrected;
      state.revision++;
    },

    /** Clear the vector image without touching pattern / points config.
     *  Used by the Stop / Clear buttons. */
    resetVector(state) {
      state.vectorImage = new Uint16Array(state.vectorEdge * state.vectorEdge);
      state.vectorCursor = 0;
      state.vectorFilled = 0;
      state.revision++;
    },
  },
  extraReducers: builder => {
    builder.addMatcher(action => ["processing/setPatternRoi", "processing/createPatternRoi", "processing/clearPatternRoi", "processing/undoPatternRoi"].includes(action.type), state => {
      state.millingFrame = null;
    });
  },
});

export const {
  resetMillingFrame, appendMillingSamples, beginMillingPass, completeMillingPass, restoreMillingHistory, markMillingHistorySaved,
  bumpRevision,
  clearExposureViewFrames,
  appendExposureViewFrame,
  resetRaster,
  appendRaster,
  queueLiveScanDisplay,
  seedVectorRegions,
  setupVector,
  setLiveVectorCustomPoints,
  appendVectorSamples,
  correctVectorLineShift,
  resetVector,
  setRetainVectorFeedbackOnComplete,
} = slice.actions;

export default slice.reducer;

function makeCompositeMask(regions: ROIRequest[] | null | undefined, edge: number): Uint8Array | null {
  if (!regions?.length) return null;
  const mask = new Uint8Array(edge * edge);
  for (const region of regions) {
    const bounds = scanRegionPixelBounds(region, edge);
    for (let y = bounds.y0; y < bounds.y1; y++) {
      mask.fill(1, y * edge + bounds.x0, y * edge + bounds.x1);
    }
  }
  return mask;
}

function customPointBounds(
  points: Array<VectorPointTuple | VectorPoint>,
  roi?: ROIRequest | null
): { x0: number; x1: number; y0: number; y1: number } {
  if (roi) {
    const x0 = Math.min(roi.x_start, roi.x_end);
    const x1 = Math.max(roi.x_start, roi.x_end);
    const y0 = Math.min(roi.y_start, roi.y_end);
    const y1 = Math.max(roi.y_start, roi.y_end);
    return { x0, x1, y0, y1 };
  }

  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const point of points) {
    const [x, y] = pointCoords(point);
    if (x < x0) x0 = x;
    if (x > x1) x1 = x;
    if (y < y0) y0 = y;
    if (y > y1) y1 = y;
  }
  if (!Number.isFinite(x0) || x0 === x1) {
    x0 = 0;
    x1 = 16383;
  }
  if (!Number.isFinite(y0) || y0 === y1) {
    y0 = 0;
    y1 = 16383;
  }
  return { x0, x1, y0, y1 };
}

function pointCoords(point: VectorPointTuple | VectorPoint): [number, number] {
  if (Array.isArray(point)) {
    return [point[0], point[1]];
  }
  return [point.x, point.y];
}

function pointBlanked(point: VectorPointTuple | VectorPoint): boolean {
  return Array.isArray(point) ? point[3] === true : point.blank === true;
}

function pointSpotHighlighted(point: VectorPointTuple | VectorPoint): boolean {
  if (Array.isArray(point)) {
    return point[4] === 1 && point[3] === false;
  }
  return point.passIndex === 1 && point.blank === false;
}

function mapCoordToPixel(value: number, start: number, end: number, edge: number): number {
  const denom = end - start;
  if (edge <= 1 || denom === 0) return 0;
  const t = (value - start) / denom;
  return Math.max(0, Math.min(edge - 1, Math.round(t * (edge - 1))));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}
