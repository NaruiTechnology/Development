# Layer endpoint controller draft

The Profile card can save a controller draft with its saved gray profile. The draft identifies a transition sample and stores a dose tolerance, optional hard dose guard, and number of passes after confirmation. Select a gray boundary, edit the settings, and choose **Save controller**. **Play saved profile** runs the decision logic offline; it does not run an exposure. Replay profiles without dose use sample positions as simulated dose and remain preview-only. An unresolved Link action on the target cannot be saved as an automated target.

The draft is stored in the existing profile JSON document. Existing profiles without a controller remain readable. The profile history database currently permits only one mutable record per equipment, region and technology node: controller drafts are not immutable revisions and this scope is not a geometry compatibility check. A current saved profile can be overwritten by another pattern in the same scope. Pattern identity alone does not qualify a hardware reference.

## Production status

The saved profile is a preview reference. It cannot arm a physical exposure. With Create profile off, hardware Start blocks an enabled recess request. The ordinary hardware recipe has no automatic profile stop. Simulation uses the recorded boundary and shortens only the final scan. Never use a simulated stop as evidence of physical beam blanking.

The backend qualified-run entry defaults to disabled with `IONBEAM_PRODUCTION_RECESS=0`. Changing that value alone cannot enable physical operation. No equipment adapter or hardware route is registered. The Glasgow connection has no qualified source of verified blank state, live target identity or measured delivered dose. No production qualification has been performed.

The backend recalculates the dose from the leased equipment calibration, actual cell area, current and conversion period. It requires positive layer thickness, a removal rate, a reference revision and controller revision. The adapter must validate the immutable reference, target, operator approval, material, equipment, geometry and registration under an exclusive lease. An unconfirmed or mismatched target never starts recess. Baseline and capture doses count against the hard limit. The coordinator reserves the full worst-case extra dose and pass count before starting additional scans. Incomplete delivery faults the run. Hardware interlocks and independent fail-safe blanking remain equipment responsibilities.

The qualified-run wrapper writes one exclusive JSONL journal per run ID under its configured private directory. It syncs the plan, calculated settings, baseline, decisions, pending and completed recess passes, measured doses and terminal status. A pending pass without completion or missing terminal entry requires reconciliation with the instrument. Never automatically resume after interruption. The journal is separate from the mutable profile history. No database migration is required.

Before connecting a physical route, qualify endpoint detection and registration on live references, validate the interlock and abort path under communication loss, independently verify timing and delivered charge, test interrupted runs and audit failures, and perform controlled specimen acceptance with explicit operator authorization.

## Blanking and acknowledgement trace

The existing blanking implementation runs through these source files under Development.

1. `glasgow_service/glasgow_service/service.py` builds a VectorScanCommand with sender completion required for lattice scans. The command observer records selector events.
2. `GlasgowDataIO/IobeamControl/macros/vector.py` sends Blank(on) before external control. Inline blank requests follow the pixel stream. A lattice scan ends with an explicit blank command.
3. `GlasgowDataIO/IobeamControl/applet/commandExecutor.py` applies inline and asynchronous blank requests at the DAC clock. `applet/iobeamDataSubtarget.py` combines that command with switching, release and stall logic before driving the beam pins.
4. `GlasgowDataIO/IobeamControl/transfer/abc.py` requests blanking and relinquishes external control, then waits for the matching synchronization cookie. The service exposes the last selector event via `/status`. Its scope is the service, so it cannot identify a particular exposure on its own.
5. Recess help displays the configured release and watchdog settings and the most recent selector event separately from measurement capabilities. The configured defaults in this checkout are blank on release and a 100 ms stall timeout. The UI displays reported configuration, not a measurement of pin or beam state.

A qualified adapter must correlate each observation and exposure with its own run ID, operation, pass and release acknowledgement. The measured dose must be independent of the commanded dwell and within the relative tolerance specified in the calibration. Failure stops progression and requires reconciliation. The last selector event alone cannot be used as a delivery receipt. See also `glasgow_service/docs/blank-failsafe.md`.

When a simulation profile stop is active the browser checks live defaults for the simulation-only guard and marks every associated raster and vector request. Glasgow rejects a marked request if its own routing would reach hardware. Deploy the matching service before using the updated web client. Older services cannot enforce this request flag.
