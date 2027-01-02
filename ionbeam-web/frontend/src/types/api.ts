/**
 * Mirrors the Pydantic models in glasgow_service.models. If those models
 * change, update this file in lockstep — the API contract is the single
 * source of truth.
 */

export type DeviceState =
  | "disconnected"
  | "connecting"
  | "idle"
  | "busy"
  | "error";

export interface ServiceStatus {
  scan_selector?: {event: string; readback_available: boolean} | null;
  state: DeviceState;
  last_error: string | null;
  warnings?: string[];
  scans_completed: number;
  chunks_in_flight: number;
  vacuum_enabled: boolean;
}

export type VacuumBorderState = "off" | "waiting" | "ready" | "error";

export interface VacuumPumpState {
  name: string;
  power: boolean;
  threshold: number;
  value: number | null;
  port_a_value: number;
  port_b_value: number;
  write: string;
  read: string;
  border: VacuumBorderState;
  ready: boolean;
  /** Cascade stage from the pump's groupName in vacuumSystem.json. */
  group: string | null;
  /** Isolation valve of this pump ("V2"); null when the hardware has none. */
  valve?: string | null;
  /** Controller's valve state; the card's slide switch shows it. */
  valve_open?: boolean;
  /** Running, but the reading rose above its value after being ready. */
  excursion?: boolean;
}

export interface VacuumSystemStatus {
  device_id: string;
  voltage: number;
  connected: boolean;
  simulation: boolean;
  is_production?: boolean;
  control_transport: "sbc-simulation" | "raspberry-pi-gpio";
  running: boolean;
  runtime_seconds: number;
  cascade_stopped: boolean;
  isVacuumSystemReady: boolean;
  high_voltage_power: boolean;
  last_error: string | null;
  alarms?: string[];
  updated_at: string | null;
  pumps: VacuumPumpState[];
}

export interface RasterRequest {
  simulation_only?: boolean;
  profile_beam_run?: string;
  resolution: number;     // 1..2048
  dwell: number;          // 0..65535; 0 is one ADC sample/pixel
  latency_bytes: number;  // >= 2
  frame_blank: boolean;
  cookie: number;         // 0..65535
  preview?: boolean;
  exposure_view?: boolean;
  /** Output bit-depth for the SynchronizeCommand. Backend defaults to
   *  "SixteenBit" when omitted, so this field is optional for frontends
   *  that don't expose a control for it. */
  output_mode?: "SixteenBit" | "EightBit";
  adc_valid: boolean;
  do_validate: boolean;
  /** Infinite / live scan (WebSocket only): the service keeps one FPGA
   *  command stream open and scans frame after frame until Stop, like
   *  OBI's live scan. Samples wrap at the frame end; `done` arrives only
   *  after Stop. */
  continuous?: boolean;
  roi?: ROIRequest | null;
  /** DAC regions traversed in one scan command, in display order. */
  parallel_rois?: ROIRequest[] | null;
  parallel_simulation_bitmaps?: SimulationBitmap[] | null;
  parallel_simulation_bitmap_ids?: string[] | null;
  simulation_bitmap_id?: string | null;
  queue_id?: string;
  queue_index?: number;
  /** Browser-provided grayscale crop for simulation-only raster scans.
   *  Production hardware ignores it and uses the DAC ROI normally. */
  simulation_bitmap?: SimulationBitmap | null;
  /** Browser-session simulator settings. Used only for non-production scans. */
  simulation?: Record<string, unknown>;
}

export type VectorPattern = "default" | "custom";
/** What the service accepts. "lattice" has no image-grid display path yet, so the display layer keeps VectorPattern. */
export type VectorRequestPattern = VectorPattern | "lattice";
/** Service-generated beam-spot lattice, in DAC codes (see glasgow_service/exposure_lattice.py). */
export type LatticeShapeRequest =
  | { kind: "rect"; x0: number; x1: number; y0: number; y1: number }
  | { kind: "ellipse"; cx: number; cy: number; rx: number; ry: number; inner_rx?: number; inner_ry?: number }
  | { kind: "frame"; outer: [number, number][]; inner: [number, number][] }
  | { kind: "polygon"; points: [number, number][] };
export interface LatticeRequest {
  tile_dwell?: number[];
  dac_offset?: [number, number];
  cell_start?: number;
  cell_end?: number;
  shape: LatticeShapeRequest;
  pitch_x: number;
  pitch_y?: number | null;
  axis: "long" | "x" | "y";
  /** ADC-average ticks: N averages N + 1 conversions. */
  dwell: number;
  passes: number;
}
export type VectorScanPath =
  | "vertical_raster"
  | "vertical_serpentine"
  | "horizontal_sawtooth"
  | "horizontal_triangle";
export type VectorFeedbackMode = "standard" | "adaptive_gray_feedback" | "profile_gray_mask";

export interface VectorPoint {
  x: number;
  y: number;
  dwell: number;
  /** When true, the beam is explicitly blanked for this point. */
  blank?: boolean | null;
  /** Explicit custom-point pass order: 1 = primary, 2 = secondary. */
  passIndex?: number | null;
}

export type VectorPointTuple =
  | [number, number, number]
  | [number, number, number, boolean | null]
  | [number, number, number, boolean | null, number | null];

export interface VectorRequest {
  profile_beam_run?: string;
  simulation_only?: boolean;
  diagnostic_context?: {run_id: string; step_id: string; pass_index: number; segment_index: number};
  pattern: VectorRequestPattern;
  scan_path: VectorScanPath;
  points: Array<VectorPointTuple | VectorPoint> | null;
  /** Required with pattern "lattice" (and only then); pre_process must be false. */
  lattice?: LatticeRequest | null;
  preview?: boolean;
  /** Infinite / live scan (WebSocket only): the service replays the point
   *  list pass after pass on one FPGA command stream until Stop. Samples
   *  wrap at the pass end; `done` arrives only after Stop. */
  continuous?: boolean;
  /** Finite replay count for a continuous vector scan session. */
  frames?: number;
  /** Default-pattern density on each axis. Valid range: 1..2048.
   *  Coverage stays the full DAC range; smaller values just sample
   *  sparser. Ignored when pattern=custom. */
  vector_resolution: number;
  /** Default-pattern dwell: N takes N + 1 ADC samples of 125 ns each. Ignored when pattern=custom,
   *  because custom points already carry per-point dwell values. */
  dwell: number;
  latency_bytes: number;
  output_mode: "SixteenBit" | "EightBit";
  adc_valid: boolean;
  feedback_mode?: VectorFeedbackMode;
  profile_gray_mask?: {roi: ROIRequest; resolution: number; pixels: string};
  /** Confirmed gray interval in 8-bit UI units (0..255). */
  gray_level_range?: [number, number] | null;
  /** True blanks values inside the range; false blanks values outside it. */
  gray_level_skipped?: boolean | null;
  /** ROI target-gray simulation: lower brighter pixels toward this value after each pass. */
  target_gray_level?: number | null;
  beam_type?: "NoBeam" | "Electron" | "Ion";
  external_control?: boolean;
  cookie: number;
  pre_process: boolean;
  do_validate: boolean;
  roi?: ROIRequest | null;
  /** DAC regions traversed in one scan command, in display order. */
  parallel_rois?: ROIRequest[] | null;
  parallel_simulation_bitmaps?: SimulationBitmap[] | null;
  parallel_simulation_bitmap_ids?: string[] | null;
  simulation_bitmap_id?: string | null;
  queue_id?: string;
  queue_index?: number;
  /** Browser-provided grayscale crop for simulation-only vector scans.
   *  Production hardware ignores it and uses the DAC points normally. */
  simulation_bitmap?: SimulationBitmap | null;
  /** Browser-session simulator settings. Used only for non-production scans. */
  simulation?: Record<string, unknown>;
}

export type DacRampAxis = "x" | "y";

/** Single-axis DAC linearity/ramp check — production port of upstream
 *  OBI's manual_dac_ctrl.RampControl. Sweeps one DAC axis across its
 *  full 14-bit range while the other is held at `fixed_code`, unlike
 *  RasterRequest/VectorRequest which always cover both axes. Maps 1:1
 *  to glasgow_service.models.DacRampRequest. */
export interface DacRampRequest {
  axis: DacRampAxis;
  fixed_code: number;   // 0..16383
  dwell: number;        // 0..65535; 0 is one ADC sample/pixel
  latency_bytes: number; // >= 2
  cookie: number;        // 0..65535
  beam_type: "NoBeam" | "Electron" | "Ion";
  external_control: boolean;
  adc_valid: boolean;
}

export type BeamHoldBeam = "on" | "blanked";

/** Blank takeover check: park the beam and record the detector. Maps 1:1
 *  to glasgow_service.models.BeamHoldRequest. */
/** The scan a beam hold reproduces (glasgow_service BeamHoldScanPlan). */
export interface BeamHoldScanPlan {
  frame_pixels: number;
  dwell: number;
  frames: number;
  /** null: the service default, as a vector scan uses. */
  frame_blank: boolean | null;
}

export interface BeamHoldRequest {
  x_code: number;        // 0..16383
  y_code: number;        // 0..16383
  beam: BeamHoldBeam;
  dwell: number;         // sampling dwell of the trace (dwell + 1 conversions)
  /** Reproduce this scan's takeover: frames, frame time, Frame blank. */
  match?: BeamHoldScanPlan;
  /** Without `match` only: stop after this many seconds. */
  duration_s?: number;
  /** Session simulation override; the hold runs only when scans use the hardware. */
  simulation?: Record<string, unknown>;
  latency_bytes: number;
  cookie: number;
  external_control: boolean;
  adc_valid: boolean;
}

export interface SimulationBitmap {
  /** Native source coordinates retained when only the exposure ROI crop is uploaded. */
  source_image_size?: [number, number] | null;
  source_pixel_offset?: [number, number] | null;
  /** Commanded DAC -> normalized source-image coordinates, row-major affine 2x3. */
  source_transform?: [number, number, number, number, number, number] | null;
  width: number;
  height: number;
  pixels: Array<number | SimulationBitmapPixel>;
  /** DAC area represented by the pixels; enables live ROI zoom over one source image. */
  source_roi?: ROIRequest | null;
}

export interface SimulationBitmapPixel {
  transparent?: boolean;
  value: number;
  /** When true, the scan sampler treats this pixel as skipped/blanked. */
  isHighlighted?: boolean | null;
  /** `true` skips highlighted pixels, `false` spots them, `null` means normal scan. */
  isSkipped?: boolean | null;
  /** Per-pixel beam blank state, used by custom point expansion and simulation. */
  blank?: boolean | null;
}

/**
 * ROI bounds, in DAC codes (0..16383). The backend feeds these
 * directly into `DACCodeRange(start=lo, count=N, step=…)` — no
 * scaling, no unit conversion. The frontend is responsible for
 * mapping any user-facing world units (µm, mm, etc. — entered in
 * the ROI editor's "X origin / X end / Y origin / Y end" inputs)
 * into this DAC range before sending the request.
 *
 * See `worldSelectionToDacROI` in `lib/roiDac.ts` for the
 * mapping. The full FOV (`x_origin..x_end`, `y_origin..y_end` in
 * world units) corresponds to the full DAC range 0..16383.
 *
 * Pydantic enforces `0 ≤ x_start, x_end ≤ 16383` and rejects
 * `x_start == x_end` (zero-width ROI) — see ROIRequest in
 * glasgow_service.models.
 */
export interface ROIRequest {
  x_start: number;
  x_end: number;
  y_start: number;
  y_end: number;
}

export interface ValidationCheck {
  name: string;
  passed: boolean;
  detail: string | null;
}

export interface ScanValidation {
  passed: boolean;
  checks: ValidationCheck[];
}

export interface ScanResult {
  /** Frozen while this run still owns the instrument; never read another run's /last output. */
  artifacts?: { csvDataUrl: string | null; figureDataUrl: string | null };
  kind: "raster" | "vector";
  chunks: number;
  bytes: number;
  csv_filename?: string | null;
  image_filename?: string | null;

  // raster-only:
  resolution?: number | null;
  dwell?: number | null;
  expected_chunks?: number | null;
  pixels_per_chunk?: number | null;

  // vector-only:
  process_time_s?: number | null;

  // shared:
  send_time_s?: number | null;
  /** True when the server is holding the chunk buffer for this scan,
   *  enabling the /scan/last/csv and /scan/last/figure downloads. */
  has_data?: boolean;
  validation?: ScanValidation | null;
}

/** Returned by GET /scan/last/meta. Null when no scan has run yet. */
export interface LastScanMeta {
  kind: "raster" | "vector";
  chunks: number;
  source: "validated" | "stream" | null;
  resolution?: number | null;
  latency_bytes?: number | null;
  pattern?: string | null;
  csv_filename?: string | null;
  image_filename?: string | null;
}

/** Server defaults harvested from streamData.json by GET /defaults.
 *
 * `raster` / `vector` are the raw camelCase JSON blocks from
 * streamData.json — used by older code paths and the display-render
 * extras (lineShiftPerXRow, adcLatency, etc.).
 *
 * `raster_params` / `vector_params` are the normalized snake_case
 * params produced by RasterParams.to_public_dict() / VectorParams
 * .to_public_dict() on the server. These are the preferred shape
 * for new code — they map 1:1 to RasterRequest / VectorRequest
 * fields, no client-side translation needed.
 */
export interface ServerDefaults {
  blanking_config?: {blank_when_released: boolean; stall_blank_ms: number; frame_blank: boolean};
  recess_feedback?: Partial<Record<"blank_readback" | "measured_charge" | "qualified_endpoint" | "hardware_interlock", boolean>>;
  milling_drift_registration?: boolean;
  milling_registration_resolutions?: number[];
  exposure_cell_ranges?: boolean;
  simulation_only_guard?: boolean;
  profile_gray_mask?: boolean;
  /** Node proxy keeps one authenticated channel for the whole exposure run. */
  exposure_session_stream?: boolean;
  raster: Record<string, unknown>;
  vector: Record<string, unknown>;
  simulation?: Record<string, unknown>;
  adc?: Record<string, unknown>;
  mag_calibration?: Record<string, unknown>;
  ev?: number;
  raster_params?: Record<string, unknown>;
  vector_params?: Record<string, unknown>;
  selected_beam?: "ebeam" | "ion";
  is_production?: boolean;
  /** Service policy gate for the external 8-pole deflection takeover. */
  allow_external_takeover?: boolean;
  /** Relay switch delay at takeover and at hand-back. */
  takeover?: { ext_switch_delay_ms?: number };
  adc_test?: boolean;
  version?: string;
}
