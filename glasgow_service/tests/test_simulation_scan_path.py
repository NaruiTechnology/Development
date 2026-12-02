"""A simulated scan needs no device, but it must still behave like a scan.

These tests remove the SMH configuration because an SMH profile with
IsProduction=false intentionally reaches Glasgow to exercise selector control.

With ``IsProduction=false`` and the simulation enabled:

* the service must never open a Glasgow connection (there may be none);
* chunks must be delivered one at a time as the frame is "acquired", because the
  frontend paints its live canvas from that chunk stream;
* Stop must end the scan, and the pixels must be what the gateware's
  FakeAdcSimulator would have returned for the same DAC codes.

Two earlier behaviours are pinned against here:

* building the whole frame in Python and yielding it in one burst, which made
  the live image appear without a scan ever running, and
* falling through to the physical Glasgow, which made the scan fail to start
  wherever no device is attached.
"""
import array
import asyncio
import math
from pathlib import Path

import numpy as np
import pytest

from GlasgowDataIO.IobeamControl.applet.imageSource import random_image
from GlasgowDataIO.IobeamControl.commands.structs import DACCodeRange
from glasgow_service.models import (
    ROIRequest, RasterRequest, SimulationBitmap, VectorRequest,
)
from glasgow_service.service import (
    DeviceNotReady, DeviceService, _bitmap_vector_chunks, _dac_codes, _dac_range_for_bounds,
    _sample_chunk_to_wire_bytes,
)

CONFIG_PATH = str(
    Path(__file__).resolve().parents[2] / "GlasgowDataIO" / "Json" / "streamData.json")

RANDOM_SOURCE = {"enabled": True, "mode": "image", "source": "random",
                 "seed": 5, "imageResolution": 64, "chunkIntervalMs": 1}


class FakeConnection:
    """Stands in for GlasgowConnection where a test wants the device path."""

    connected = True

    def __init__(self):
        self.calls = []

    async def transfer_multiple(self, command, latency=None):
        self.calls.append(type(command).__name__)
        await asyncio.sleep(0)
        yield array.array("H", [7] * 16)


def make_service(*, simulation=None, production=False, connection=None,
                 smh_enabled=False):
    svc = DeviceService(CONFIG_PATH)
    svc._config.IsProduction = production
    svc._config.DumpData = False
    takeover = not production
    svc._raster_params_defaults = svc._raster_params_defaults.override(
        external_control=takeover)
    svc._vector_params_defaults = svc._vector_params_defaults.override(
        external_control=takeover)
    if not smh_enabled:
        svc._action_defaults.pop("smhDeflection", None)
    svc._simulation_defaults.clear()
    svc._simulation_defaults.update(simulation or RANDOM_SOURCE)

    async def ensure_conn():
        if connection is None:
            raise AssertionError(
                "the service tried to open a Glasgow connection during a "
                "hardware-free simulated scan")
        return connection

    svc._ensure_conn = ensure_conn
    return svc


def test_nonproduction_smh_profile_reaches_hardware_for_selector_control():
    svc = make_service(smh_enabled=True)
    req = RasterRequest(resolution=128, dwell=2, latency_bytes=4096)

    assert svc._hardware_free(req) is False
    assert svc._raster_params_defaults.external_control is True
    assert svc._vector_params_defaults.external_control is True


def test_smh_takeover_requires_voltage_qualification_before_claiming_usb(monkeypatch):
    svc = DeviceService(CONFIG_PATH)
    svc._config.__dict__["allowExternalTakeover"] = True
    svc._action_defaults["smhDeflection"]["generatorDacRanges"] = {
        "x": [0, 16383], "y": [0, 16383],
    }

    def unexpected_claim():
        pytest.fail("claimed USB before validating SMH electrode limits")

    monkeypatch.setattr(svc, "_claim_device", unexpected_claim)
    with pytest.raises(DeviceNotReady, match="requires calibrated smhDeflection.voltageEnvelope"):
        asyncio.run(svc._ensure_conn())


def collect(svc, kind, req):
    async def run():
        method = svc.raster_scan if kind == "raster" else svc.vector_scan
        return [wire async for wire in method(req)]
    return asyncio.run(run())


def samples(frames):
    return np.concatenate([np.frombuffer(f, dtype=">u2") for f in frames])


def expected_image_samples(xs, ys, seed=5, side=64):
    image = np.asarray(random_image(side, seed=seed), dtype=np.uint16).reshape(side, side)
    shift = 14 - (side.bit_length() - 1)
    raw = np.array([image[y >> shift, x >> shift] for y in ys for x in xs], dtype=np.uint16)
    return (raw.astype(np.uint32) << 2).astype(np.uint16)


def codes_of(rng):
    return [(rng.start * 256 + i * rng.step) >> 8 for i in range(rng.count)]


def test_simulated_raster_scan_never_opens_the_device():
    svc = make_service()
    req = RasterRequest(resolution=128, dwell=2, latency_bytes=4096)

    frames = collect(svc, "raster", req)

    effective = svc._prepare_simulated_stream_request(req, pace=True)
    per_chunk = math.ceil(effective.latency_bytes / effective.dwell)
    assert len(frames) == math.ceil(128 * 128 / per_chunk)
    assert sum(len(f) for f in frames) == 128 * 128 * 2


def test_simulated_chunks_are_delivered_one_at_a_time():
    """The generator must give the event loop back between chunks.

    A consumer that never awaits between chunks would see every chunk without
    the ticker advancing if the whole frame were produced in one burst.
    """
    svc = make_service()
    req = RasterRequest(resolution=256, dwell=2, latency_bytes=4096)

    async def run():
        ticks = 0

        async def ticker():
            nonlocal ticks
            while True:
                await asyncio.sleep(0)
                ticks += 1

        task = asyncio.ensure_future(ticker())
        seen = []
        async for _wire in svc.raster_scan(req):
            seen.append(ticks)
        task.cancel()
        return seen

    seen = asyncio.run(run())
    assert len(seen) > 1
    assert all(b > a for a, b in zip(seen, seen[1:])), \
        f"chunks arrived in an uninterrupted burst: {seen}"


def test_simulated_raster_is_the_fake_adc_image_row_major():
    svc = make_service()
    req = RasterRequest(resolution=128, dwell=2, latency_bytes=4096)

    got = samples(collect(svc, "raster", req))

    rng = DACCodeRange.from_resolution(128)
    codes = codes_of(rng)
    expected = expected_image_samples(codes, codes)      # X is the fast axis
    assert np.array_equal(got, expected)
    assert not np.array_equal(
        got.reshape(128, 128), got.reshape(128, 128).T), "frame must not be symmetric"


def test_simulated_raster_scans_the_roi_not_the_full_frame():
    svc = make_service()
    roi = ROIRequest(x_start=4096, x_end=12287, y_start=2048, y_end=10239)
    req = RasterRequest(resolution=128, dwell=2, latency_bytes=4096, roi=roi)

    got = samples(collect(svc, "raster", req))

    xs = codes_of(_dac_range_for_bounds(4096, 12287, 128))
    ys = codes_of(_dac_range_for_bounds(2048, 10239, 128))
    assert np.array_equal(got, expected_image_samples(xs, ys))
    full = samples(collect(svc, "raster", RasterRequest(
        resolution=128, dwell=2, latency_bytes=4096)))
    assert not np.array_equal(got, full)


@pytest.mark.parametrize("parallel", [False, True])
def test_uploaded_bitmap_assets_override_disabled_configured_simulation(monkeypatch, parallel):
    svc = make_service(simulation={"enabled": False, "mode": "zeros"})
    bitmap = SimulationBitmap(width=2, height=2, pixels=[10, 20, 30, 40])
    asset_ids = ["asset-a", "asset-b"] if parallel else None
    monkeypatch.setattr("glasgow_service.scan_assets.load", lambda asset_id: bitmap)
    if parallel:
        req = RasterRequest(
            resolution=2, dwell=2, latency_bytes=8,
            parallel_rois=[
                ROIRequest(x_start=0, x_end=8191, y_start=0, y_end=8191),
                ROIRequest(x_start=8192, x_end=16383, y_start=8192, y_end=16383),
            ],
            parallel_simulation_bitmap_ids=asset_ids,
        )
    else:
        req = RasterRequest(
            resolution=2, dwell=2, latency_bytes=8,
            roi=ROIRequest(x_start=0, x_end=8191, y_start=0, y_end=8191),
            simulation_bitmap_id="asset-a",
        )

    assert svc._hardware_free(req) is True
    got = samples(collect(svc, "raster", req))
    expected_bitmap = bitmap if not parallel else None
    if expected_bitmap is not None:
        expected = np.asarray([10, 20, 30, 40], dtype=np.uint32) * 256
        assert np.array_equal(got, expected.astype(np.uint16))
    else:
        assert got.size == 8
        assert np.any(got)


@pytest.mark.parametrize("resolution,bounds", [
    (128, None), (256, None), (512, None), (128, (100, 3000)), (300, (0, 16383))])
def test_dac_codes_are_the_ones_the_fpga_counter_visits(resolution, bounds):
    lo, hi = bounds if bounds else (0, 16383)
    rng = (DACCodeRange.from_resolution(resolution) if bounds is None
           else _dac_range_for_bounds(lo, hi, resolution))
    assert list(_dac_codes(lo, hi - lo + 1, resolution)) == codes_of(rng)


def test_stop_ends_a_simulated_scan_and_keeps_the_partial_frame():
    svc = make_service()
    req = RasterRequest(resolution=256, dwell=2, latency_bytes=512)   # many chunks

    async def run():
        seen = 0
        async for _wire in svc.raster_scan(req):
            seen += 1
            if seen == 2:
                assert svc.abort_active_scan() is True
        return seen

    seen = asyncio.run(run())
    effective = svc._prepare_simulated_stream_request(req, pace=True)
    total = math.ceil(256 * 256 / math.ceil(effective.latency_bytes / effective.dwell))
    assert 2 <= seen < total
    assert len(svc._last["chunks"]) == seen


def test_simulated_scan_records_the_last_scan_for_the_download_endpoints():
    svc = make_service()
    req = RasterRequest(resolution=128, dwell=2, latency_bytes=4096)

    collect(svc, "raster", req)

    assert svc._last["kind"] == "raster"
    assert svc._last["resolution"] == 128
    assert sum(len(c) for c in svc._last["chunks"]) == 128 * 128


def test_simulated_vector_scan_is_hardware_free_and_streams():
    svc = make_service()
    req = VectorRequest(vector_resolution=256, dwell=1, latency_bytes=4096)

    async def run():
        ticks = 0

        async def ticker():
            nonlocal ticks
            while True:
                await asyncio.sleep(0)
                ticks += 1

        task = asyncio.ensure_future(ticker())
        seen, frames = [], []
        async for wire in svc.vector_scan(req):
            frames.append(wire)
            seen.append(ticks)
        task.cancel()
        return seen, frames

    seen, frames = asyncio.run(run())
    assert sum(len(f) for f in frames) == 256 * 256 * 2
    assert len(frames) > 1 and all(b > a for a, b in zip(seen, seen[1:]))


def test_unfiltered_roi_vector_scan_uses_the_incremental_service_path():
    """The API shape used by ROI Action Run without a gray filter must
    bypass the prebuilt browser-bitmap frame path."""
    roi = ROIRequest(x_start=3277, x_end=9830, y_start=1638, y_end=8192)
    req = VectorRequest(
        pattern="default",
        vector_resolution=32,
        dwell=16,
        latency_bytes=128,
        roi=roi,
        simulation_bitmap=None,
        feedback_mode="standard",
        gray_level_range=None,
        gray_level_skipped=None,
    )

    assert _bitmap_vector_chunks(req) is None
    assert req.roi == roi
    assert req.simulation_bitmap is None


def test_blocking_run_raster_and_run_vector_are_hardware_free():
    svc = make_service()

    raster = asyncio.run(svc.run_raster(RasterRequest(
        resolution=128, dwell=2, latency_bytes=4096, do_validate=False)))
    vector = asyncio.run(svc.run_vector(VectorRequest(
        vector_resolution=128, dwell=1, latency_bytes=4096, do_validate=False)))

    assert raster.has_data and raster.bytes == 128 * 128 * 2
    assert vector.has_data and vector.bytes == 128 * 128 * 2


@pytest.mark.parametrize("mode", ["zeros", "loopback"])
def test_zeros_and_loopback_modes(mode):
    svc = make_service(simulation={"enabled": True, "mode": mode, "chunkIntervalMs": 1})
    req = RasterRequest(resolution=128, dwell=2, latency_bytes=4096)

    got = samples(collect(svc, "raster", req)).reshape(128, 128)

    if mode == "zeros":
        assert not got.any()
    else:                                            # echoes the X DAC code
        expected = np.asarray(codes_of(DACCodeRange.from_resolution(128)), dtype=np.uint32) << 2
        assert np.array_equal(got[0], expected.astype(np.uint16))
        assert np.array_equal(got[0], got[5])


def test_request_simulation_override_is_local_to_that_scan():
    svc = make_service()
    req = RasterRequest(
        resolution=128,
        dwell=2,
        latency_bytes=4096,
        simulation={"enabled": True, "mode": "zeros", "chunkIntervalMs": 0},
    )

    overridden = samples(collect(svc, "raster", req))
    following_default = samples(collect(svc, "raster", RasterRequest(
        resolution=128, dwell=2, latency_bytes=4096)))

    assert not overridden.any()
    assert following_default.any()
    assert svc._simulation_defaults == RANDOM_SOURCE


def test_request_can_disable_simulation_without_changing_defaults():
    conn = FakeConnection()
    svc = make_service(connection=conn)
    req = RasterRequest(
        resolution=128,
        dwell=2,
        latency_bytes=64,
        simulation={"enabled": False},
    )

    collect(svc, "raster", req)

    assert conn.calls == ["RasterScanCommand"]
    assert svc._simulation_defaults == RANDOM_SOURCE


def test_browser_bitmap_scan_is_hardware_free_and_streams():
    svc = make_service()
    bitmap = SimulationBitmap(width=2, height=2, pixels=[0, 85, 170, 255])
    req = RasterRequest(resolution=256, dwell=2, latency_bytes=4096,
                        simulation_bitmap=bitmap)

    frames = collect(svc, "raster", req)

    assert sum(len(f) for f in frames) == 256 * 256 * 2
    assert len(frames) > 1


def test_smh_profile_uses_browser_bitmap_for_simulated_reference_scans():
    svc = make_service(smh_enabled=True)
    bitmap = SimulationBitmap(width=2, height=2, pixels=[0, 85, 170, 255])
    req = RasterRequest(resolution=128, dwell=2, latency_bytes=4096,
                        simulation={"enabled": False}, simulation_bitmap=bitmap)

    # A browser-provided bitmap is an explicit simulation source and must win
    # over the SMH-profile rule that otherwise routes non-production scans to
    # the FPGA for selector-control testing.
    assert svc._hardware_free(req) is True


def test_production_scan_uses_the_device_even_if_simulation_is_configured():
    conn = FakeConnection()
    svc = make_service(production=True, connection=conn)
    req = RasterRequest(resolution=128, dwell=2, latency_bytes=64)

    collect(svc, "raster", req)

    assert conn.calls == ["RasterScanCommand"]


def test_non_production_with_simulation_switched_off_uses_the_device():
    """IsProduction=false with simulation.enabled=false means a real PCB is attached."""
    conn = FakeConnection()
    svc = make_service(simulation={"enabled": False}, connection=conn)
    req = RasterRequest(resolution=128, dwell=2, latency_bytes=64)

    collect(svc, "raster", req)

    assert conn.calls == ["RasterScanCommand"]
