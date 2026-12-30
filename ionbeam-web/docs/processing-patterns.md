# Processing tab (web app)

A **Processing** tab sits next to Scan. It draws pattern ROIs on the ROI canvas; running patterns on the beam is not part of iteration 1.

**Config.** `GlasgowDataIO/Json/processingPatterns.json` (shared with the native app; override with `PROCESSING_PATTERNS_CONFIG`). The backend serves it, validated, at `GET /api/processing/patterns` (`backend/src/processingPatternsConfig.ts`). `Patterns` is a list of one-key objects like the deploy workflow's `Actions`: the key is the pattern name, the value has `skip`, `model`, `roi` (`rect` / `circle` / `ring` / `polygon`), `caption`, `icon` and a `parameters` schema. `skip: true` entries are never sent to the browser. A bad entry is reported in the Patterns card and does not hide the others.

`processingPatterns.json` points to `stepReceipes.json` through its `StairReceipes.$ref` entry. `SMProcess` uses the `StairRecipeDefaults` model and provides nodes for 45nm, 28nm, 14nm, 7nm, 5nm, 2nm, and 1nm. Each node currently carries the same five-layer default recipe from the Stair Cut table; the first node supplies the initial Stair Cut table values. The Stair Cut card's collapsed **Receipes** subcard selects a technology node and edits its recipe through `StepRecipe.tsx`. Recipe row count comes from the selected node or imported recipe; the separate **Loops** control repeats each enabled step's planned passes. Exposure progress keeps each row's JSON index even when earlier recipe rows are disabled. Depths are in µm and removal rates are in µm³/nC. Both the web backend and native Python loader resolve the relative file reference.

Default and Advanced share a panel with the pattern toolbar above **Tech node** and **Create profile**. In Advanced, the panel sits above **Saved Patterns**. The node selector edits the selected pattern. Stair Cut uses the selector in **Recipes**. The selected node, together with the Region and Equipment selected in SCAN, identifies the saved plot. The browser remembers both SCAN selections across reloads. Cards with the same three selections share that plot.

The **First replay frame (nm)** readout uses the node's estimate from `technicalNodeDefaults.ts` when no stored value is available. The standard nodes and the fallback for custom recipe nodes use 1.5 nm, the midpoint of the commonly reported 1–2 nm range for native or chemical surface SiO₂. Recorded depths take precedence for their frames, and saved plots retain their saved estimates. The database rounds profile measurements and replay depth inputs to two decimal places. Profile Data shows the stored values, and the precision migration updates existing saved profiles.

**Transition images.** A live transition capture is the rendered detector image inside the LiveView window for the same completed exposure pass, including its displayed contrast and highlighting. The separate raster used to measure gray changes is not substituted for that image. Captures record the detector bounds and the displayed window bounds; an unavailable or unpainted LiveView produces an error instead of a different image. A transition confirmed by a later sample retains the earlier transition pass's image. Replay and virtual-specimen measurements carry the exact PNG for their fixture frame and save transition captures without invented physical coordinates. Saving a plot also keeps the fixture bytes in the profile document. Older live captures have unverified provenance and require explicit selection.

**Layer Profile.** Select a transition to inspect its image. Zoom changes the display size while preserving the original image pixels. Save stores the zoom for that transition.

**Recess (%).** Open the saved image and select **?** beside **Enable** for a worked example. New settings start disabled. Reset clears Enable and restores 35%. Save stores the target, percentage and enabled state. Legacy manual counts are ignored. In simulation, the measured span extends to the next boundary or the last sample. The preview uses calibrated depths when available or the recorded pass span, with one pass per replay frame. A hardware preview requires live depths, a calibrated material and a single footprint. A dash indicates missing inputs.

**#Ex_Passes** includes the final shortened scan. The current and spot spacing stay fixed. The last dwell is quantized to whole ADC conversions. Dose estimates only the additional milling dose in nC/µm². Effective recess is the resulting dose fraction, not a measured physical depth. The hardware controller remains locked. Ordinary hardware milling does not stop at the selected boundary. See [production restrictions](layer-endpoint-controller.md).

Admins and Auditors manage saved plots in **Configuration → Admin → Profile data**. The grid shows each plot's Region, Equipment, Tech Node, sample count, and last update. Add or edit by selecting equipment, entering its Tech Node, and importing or pasting a profile JSON document. Equipment determines the Region. The document contains `samples` and may include controller or replay depth settings. Copy an existing profile document from the editor when you need a template. Delete removes the profile for that exact Region, Equipment, and Tech Node after confirmation.

The Layer transition list reads **Oxide**, **DummyM**, **Metal** and **Via** from the LayerType table after migrations 023 and 025. Frame 1 starts as Metal by default. Three consecutive metal-like measurements confirm Metal from the first of the three. If a profile has no confirmed structural metal evidence, confirmed gray boundaries provide a fallback: a positive signal step selects Metal and a negative step selects Oxide. Repeated confirmed steps that select the current type do not create extra runs. **Via** (Vertical Interconnect Access) is the level of conductive plugs and dielectric joining two adjacent metal planes; it connects the upper metal (M n) to the next metal below (M n-1). A Via label shows where a via level probably lies and does not prove that the plugs connect: verify it with `upper`, `lower` and `connected` in the integrity evidence. Measured non-metal samples between two detected metal planes are the dielectric of the via level and are labeled Via, including any frame without a measurement inside that gap. The initial frame is not used as a measured Via boundary. A stripe-only onset without confirmed brightness does not relabel samples before it. A metal-like signal that is not yet confirmed is provisionally **DummyM**, because dummy fill is metal and keeps metal-like contrast. A dark sample is never DummyM. Each confirmed run shares one metal number, beginning at Start Metal. For the 11-frame Oxide-start parser regression, frames 1–4 are Oxide, 5–6 are Metal (M8), 7–8 are Via and 9–11 are Metal (M7). Frames 7–8 have a median gray level of 49 against 63–80 for frames 9–11 and no bright-line structure, so they are dielectric rather than fill. Missing measurements do not count. A measured loss of contrast resets matching to Oxide. This review uses existing captures and does not schedule milling passes. These labels are estimates. A continuous signal alone cannot establish the physical boundary between dummy and functional metal, or between a via level and a thick dielectric.

Source and After share a selection. Choose **Closest match** to clear an override. Saved Oxid and silicon entries display as Oxide. Saved metal symbols such as Al, Au, Cu and Pt display as Metal. Saving writes the normalized choices.

**How the parse result is decided.** All measurements use the fixed capture window of each frame, and decisions rest on relative evidence rather than absolute gray, which varies with beam current and detector gain.

| Decision | Criterion |
| --- | --- |
| Metal-like frame | Bright-to-dark ratio (90th ÷ 10th percentile) at or above the weakest metal `brightness` in `Materials` (1.47 if none), relief of at least 12 gray levels, and 10–90% of pixels above the floor–peak midpoint |
| Stripe evidence | Repeated ridges or valleys of at least 3 gray levels (relief at least 8) on the same X or Y axis in two adjacent frames. A frame with stripe evidence is metal-like even below the ratio threshold |
| Onset | First metal-like frame after a measured non-metal frame, or a sustained change of stripe axis (two non-overlapping pairs). Starts a new plane number, counting down from Max Metal |
| Confirmed Metal | Three consecutive metal-like measurements, labeled from the first, or a stripe pair at the first measurement or at an onset directly after a measured frame |
| Initial frame | Starts as Metal; confirmed gray-step direction is used only when no structural metal is confirmed |
| Oxide | A measured non-metal frame, unless it belongs to a Via gap |
| Via | Measured non-metal frames between two metal planes, including unmeasured frames inside that gap |
| DummyM | Only an unconfirmed metal-like signal. Never a dark frame |
| Boundary | Gray change against the reference strip of at least 3× its noise (jump) or 2× (persistent step) that holds for the two frames after it, or appears in two adjacent regions of the 4×2 grid |
| Material name | Metal-like frame: nearest metal by brightness ratio, as a hint. Otherwise a `grayValueRange` within 10 gray levels, or no match |
| Integrity | PASS, FAIL or UNKNOWN only from supplied evidence |

The Z-score plot displays frame-to-frame changes and does not set any label. Manual labels override every automatic one.

**Interconnect integrity.** Pause acquisition and check Max Metal. Start defaults to Auto: with no confirmed structural metal, the earliest confirmed gray transition determines the layer after its boundary and the opposite layer is inferred before it. If no transition is confirmed, Auto starts at Metal. Selecting Metal or Oxide manually overrides the inferred frame-1 layer. Check the automatic Via between detected planes against the image or layout and correct it manually where needed. Each separate Metal run counts down one plane. A confirmed orientation change can also start a new plane. DummyM is metal fill in the same plane as a metal layer. It is not a layer between two planes, so a DummyM run directly between two Metal runs with no Via is a vertical Metal → DummyM → Metal stack and the check FAILs unless the entry supplies a verified numeric `plane` equal to the suggested parent (`derived` alone is not enough). The suggested parent is the next metal before another Via. Neither a suggested parent nor consecutive numbering proves connectivity.

Use **Interconnect integrity → Load Calibration** to review a saved record from the active Admin database. Select a corner for the current technology node and check the update time. Loading replaces the editor contents and recalculates the checks. Verify the sample numbers and measurements against this profile before using **Confirm** to save edits. Cancel keeps the current editor contents.

Open **Interconnect integrity → Insert JSON template**. The review covers the full active profile, including samples outside the visible window. Each key under `vias` or `dummy` is the first sample of a run, counting from 1. Finish labeling first. Changing the profile or labels can clear the input. Profile Save retains layer choices only. Admin and Auditor accounts can use **Confirm** to save calibration separately by node and process corner. Confirm prompts before replacing a record. Open **Configuration → Admin → TechNodeCalibration** to inspect, edit or delete records. Null values represent missing measurements. Saving does not certify the result or apply evidence to another profile.

- Confirm the selected `node` and enter the process `corner`. Enter limits from the applicable PDK in `pdk_bindings` and independent results in `measured`. Use one set only where the same limits apply across the reviewed stack.
- For a via from M8 to M7 enter `{"upper":8,"lower":7,"connected":true}` only if connectivity was verified. A missing Via between planes leaves the check UNKNOWN. For dummy fill supply its verified numeric `plane` or set `derived` to true for fill derived from the suggested parent. Fill directly between two Metal runs needs the verified `plane`.
- Under `keepout_overlap`, report true for any intersection with the named region, false for verified clearance, and null if untested. Check analog, RF, inductor, ESD and seal ring separately.
- Pitch must match exactly. Report the smallest measured width and space in nm. Confirm the mask phase count (default 1) and set `mask_compatible` from the mask check. Enter density extrema as [minimum, maximum] fractions using the same window size in µm. Report the worst coupling ratio as a fraction.
- PASS applies only to the submitted results. FAIL takes precedence over UNKNOWN. Missing checks or different density windows leave the review UNKNOWN. The tool does not extract geometry, run a foundry rule deck, or control milling.

**Integrity evidence JSON.** *Insert JSON template* adds blank fields for the current stack: one `vias` entry per Via (keyed by its first sample number) and one `dummy` entry per DummyM. *Insert example* fills illustrative values, marked `EXAMPLE` in `corner`, so the format is visible. The example previews individual checks while the overall result remains UNKNOWN. Editing the template or example enables Confirm for valid JSON. Replace illustrative measurements with your own evidence. Confirm opens the save dialog with the current Admin database destination and the process corner from the JSON. Select TT, FF, SS, FS or SF from the Corner dropdown. The question mark explains the NMOS and PMOS behavior of each option. Existing custom corner names remain available on their records. If the active connection differs from the configured mode, the dialog shows both. Review the destination before selecting Save or Replace. For the 11 reference images (Via at sample 7 between M8 and M7, node 48nm) the example reads:

```json
{
  "node": "48nm",
  "corner": "EXAMPLE-replace-every-value",
  "vias": { "7": { "upper": 8, "lower": 7, "connected": true } },
  "dummy": {},
  "keepout_overlap": { "analog": false, "rf": false, "inductor": false, "esd": false, "seal_ring": false },
  "pdk_bindings": { "pitch_nm": 80, "min_width_nm": 40, "min_space_nm": 40, "mask_phases": 1,
    "density_window_um": 50, "density_bounds": [0.2, 0.8], "max_coupling_cap_ratio": 0.3 },
  "measured": { "pitch_nm": 80, "min_width_nm": 42, "min_space_nm": 41, "mask_phases": 1, "mask_compatible": true,
    "density_window_um": 50, "density_bounds": [0.3, 0.6], "max_coupling_cap_ratio": 0.2 }
}
```

`node` must equal the profile's technology node, and `corner` must be a non-empty string, or every other check stays UNKNOWN. Plane numbers are integers (8 for M8). `keepout_overlap` is `true` when the structure overlaps that keepout region. `measured.pitch_nm` must equal the PDK pitch, width and spacing must be at least the PDK limit, `measured.density_bounds` must lie inside the PDK bounds over the same `density_window_um`, and `measured.max_coupling_cap_ratio` must not exceed the limit. A malformed JSON text is flagged under the box and every check stays UNKNOWN or FAIL until it is fixed.

**Metal-like contrast.** Profile marks the first frame with metal-like contrast after a measured frame below the threshold. Metal lines cover only part of the capture window, so the window median (the Gray level trace) stays on the dielectric between them and cannot be compared with a metal's `grayValueRange`; on the `unitest/Profile` frames the median never enters a metal range during frames 9–11, while the bare surface in frame 1 (median 114) falls inside Al's range. Instead each frame records the 10th percentile (dark floor) and 90th percentile (bright lines) of the window in `structure` (`floor`, `peak`, `brightFraction`). A frame is metal-like when `peak / floor` reaches the weakest metal brightness in the Materials table (a material brighter than Si with a `grayValueRange`, 1.47 for Al, or 1.47 when the table lists none), the relief is at least 12 gray levels, and 10–90% of the window pixels sit in the bright half. The ratio reduces sensitivity to multiplicative gain changes. The first metal-like frame after frames without the contrast is the **Metal layer candidate**; a diamond and vertical guide mark the first exposure on the teal track. The track connects consecutive metal-like captures, and the chart labels the latest candidate in view. Its caption links to the highlighted entry in the Layer transition list. The transition table shows the source frame between the Before and After measurements. Source and After display the same layer choice. The Processing image message panel shows the candidate's bright-to-dark ratios and depth interval, even when no gray jump crossed the adaptive limit. The closest brightness match uses the Materials table's illustrative ratios as a hint. In replay frames 7–8, the capture window excludes enough of the bright rim for the measured ratio to stay below the threshold. Plots saved before this feature have no `structure` and show no metal notes. The decision is made per frame at display time, so changing the Materials table re-evaluates saved plots.

Workflows may omit `steps` or provide an empty list. `AreaRemoval` is parameterless but defines a Spot action: it uses the average gray level of the full source field as its target, spots ROI pixels above that level, and repeats until the target range is reached.

Workflow JSON keeps only the fields the web executor consumes: workflow and display captions, step actions, `mode`, and the Spot selection/threshold source. Action and step names are omitted. A Spot threshold uses exactly one of `thresholdMaterial`, `thresholdSource: "selectedMaterial"`, or `thresholdSource: "fullScaleAverage"`.

**Models.** `frontend/src/lib/processingPatterns.ts` has `MODEL_REGISTRY` (SolidBoxModel, OpenBoxModel, StairCutModel, CleaningLineModel, CircleModel, RingModel, LineModel, PolygonModel, FreeHandModel): ROI validation, area, containment, preview geometry. The processing slice (`store/processingSlice.ts`) holds one instance (parameters + ROI) per catalogue entry; the catalogue is fetched at app launch.

Open Box uses an inward border mask with the configured line width. Its spot count, estimated time, gray sampling, and backend lattice all exclude the center; Solid Box remains filled. Exposure progress is shown only while a pattern card is expanded.

Selection preflight caps the enabled run at 200,000,000 planned spots including passes. Enabling a pattern that would exceed the cap is blocked with a localized explanation, and Start checks again in case recipe edits changed the total.

**UI.** `ProcessingPatternsPanel` renders the non-collapsible *Patterns* card (icon strip). The shared Controls card sits directly below it, followed by `ProcessingPatternCards` with one card per pattern, collapsed by default. Picking an icon arms drawing and expands the matching pattern card; picking it again disarms and collapses it. Selecting a different card or icon moves the active tool and expanded card together. Drawing or editing a pattern ROI selects and expands its corresponding card. The shared progress rail appears inside the expanded card body and remains hidden while collapsed. `PatternOverlay` is mounted inside the ROI canvas through `ROIEditor`'s `renderCanvasOverlay`: rect = drag; circle = drag centre to radius and release (open outline); ring = drag centre to outer circle, then click for the inner circle (same centre), Esc / right-click cancels; line = drag endpoints and release (adjustable width); polygon = four clicks; free hand = press-drag-release.

**New pattern:** add a model to `MODEL_REGISTRY` and an entry to the JSON; the card form is generated from `parameters`.


## Processing acquisition and source image

Processing shares the Scan controller and Transform settings. At the bottom,
Transform starts collapsed; Controls opens on Processing entry. Controls shares Pattern Path, Resolution, Dwell, Region, Equipment and Zoom with
the Scan tab, including the same validation and enabled/disabled behavior.
Controls offers Scan (one acquisition), Stop, and Run (continuous Default
acquisition, or one finite selected pixel workflow). Entering Processing and
clicking the image do not start acquisition. Start actions use the same
permission, vacuum readiness and validation guards as the Scan tab.
The stream stays mounted while switching between Scan and Processing.
Selecting a pixel workflow switches Processing to vector acquisition while idle.
Dose and Passes remain pattern metadata; the pilot uses the configured vector
dwell and one pass for each workflow step.

When `streamData.json` has **IsProduction exactly false**, the backend reads
`GlasgowDataIO/Json/processingPatterns.json` → `Header.LoadImage`. Paths can be
absolute or relative to that JSON file. Set `PROCESSING_PATTERNS_CONFIG` to override
the catalogue file.
An empty path uses the existing simulation source. Production does not read or
load either image setting. A bad configured image shows a localized error and
blocks automatic acquisition until corrected or an image is selected manually.
The browser can request only the configured image, not an arbitrary server path.


## Processing Split

The Processing image header shares Scan's Split and Lock controls and pane layout
rules. Split captures the displayed canvas layers and pattern SVG into a frozen
PNG beside the same live drawing canvas. Acquisition is not stopped and the
live editor is not remounted. Completed acquisitions can advance the layout to
four panes using the shared placement helper. Archived panes can be selected and
cleared. Unlock returns to one live pane; Split restores the saved layout.
Processing keeps its pane state while visiting other tabs and does not change
Scan's raster/vector pane layouts. Snapshot export includes the current display
orientation and pattern geometry.


## Pattern-driven acquisition

Processing derives its acquisition ROI list from the drawn pattern instances,
in catalogue order. ROI Scan starts enabled and can be switched off for a
full-field scan at the current Zoom. The switch remains editable during Run.
Processing uses its own derived plan and does not replace the Scan tab's
configured ROIs. With ROI Scan enabled, at least one valid enabled pattern
is required to start acquisition.

The existing live geometry/restart path applies edits, region-count changes and
Zoom to these windows. Rectangles use their drawn bounds; circles, rings and freehand
patterns use clipped bounding rectangles because the acquisition API supports
rectangular windows. Pattern shapes are preserved; this is image acquisition,
not a shape-specific milling executor in Default. Selected pilot workflows use the shape mask for vector blanking. Parallel uses the same switch, default,
interleaving and sequential fallback as Scan, and is available with two or more
valid pattern regions.

The bottom-right scale uses the same calibration, unit conversion and Zoom label
as Scan. Its line width is fixed as Zoom changes, and it stays upright outside
the transformed image layer. Processing Split snapshots also include this scale.

The Processing scan-path preview clips its sweep and marker to the current drawn shapes, including ring holes and freehand boundaries. Editing or clearing shapes refreshes the mask immediately. This is a display mask: acquisition still uses the rectangular windows described above, so the clipped preview alone is not evidence of beam blanking outside a pattern. The selected pixel workflows independently apply the shape mask to actual vector points.


## Pilot pixel workflows

The API now returns validated `Workflows` and `Materials` alongside `Patterns`.
Completing a valid ROI drawing automatically turns that pattern's Enable switch on.
Draft previews and cancelled drawings do not enable it.
Each non-Stair Cut pattern card has a Material dropdown backed by the configured Materials catalogue. Stair Cut keeps its per-step material selectors. Each pattern card has a Workflow dropdown (initially Default) and a switch.
Switching off retains the selected workflow and executes Default instead.
Default is an ordinary acquisition with no workflow or global gray filter.

`EvenLinelCut` freezes one source image and runs two finite Vector Spot steps
using the ROI gray-level range filter (Spot mode: a pixel is spotted when its
gray level lies inside the range, ends included). The dark step spots
`[spectrum min, AvgGray]`; the bright step spots `[AvgGray, spectrum max]`.
`AvgGray` is the rounded average measured over the sampled ROI; the spectrum
min/max are the lowest and highest gray levels of the frozen source image.
Both intervals include the `AvgGray` level, so pixels exactly at that level are
spotted by both steps. Both steps target the same frozen `AvgGray`. In simulation,
dark pixels brighten and bright pixels darken by at most two levels per pass,
clamping exactly at `AvgGray`; pixels already at that level stay unchanged.
Pixels outside the pattern remain unchanged. Production uses adaptive gray
feedback from the live ADC.
Spot dwell is at least two clock cycles, matching the ROI Spot action in
commit `15f6a0a9`. The display preserves the dark result when the bright step starts.

`MaterialLinelCut` spots bright pixels against the selected material's brightness
ratio. Each non-Stair Cut pattern card has a Material selector populated from the JSON
`Materials` list; Stair Cut keeps its per-step Material controls. For non-Stair Cut
patterns, Material is consumed by the image-guided `MaterialLinelCut` workflow only.
It does not affect `expose-lattice`; Stair Cut's calibrated per-step removal rate
(`Sr`), rather than its Material label, affects lattice dose and pass calculation. A Target gray
level row appears below the selectors for this workflow and displays
`AvgGray × selected material brightness`. This calculated target is also used as
the workflow threshold. The Patterns canvas hover tooltip also looks up the hovered
pixel against each material's configured `grayValueRange` and lists all inclusive
matches as uncalibrated hints. Outside those ranges the tooltip reports no match.
Beam current, detector gain and black level affect the reading. Compare absolute
values only under the same conditions as a measured calibration.

Profile uses the Z-score of gray changes to flag boundaries. Layer labels use
contrast, stripe structure and the sequence of frames. The table expresses
brightness relative to silicon, while the measured ratio divides the 90th
percentile by the local 10th percentile (with a floor of 1). That local
background can be dielectric. Gain can cancel in the ratio, but an additive
offset changes it and the minimum relief still uses absolute gray units.
Treat a suggested metal as a candidate. SiO2 has no measured range and its
brightness of 1.0 is a placeholder. Keep raw frames for comparison.

`AreaRemoval` uses the rounded average of every pixel in the full source field
as its target. It uses the ROI gray filter in Spot mode over `[target + 1, 255]`
and repeats passes using the ROI target-gray two-level convergence cadence.
Production runs use adaptive gray feedback from the live ADC; simulation runs
advance their bitmap toward the same target.

For a selected cut workflow, Scan and Run execute one finite sequential plan,
including when Parallel is selected. The plan uses Vector Spot point blanking
in hardware and simulation, preserving scan path and dwell. Each step blanks
pixels outside its selected gray class and outside the drawn ROI shape,
including ring holes. The average is measured over sampled shape pixels from
one frozen complete acquired image, or the loaded bitmap if no complete frame
exists. In simulation a loaded bitmap takes precedence, and the same sampled ROI
crop is uploaded as the ADC source for every step. The request ROI matches the
actual sample extent in DAC coordinates; each point carries UI metadata mapping
its feedback to the exact source-image pixel. Blanked points preserve their
original pixels, including ring holes. The Processing scan-path overlay follows
the actual custom point list and stream cursor during a workflow. Both Even steps use that same source and threshold. Workflow pixel
coordinates follow the FOV/calibration transform; workflow masks use the drawn
ROI without the acquisition Zoom crop. The executor rejects missing source data,
unknown materials, and ROIs exceeding 250,000 vector points. It does not convert
Dose to dwell or repeat Passes; those remain pattern metadata.

Each pattern card shows its own Workflow timeline directly below its workflow
dropdown and switch. Steps run left to right, connected by arrows; narrow cards
scroll horizontally. Outgoing arrows are gray while idle, red while scanning,
and lawn green after completion. The final arrow leads to a blue end circle,
which fills when all steps complete. Each step and the workflow summary show elapsed time, updated
while running and frozen on completion, Stop, or error. Timing starts when the
step is dispatched to the scan stream and includes connection/transfer time.
It follows actual stream completion for that pattern, with current,
completed, stopped, and error states plus sample progress. Stop cancels the
remaining sequence. Cut steps run through the existing persisted scan queue.
The deployment environment explicitly points `PROCESSING_PATTERNS_CONFIG` at
the packaged catalogue; the distribution builder already requires this file.


The Processing image includes Scan's message-panel styling below the viewer.
It reports the live phase, chunks, bytes, display resolution, sample or pixel
progress, path, ROI bounds, and pixel size. Custom workflows use their actual
point count; parallel scans list each displayed ROI. Stream errors appear there
even when the control card is collapsed.


Processing's ROI Scan switch remains editable during Run. Turning it off
restarts acquisition over the full field at the current Zoom; turning it on
returns to the enabled pattern ROIs and their configured workflows. The
existing stream handover stops the old request before starting the new mode.
Parallel defaults to OFF, including when a second ROI is drawn; enable it
explicitly to interleave regions rather than scan them sequentially.


The Processing scan-path overlay follows the active acquisition display bounds.
When ROI Scan is off, its sweep and marker span the full field even while ring
and freehand patterns remain visible. Shape clipping, including ring holes,
applies only when acquisition has an ROI; sequential scans show the current
ROI and parallel scans show their active region list.


## Manual reference and new tools

Line and Polygon follow PN 21021-B p. 2-60: drag-and-release for Line, four successive vertex clicks for Polygon. Esc/right-click cancels drafts. A Line is stored as a finite-width four-corner polygon to share the acquisition bounds and workflow masks; `lineWidth` changes its geometry, not only its appearance. Polygon rejects zero-area and crossing-edge drawings. Both have icons and cards in the shared catalogue; native model and drawing support is kept compatible.

See [patterning-audit.md](patterning-audit.md) for the comparison with the supplied manual, remaining outline/stair/cleaning execution gaps, and the distinction between rectangular Default acquisition and selected shape-masked Spot workflows.


See [processing-pattern-parameters.md](processing-pattern-parameters.md) for catalogue-defined dimensions, Z/Dwell/Overlap inputs, runtime Time/X/Y labels, and their validation and execution scope.


While editing, the expanded pattern card moves to the first position below the Patterns toolbar. Collapsing it restores catalogue order; expanding or drawing another pattern promotes that card. Card state stays keyed by pattern, and acquisition/execution still uses catalogue order. During execution the presentation uses catalogue order.


Polygon is excluded from the shipped pattern stock (`skip: true` in its catalogue node), so neither the web nor native app displays its icon or card. Free hand remains available. Polygon geometry support is retained for shared geometry handling and explicitly configured catalogues.


The PROCESS / PATTERNS header includes **?** help with the imported Lens 1 Prelens data table and a spot-size lookup. See [lens-reference.md](lens-reference.md) for provenance, calculation helpers, service endpoints, interpolation rules, and the additional calibration needed for milling depth.


### Exposure target

For ordinary patterns Dose (nC/µm²) is the exposure target. Estimated target depth is Dose × calibrated material Sr; the readout is unavailable without Sr and is not a measurement. Actual delivered dose can exceed the target because passes round up, and Loops repeat the planned exposure. Stair Cut continues to use per-step depth and Sr.

Passes are the target dose divided by the dose per lattice pass, rounded up to a whole pass. Dose per pass uses beam current, the fitted lattice cell area and per-spot dwell rounded up to the hardware's 0.125 µs increment. Increasing dwell increases dose per pass and can reduce passes; it does not independently reduce the charge required for a fixed target. Material Sr does not change target charge. Verify calibrated Sr, beam current, timing and delivered depth on the instrument.

### Creating an unknown-stack profile

The Advanced Custom Patterns header has a Create profile switch. It is off by default and locked during a run. When on, a selected milling pattern, including Stair Cut, captures a baseline and a frame every configured number of completed passes, plus the final completed pass. Normal milling does not acquire profile frames. The interval changes the observation cadence, not the exposure dwell, target dose or pass count; a larger interval can miss a transition. Drift-registration captures are separate. In simulation, with Enable profile test and Create profile on, Start in Advanced Milling replays the selected Profile pattern’s test frames. With Create profile off and a loaded Target gray boundary, a simulated pattern exposure finishes after the displayed target pass plus #Ex_Passes when enabled. Start uses the current values, including unsaved changes. For saved PNGs, simulation counts one pass per frame. Selecting pass 4 with the next boundary at pass 6 and 35% recess gives one extra pass. The run finishes after pass 5. The panel shows the planned stop and confirms when the run reaches it. Repeats and sequenced pattern steps share this cumulative pass limit. A positive recess requires one footprint and enough passes to complete the extra scans. Without a selected boundary the normal plan applies.

#### Adaptive gray filter

In simulation only, select PATTERNS / Profile and turn on **Create profile**. Red (#990033) marks LiveView bins visited during this pass, including while scoring is off. Saved detector images exclude the overlay. PNG replay has no beam telemetry and shows the simulated mask over the fixture.

**Train gray filter** enables the adaptive filter and pauses on each selective pass and the first open pass after clearing. Enter an integer from 0 to 5 and choose **Save score & continue**. Uncheck training to continue without scoring. The spinner turns lawn green at a run mean of 4.9. Use **↓ JSON** to export the scores before another run clears them. Ratings are evaluation data for offline calibration and never change the active thresholds.

**Adaptive gray filter** can also run without scoring. It temporarily sets the capture interval to one pass. The map shows the selection at profile raster resolution, with teal for milling and amber for protection. Percentages describe the sampled footprint. The dashed line marks the cutoff on the 0–255 histogram. The chart records the action applied to the pass. The display can retain older values at protected spots.

* The independent profile raster supplies the spatial mask. LiveView contributes completed raw pixel means only where the latest pass has fresh, unblanked readings. Zoom, sharpening, highlighting, manual contrast, retained pixels and blanked ADC readings do not affect the decision.
* For early bright islands, start with the larger of the 10th-percentile floor plus 12 and that floor times the parser's minimum metal ratio. Estimate background μ and σ below the candidate cutoff. If at least 16 fresh LiveView bins are available and their mean is within 12 gray levels of the floor, raise the cutoff to at least μ + 3σ. Otherwise use the raster alone. These are starting heuristics, not calibrated probabilities.
* On resolved contrast or paired stripes, use the floor–peak midpoint and allow noise to raise it no farther than three quarters of the relief. **Skip** protects pixels from the cutoff through 255. Parser confirmation, two consecutive reductions in bright area, a mean fall of at least 12 levels with metal remaining, or a fully bright mask switches to **Sputt**. This exposes only the remaining bright pixels. Hold the split during clearing. Once no pixel qualifies, unfiltered milling resumes within the planned pass budget.
* The service maps each spot to the nearest capture sample before applying the new drift offset. It preserves clipping, dwell, order and feedback count. Registration and imaging scans still expose the sample. Missing captures, failed measurements and an unsupported service prevent the next exposure. PNG replay computes a preview only and the virtual endpoint is incompatible with this mode.
* Filtered samples carry their action and cutoff in the profile document. Uniform cumulative dose and depth are unavailable. A saved filtered target cannot control unfiltered hardware milling. Verify detector polarity, noise, capture resolution, registration and removal on representative test material before relying on this feature. Gray contrast alone cannot establish flatness.

An unfiltered live profile reports nominal cumulative dose for one repeatedly exposed footprint. It does not assign a material removal rate or a technology-node depth to an unknown stack; an absent or multi-footprint dose is not inferred. The dose excludes imaging and unmeasured current variations. Profile transition markers and saved Cut/Link choices are observations, not an automatic milling endpoint. Confirm depth independently before using a material calibration. Changing imaging settings, beam current, beam energy or scan strategy can invalidate comparisons.

Thermo Fisher describes alternating milling and imaging for serial sectioning (https://documents.thermofisher.com/TFS-Assets/MSD/Application-Notes/helios-hydra-pfib-3d-reconstructions-en.pdf) and material/geometry-dependent cut quality (https://assets.thermofisher.com/TFS-Assets/MSD/Application-Notes/helios-hydra-appnote-AN0106.pdf). A material-interface study shows ion-induced secondary-electron contrast can support endpoint analysis but depends on surface properties (https://www.sciencedirect.com/science/article/abs/pii/S0304399117303364). These references do not supply a universal removal depth per technology node or validate this implementation on the instrument.
