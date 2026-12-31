# Glasgow Device Service

A long-lived HTTP/WebSocket interface that keeps one Glasgow device connected
for the lifetime of the process, with Swagger/OpenAPI docs, CSV export,
and chunk-level validation equivalent to the stand-alone pytest wet-run
tests — all integrated with your existing `GlasgowDataIO.IobeamControl`
and `AutomationPy` packages.

## Layout

```
glasgow_service/
├── README.md
├── pyproject.toml
├── requirements.txt
├── glasgow_service/
│   ├── __init__.py
│   ├── models.py     Pydantic schemas (requests + ScanResult + validation)
│   ├── service.py    DeviceService — owns the Glasgow; streaming + blocking APIs
│   ├── auth.py       Bearer-token dependency (opt-in via GLASGOW_TOKEN)
│   └── api.py        FastAPI app
├── tests/
│   └── test_wet_run.py   Pytest replacement for test_scan_wet_run (raster + vector)
├── examples/
│   ├── raster_custom.py  REST client for raster scans, with sweep mode
│   ├── vector_custom.py  REST client for vector scans
│   └── ws_client.py      WebSocket streaming client
└── deploy/
    └── glasgow-svc.service   systemd unit
```

## What the wet-run integration does

`DeviceService` exposes two blocking methods that replicate the behavior of
your `test_scan_wet_run` methods exactly, only as library calls rather than
standalone tests:

- `run_raster(req: RasterRequest) -> ScanResult`
- `run_vector(req: VectorRequest) -> ScanResult`

Each of these:

1. Runs the scan to completion against the live Glasgow.
2. Times the USB transfer (`send_time_s`), and for vector with
   `pre_process=True` also times `_pre_process_chunks` (`process_time_s`).
3. If `save_csv=true`: writes the same CSV your old test wrote (raster →
   `raster_RxR.csv`, one row per raster line; vector →
   `vector_latencyN.csv`, one row per received chunk).
4. If `do_validate=true`: runs the same chunk-count / chunk-size /
   padding-leak checks the old `assertEqual`/`assertNotEqual` blocks ran,
   and returns the results as a structured `ScanValidation` report (not
   exceptions).

The same logic powers the REST endpoints (`/scan/raster/run`,
`/scan/vector/run`) and the pytest suite (`tests/test_wet_run.py`), so
there's one authoritative implementation.

## Install

```bash
pip install -r requirements.txt
# or (pip-installable):
pip install -e .
```

Your existing `GlasgowDataIO` and `AutomationPy` packages must be importable
in the same environment.

### SMH voltage qualification

Before opening Glasgow for external takeover with physical I/O, the scan service checks the profile's inclusive `smhDeflection.generatorDacRanges` and measured `smhDeflection.voltageEnvelope`. The same check runs when the FPGA applet builds. Missing or out-of-envelope calibration now logs a warning and allows scan and milling operations to proceed; the warning is returned in service status and displayed in the web UI. Valid DAC code ranges still clamp FPGA output. Without valid ranges, the FPGA has no calibration-derived DAC clamp. This check also applies to FPGA simulation profiles with physical pin mappings. See the [SMH commissioning instructions](../GlasgowDataIO/Hardware/SMHDeflection/README.md#generator-voltage-and-electrode-headroom) for the measurement and configuration fields.

## Run the service

```bash
export GLASGOW_CONFIG=/home/vboxuser/Project/IobeamTech/Development/GlasgowDataIO/Json/streamData.json
# Optional: turn on auth
# export GLASGOW_TOKEN=$(openssl rand -hex 32)

uvicorn glasgow_service.api:app --host 127.0.0.1 --port 8765
```

### Daily local admin database refresh

When the Glasgow service is running, a dedicated background thread invokes
`Development/Scripts/sync-iobeam-admin-database.py` once per day at 02:00 local
time. The script calls the same backend database restore routine as the
Configuration → Admin → Sync button. Set `IOBEAM_ADMIN_DB_SYNC_HOUR` to an
integer from 0 to 23 to change the run hour. A failed run is logged and retried
the following day; it does not stop or block the Glasgow service. The latest
successful full restore time is shown beside the database connection selector.

## Run the pytest wet-run suite

The new tests do **not** need the server running — they instantiate
`DeviceService` directly:

```bash
export GLASGOW_CONFIG=...      # same path as above
pytest tests/test_wet_run.py -s
```

To override specific request fields without editing the test, modify the
`REQUEST_OVERRIDES` dict at the top of each test class. All unspecified
fields fall back to the values in your `streamData.json`.

## Swagger / OpenAPI

Once the server is up:

| URL                                     | What                        |
| --------------------------------------- | --------------------------- |
| http://127.0.0.1:8765/docs              | Swagger UI (Try it out)     |
| http://127.0.0.1:8765/redoc             | ReDoc                       |
| http://127.0.0.1:8765/openapi.json      | Raw OpenAPI 3 schema        |

The `ScanResult` response model is fully documented, so Swagger shows the
validation-report shape, CSV path field, timing fields, etc., with
realistic examples for both scan kinds.

## Endpoints

| Method | Path                      | Returns         | Notes                               |
| ------ | ------------------------- | --------------- | ----------------------------------- |
| GET    | `/status`                 | `ServiceStatus` | Device state, scan counter.         |
| GET    | `/defaults`               | dict            | `rasterScan`/`vectorScan` from JSON.|
| POST   | `/scan/raster/run`        | `ScanResult`    | Wet run + optional CSV + validation.|
| POST   | `/scan/vector/run`        | `ScanResult`    | Wet run + optional CSV + validation.|
| WS     | `/scan/raster/stream`     | binary frames   | Live chunks; ignores save_csv.      |
| WS     | `/scan/vector/stream`     | binary frames   | Live chunks; ignores save_csv.      |
| POST   | `/admin/reconnect`        | `ServiceStatus` | Drop + reopen USB.                  |

## Quick smoke test

```bash
# Run a raster wet scan with CSV + validation; parse the result
curl -s -X POST http://127.0.0.1:8765/scan/raster/run \
     -H 'content-type: application/json' \
     -d '{"resolution":512,"dwell":2,"latency_bytes":16384,
          "save_csv":true,"do_validate":true}' | jq

# Vector wet scan with pre-processing timing
curl -s -X POST http://127.0.0.1:8765/scan/vector/run \
     -H 'content-type: application/json' \
     -d '{"pattern":"default","latency_bytes":8196,
          "pre_process":true,"save_csv":true,"do_validate":true}' | jq
```

Both return a `ScanResult` whose `validation.passed` field is `true` on
green, plus per-check breakdown when anything fails.

## Concurrency

One scan at a time. Concurrent REST or WebSocket requests return **HTTP
409** (or an `{"event":"error","code":"busy"}` WebSocket frame).


#-------launch.json for lauanching server debug --------------------

  "version": "0.2.0",
  "configurations": [
    {
      "name": "uvicorn: glasgow_service",
      "type": "debugpy",
      "request": "launch",
      "module": "uvicorn",
      "args": [
        "glasgow_service.api:app",
        "--host", "127.0.0.1",
        "--port", "8765"
      ],
      "env": {
        "GLASGOW_TOKEN": "replace-with-a-secret-from-openssl-rand-hex-32",
        "GLASGOW_CONFIG": "/path/to/Development/GlasgowDataIO/Json/streamData.json",
        "PYTHONPATH": "${workspaceFolder}:${workspaceFolder}/Development:${env:PYTHONPATH}"
      },
      "justMyCode": false,
      "console": "integratedTerminal"
    }
  ]
}
#------------------------------------------
### Active/standby executor

The optional `vacuum_executor_app` is an always-running active/standby process,
not a scheduler. Run it with `python -m glasgow_service.vacuum_executor_app`.
Production deployment assets are in `deploy/vacuum-executor.service` and
`examples/vacuum-executor.env.example`; use at least three Redis Sentinel
endpoints. Configure the separate Raspberry Pi service with
`examples/sbc-vacuum.env.example` and enable `SBC_REQUIRE_FENCING` there.

For a single-VM software smoke test, run `bash deploy/setup-redis-sentinel.sh`.
It installs Redis and one local Sentinel (quorum 1); this is not a production
failover configuration. Production needs replicated Redis plus three or more
Sentinel processes on independent nodes.

### Start the complete local stack

The repository-relative admin script installs location-aware systemd units and
controls the system Glasgow/executor services together with the current user's
SBC vacuum, Node backend, and Vite frontend services:

```bash
cd /path/to/Operations
./Scripts/manage-local-system.sh restart
./Scripts/manage-local-system.sh status
./Scripts/manage-local-system.sh logs
```

Run it from the normal desktop/service account; it invokes `sudo` only for the
system unit installation and system services. The first install creates local
executor defaults in `/etc/vacuum-executor.env` without overwriting an existing
file. A local executor still requires Redis Sentinel; initialize the single-VM
development instance with `deploy/setup-redis-sentinel.sh` before starting it.
After `start` or `restart`, open `http://127.0.0.1:5173`; do not run a second
`npm run dev`, because the backend and frontend are already supervised.

## Live gray-rule updates

A continuous vector stream accepts an `update_geometry` control frame with
`geometry: {"gray_rule": {"target_gray_level": 50, "gray_level_range": [0, 50],
"gray_level_skipped": false}}`. All three rule fields are required; use nulls to
clear them. The existing `geometry_updated` / `geometry_update_error` replies
acknowledge the update ID. Bitmap simulation applies the validated rule between
passes without replacing the active command or closing the socket. Full-field
background regions and existing pixel intensities are preserved. Hardware modes
that cannot change feedback in-band reject the update while keeping the scan
running; adaptive hardware passes receive new rules at their natural boundary.

Target-gray bitmap simulation uses the same two-gray-level, 60 Hz fade cadence
as the single-scan preview. ROI samples approach the target while a live pass
is being acquired, rather than waiting for a complete high-resolution frame
for each two-level decrement. Values at or below the target remain unchanged;
background regions and uploaded bitmap assets are never modified.

Live range changes preserve Spot/Skip semantics, including Spot ranges with no
matching pixels. Composite background regions remain unfiltered. Confirmed range
updates and turning filtering off use the same control protocol and keep the
active simulation command and socket intact.


### Processing lens reference

The shared `GlasgowDataIO/Json/processingPatterns.json` now includes the imported Lens 1 Prelens lookup. Read-only endpoints `/processing/lens-lookup`, `/processing/spot-size`, and `/processing/milling-depth` expose the reference and unit-explicit calculations. Set `PROCESSING_PATTERNS_CONFIG` consistently with the web backend. See [lens-reference.md](../ionbeam-web/docs/lens-reference.md) for source qualifiers, opt-in interpolation, and the required material removal calibration for depth estimates.
