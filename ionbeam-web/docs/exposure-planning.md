# Exposure planning in physical units (refactor iteration 1)

`frontend/src/lib/exposurePlan.ts` plans a pattern from beam physics instead of image pixels. Sources: the FEI *Pattern Scan Strategy* / *Beam Overlap* slides, the FIB Pattern technical notes (dose, dwell, DAC, point limits) and `LENS 1 PRELENS.xls` (beam current to spot size, already in `LensLookup`).

## Model

| Quantity | Formula | Source |
| --- | --- | --- |
| Spot diameter d | `lookupSpotSize(table, kV, I)` | lens table |
| Point spacing s | `d (1 - OL/100)`, i.e. `OL = (d - s) / d` | Beam Overlap slide |
| Lattice | whole number of spots per axis, cell-centred, serpentine along the long axis (or X/Y) | Pattern Scan Strategy slide, Axis Scan |
| Charge per spot | `I[pA] * dwell[us] * 1e-9` nC | |
| Dose per pass | charge per spot / (pitchX * pitchY) | |
| Passes | `ceil(dose / dose-per-pass)` unless set explicitly | |
| Beam-on time | `count * dwell * passes` | |
| Depth <-> dose | `depth = dose * Sr` (um^3/nC); needs a calibrated Sr, never defaulted | `.mtr` Sr |

Overlap 50% suits sputtering/imaging, 0% etching/depositing, -50% large gas patterns. `Count` is spots inside the true shape (`MODEL_REGISTRY.contains`), independent of `vector_resolution`. `exposureVectorPoints` merges spots that land on one DAC code and sums their dwell, so dose survives spacing finer than one DAC step; `planExposure` warns in that case when given the field width.

## Finding that shapes the next step

For the Free hand ROI in the reviewed screenshot (42.85 x 48.03 um, 150 pA, 35 nm spot, 50% overlap) the lattice has about 6.7 million spots, with about 3 passes at 1 us for 1 nC/um^2. That is above this app's 250,000-point list bound and above the manual's 1,000,000 limit. Client-built point lists therefore cannot carry physically spaced patterns of this size. `exposureSpots` throws rather than truncating.

## Iteration 2: service-side lattice (`pattern: "lattice"`)

The service now generates the spots, so no point list crosses the wire.

- `glasgow_service/exposure_lattice.py`: dependency-free generator in DAC space (rect, ellipse/ring, polygon). `build_lattice`, `count_spots` and `spot_centres` mirror `latticeSpec`, `countSpots` and `exposureSpots`; `lattice_points` yields a lazy serpentine stream, repeats it per pass, and merges spots that land on one DAC code (dwell summed).
- `VectorRequest.lattice` (`LatticeRequest`: shape, `pitch_x`/`pitch_y` in DAC codes, `axis`, `dwell` ticks, `passes`) is required with, and only valid with, `pattern: "lattice"`. `pre_process` is rejected because it would encode every point into memory. A total above 200,000,000 points is rejected as a likely pitch typo.
- `service.py`: `_build_vector_cmd` passes the lazy stream as `points_factory`; simulation paths and pass-sample counts handle it. `link_dwell` is the lattice dwell.
- Frontend: `latticeRequest.ts` converts µm spacing to DAC pitch per axis and shapes to DAC (ellipse on the plain FOV map, polygon under rectified scan geometry; rings need the plain map). Processing Run now sends this request; the stream hook counts exposure payloads and never appends them to the image buffer.
- Parity: `glasgow_service/tests/fixtures/lattice_golden.json` is generated from the TypeScript planner (`node scripts/gen-lattice-golden.mjs`) and checked by both the TS and Python tests, spot for spot.

## Scan and Run are separate

Processing **Scan** remains an image acquisition and follows Controls settings (Zoom, ROI scan, dwell and scan path). Processing **Run** prepares one finite lattice request for each enabled pattern with a drawn ROI. It uses the pattern's beam-current reference, dwell, overlap, dose/passes and X/Y axis; it maps the saved world-space pattern through the full-field DAC mapping. Controls Zoom, ROI-scan state, vector resolution, dwell and scan path are not inputs to Run. The axis radio defaults to X (horizontal serpentine); Y uses vertical serpentine.

Lattice traversal starts at the displayed top edge (low Y) and proceeds toward high Y, reversing the fast-axis direction on each row (or column for Y-axis scans). The bounded simulation preview samples only cells from that same lattice, so it does not add circumference or boundary points. Spot count and pass segmentation are unchanged. Lattice requests have no idle timeout; Stop remains available and connection heartbeats still detect a lost session.

The service rejects live Zoom/ROI/gray-rule updates during lattice exposure. Lattice detector payloads are counted for stream progress and are not rendered as image pixels; Run leaves the Scan image untouched. Exposure uses the first voltage in `LensLookup` (currently 30 kV). The Beam current field informs the spot-size lookup; it does not program the instrument current. Set the instrument to the recipe current before starting.

The web pattern and step editors display dwell in milliseconds per spot per pass. Catalogue values, stored recipes and recipe imports and exports use microseconds. The planner rounds dwell up to whole ADC conversions using the configured half-period and the 48 MHz clock, then encodes the conversion count minus one. Dose and estimated beam-on time use the rounded dwell. The default six-clock ADC period is 0.125 µs, so 0.001 ms requests eight conversions. Advanced Milling also captures and matches a drift-reference image before each pass after the first, which adds wall-clock overhead as the pass count increases.

Solid Box and Profile start with a 5.70 × 4.66 µm footprint, 0.50 ms dwell, 1,000 pA beam-current reference, 50% overlap and a target dose of 7 nC/µm². Click to place the first box at the configured size or drag to choose its dimensions. At the default ADC period this footprint plans 23 passes.

## Still open

1. Pattern card workflow/material selectors describe image-gray workflows and are not inputs to Run's exposure lattice; they are now grouped under a Scan-only section.
2. Actual milling depth still needs a calibrated material removal rate; the LENS table has no removal-rate data.
3. `ionbeam-web/backend/src/mockHardware.ts` does not know `lattice`.
4. Hardware validation of a multi-million-point stream (host-link pacing, `VECTOR_MAX_CHUNK_POINTS`, abort latency) has not been run.
5. Cross-section recipes, Sr in the material catalogue, and the `.PAT` dwell-unit trap.

Tests: `npm run test:compile && node --test tests/exposurePlan.test.mjs` in `ionbeam-web/frontend`; `python -m pytest glasgow_service/tests/test_exposure_lattice.py glasgow_service/tests/test_lattice_vector_service.py` from the repo root.


## Simulation visualization iteration

References reviewed again: `Focused Ion Beam patternning-Basics.pdf` (both slides),
`Patterning.pdf` printed page 2-60, `FIB Pattern 图形加工功能技术整理.docx`
sections 2.1, 6.2, 8.3, and `LENS 1 PRELENS.xls`, Sheet1 A1:F22. The workbook's
30 kV / 150 pA row specifies 350 Å = 35 nm; 50% overlap gives 17.5 nm nominal pitch.
The two PDFs establish the serpentine spot lattice, five boxes at different levels,
and serial advancing cleaning lines. The technical note's overlapping-box description
informs the simulation geometry; it does not specify a unique box-depth algorithm.

In simulation (`is_production === false`), Run prepares the complete step queue before
starting the first exposure. Stair cut defaults to five successively smaller overlapping
boxes, ordered by the saved direction. Every subsequent box adds another exposure layer
toward the deepest band. Depth labels divide the requested depth evenly across the bands;
this is an illustrative requested profile, not a material removal calibration. Clean line
creates one single-row lattice request per saved cleaning line, running all passes of one
line before advancing to the next. The saved Line spacing remains an explicit override
of the reference's overlap-derived line advance, and is reported separately from spot
pitch. Up to 1000 cleaning lines are supported; an excessive or empty sequence fails
before any request starts. Along-line pitch still comes from beam diameter and overlap.
Production Run keeps a single lattice for every pattern except Stair cut (see "Stair cut per-step
recipe") and Cleaning line, which both run the same step sequence as simulation. `cleaningExposureSteps`
(`patternExposure.ts`) is shared by Run, the card spot/time readouts and the canvas planning lattice, so
production no longer plans one solid lattice over the whole ROI for a cleaning line. Calibrated depth for
cleaning lines remains open.

The ROI preview and image canvas draw a separate SVG exposure layer. Cyan marks the
planned spot path; each step has its own colored accumulated trace, and a white marker
shows the latest sampled preview position. Gray stair bands align with the requested
final depth, darker for deeper. Completed traces remain visible; Stop freezes the received
trace, and starting Scan replaces the exposure workflow. Scan image pixels remain unchanged.

`exposurePreview.ts` samples at most about 3000 lattice centres for the whole scene
(up to 4000 for 1000 very short lines), with bounded work even for multi-million-cell
plans. It preserves serpentine direction and shape clipping, avoids bridges across ring
holes or unsampled concave polygon intervals, and marks the display as a sampled simulation
preview. The representative dots have a readable display radius rather than physical beam
size. Stream sample counts drive the preview; first-pass footprints persist while the
marker wraps on subsequent passes. Mapping is schematic for clipped shapes, estimated
counts, rectified geometry, or spots merged onto one DAC code, and is not hardware position
telemetry or a measured exposure/depth counter.

The canvas bottom message panel freezes the prepared settings, showing pattern/step/status,
current reference, beam diameter, nominal pitch, overlap, dwell, axis, planned spots per pass,
passes, and the cleaning-line spacing override. All new labels are available in English,
simplified Chinese, and traditional Chinese. The distribution builder explicitly requires
both preview libraries and the overlay component; frontend dist is regenerated locally and
deploy hosts continue rebuilding it from the packaged frontend source.

Verification: frontend production build; `exposurePreview`, `exposurePlan`,
`processingPatterns`, and `scanParamChip` tests; distribution deployment-safety tests.
An isolated local browser fixture exercises the actual overlay/message components for
running, completed, and stopped states without requiring sign-in or issuing hardware commands.


## Dedicated exposure controls in the Patterns header

The **Patterns** card header contains Parallel (default off), Stop, and Start.
When Patterns is visible, the split fits the left column to the measured controls
and icon row. Window, font, catalogue, and language changes update the fit.
Dragging the divider respects that measured minimum. On narrow stacked layouts,
the card can scroll horizontally to retain a single row.
The panel stays mounted when hidden so an exposure continues across tab changes.
The selected pattern card stays at the top of the stack while its inputs are locked
during a run. Execution still follows the recipe order.

`ExposureControls.tsx`, `useExposureRun.ts`, and `exposureSlice.ts` own the exposure lifetime,
progress, errors, abort acknowledgement, and socket. Regular Processing controls now
provide Scan / Stop / Infinite exclusively for image acquisition. Exposure does not read
scan resolution, dwell, scan path, Zoom, ROI-scan selection, Preview, or scan Parallel;
it uses the saved pattern recipes and the field-to-DAC mapping. Exposure lattice samples
update exposure progress. View frames update the Processing image buffers. Overlays, bottom messages and
pattern exposure readouts use `exposure.progress`. Image workflows keep their own
`processing.workflowProgress`. The canvas draws hollow circles for planned and traced
spots. A finished preview stays in world coordinates when the recipe is edited or
the image changes. Editing the recipe clears its exposure readouts while preserving
the canvas preview. Removing a pattern also removes its active and retained exposure
steps, including stopped traces and depth bands. Undoing a drawing hides exposure
geometry whose pattern has no ROI. Other patterns retain their previews. A
new run keeps the prior preview visible while authentication and planning are in progress,
replacing it only when the new step queue is ready. Authentication failures therefore do
not erase the last trace. Expired sessions and insufficient exposure permissions have
distinct errors. The canvas message area displays exposure errors even if planning
fails before the first step. Trace updates are batched while samples stream in.

Parallel off finishes each step and all its passes before advancing. Parallel on lazily
interleaves scan-line requests from each enabled pattern on the single beam, so both
patterns make progress during the same round. Each pattern's pass and Stair cut step order
is preserved, and patterns with fewer passes finish earlier. The hardware still exposes
one segment at a time. Cleaning lines require serial execution: enabling Parallel with a
cleaning-line pattern disables Start and displays an explanation. Parallel cannot be
changed during an exposure.

View requests one full-field raster frame immediately while idle or at the next
exposure pass boundary while exposing. It uses a raster WebSocket, updates both
Processing image modes, and continues with the next unexposed pass. The Glasgow
service owns one physical scan path at a time, so the raster cannot run concurrently
with an active lattice command; finishing the current pass first preserves its
traversal and avoids aborting or replaying any cells.
Cell ranges use the original serpentine traversal, with direct offsets and preserved
row parity. Cell ranges are bounded by programmed dwell and host encoding workload. The
lattice stream has no idle timeout, while connection heartbeats and the Stop control remain
active.

The beam session retains ownership through View and resume. Repeated clicks coalesce
into one pending frame. View uses the raster resolution and dwell and the full DAC field.
Simulation uses larger image packets. Exposure simulation batches up to 65536 samples
without per-packet playback sleeps. Shape counts are cached, and exposure streams do
not retain image buffers or schedule CSV/PNG dumps. View and lattice completion is
relayed immediately by the proxy, independently of database and image bookkeeping.
Requested cell traversal, clipping, dwell, passes, and delivered charge remain covered
by the lattice tests.

View ignores pattern ROIs, scan Zoom, gray filters, and scan Parallel. The completed
frame appears beneath the retained lattice. Scan parameters and scan phase remain
unchanged. Failed or incomplete View frames preserve the last image and report their
own error. Stop cancels a queued View or aborts its active stream and cancels remaining
exposure segments.

The shared instrument ownership guard excludes scans in both workspaces while an exposure
is preparing, running, or stopping, and excludes exposure while a scan owns the instrument.
Exposure Stop cancels future queue entries and holds ownership until the HTTP abort and
socket shutdown settle, preventing a delayed exposure abort from cancelling a newly started
scan. Completed/stopped/error previews remain available. The existing scan Stop handles
only its scan controller; exposure Stop handles only its exposure controller.
Replacing the scan image buffer also leaves the separate exposure overlay intact.

Validation for this iteration: real component/hook integration with a mocked transport
checks header placement, Parallel off, serial five-step execution, repeated-click exclusion,
Stop/abort acknowledgement, scan-versus-exposure ownership, error isolation, unchanged scan
state and acquired pixels, tab switching, active card placement, and the cleaning-line restriction. Scheduler tests verify pass
interleaving, dependency order, and lazy high-pass recipes. Production build and deployment
packaging are refreshed, with the app, Patterns panel, styles, controller, state, scheduler, and exposure controls explicitly
required by the distribution builder.


## Stair cut per-step recipe

Review finding: Stair cut had one parameter set for all steps, and only simulation expanded it into steps; production Run exposed one lattice over the whole ROI. Each step removes a different layer (possibly a different material), so one shared set cannot describe it.

- `lib/stairRecipe.ts` holds the per-step recipe: `enabled`, cumulative `depth` (um), `dwell`, `overlap`, `passes`, `material` (label) and `removalRate` Sr (um^3/nC). Recipe row count follows the selected technology node or imported recipe. The separate card-level Loops count repeats each enabled step's planned passes; card-level Depth/Dwell/Overlap stay the defaults, and a step stores only fields the operator overrode (`PatternInstance.stairSteps`, sparse, index = step - 1), so editing a card value still moves every step that was not overridden.
- Beam current is intentionally not per step: the app does not program the instrument current (it only feeds the spot-size lookup), so a per-step value would promise a change the hardware does not make. Set the instrument current before Start.
- Depth is cumulative and must not decrease. Steps nest (step i exposes the box over strips i..n), so strip k receives k layers. A disabled step is skipped; its strip then gets one layer fewer.
- Passes: explicit per-step `passes`, unless the step has a calibrated Sr. Then `dose = (depth_i - depth_(i-1)) / Sr` for the layer that step adds and passes derive from dose (`planExposure`). The card-level Loops setting multiplies that planned count. Sr is never defaulted.
- The exposure sequence (`prepareExposureSequence`) builds one lattice per enabled step in production and simulation and fails before any request starts if the recipe is invalid (message names the step). Serial execution keeps the step order; Parallel keeps step dependencies (existing scheduler tests).
- UI: a "Receipes" table in the Stair cut card (empty cell = card value, shown as placeholder), with CSV/JSON Import, CSV Export (a template that round-trips) and Reset. Import columns: `step,enabled,depth,dwell,overlap,passes,material,removalRate`. Importing sets the geometry's recipe row count without changing Loops.
- Tests: `frontend/tests/stairRecipe.test.mjs`.

### Observing each depth: After step, Pause and Resume

Each step has an **After step** setting: *Continue* (default), *View* (one full-field frame once the step has finished, using the existing View path and raster settings) or *View + pause* (the same frame, then the run waits). While paused the exposure phase is `paused`: the recipe stays locked, the instrument stays owned by the exposure (scans cannot start), Start becomes **Resume**, Stop ends the run as stopped, and the header View button can still take another frame. No pause is inserted after the last step. In Parallel mode the setting applies when a step's final pass completes. Import/export carries it as the `after` column (`none`, `view`, `viewPause`; spellings such as "View + pause" are accepted).

### Image-guided workflows are Scan-only

The Workflow / Material / "Use workflow" controls (Area removal, MaterialLinelCut, EvenLinelCut) select pixels from an acquired image by gray level and run on the Scan path. Exposure Start never reads them. They now sit in a collapsed "Image-guided removal (Scan only)" section of the pattern card, which opens by itself when a non-default workflow is selected, with a note that exposure uses the step recipe. Behaviour is unchanged; only the presentation was separated.

Tests: `frontend/tests/stairPause.test.mjs` (pause after View, Resume, Stop while paused, no pause after the last step, straight-through default).

Still open for this feature: (1) automatic image-based end-point decision after View (the operator decides today); (2) a per-step beam current needs an instrument-current command; (3) Sr in the material catalogue (today typed per step); (4) hardware validation of production Stair cut; (5) the native client does not yet have the step table (native does not execute exposure).
