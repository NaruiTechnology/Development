"""pattern=lattice: the service streams a physically spaced exposure without a client point list."""
import itertools
import time
import unittest
import pytest
from pathlib import Path

from pydantic import ValidationError

from glasgow_service.models import VectorPattern, VectorRequest
from glasgow_service.service import DeviceService, _simulated_pass_samples
from GlasgowDataIO.IobeamControl.macros.vector import VectorScanCommand

from .test_simulation_scan_path import make_service

CONFIG_PATH = Path(__file__).resolve().parents[2] / "GlasgowDataIO" / "Json" / "streamData.json"


def _lattice_req(**kw):
    lattice = dict(shape={"kind": "rect", "x0": 100, "x1": 200, "y0": 100, "y1": 150}, pitch_x=5.0, dwell=7, passes=1)
    lattice.update(kw)
    return VectorRequest(pattern=VectorPattern.lattice, lattice=lattice, vector_resolution=64, latency_bytes=8196)


class LatticeVectorTest(unittest.TestCase):
    def setUp(self):
        self.svc = DeviceService(str(CONFIG_PATH))

    def test_builds_a_streaming_vector_command(self):
        cmd = self.svc._build_vector_cmd(_lattice_req(passes=2))
        self.assertIsInstance(cmd, VectorScanCommand)
        self.assertEqual(cmd.pass_pixels, 20 * 10 * 2)
        self.assertEqual(cmd.link_dwell, 7)
        self.assertTrue(cmd._require_sender_completion)

    def test_scan_and_milling_blank_control_is_independent_of_takeover(self):
        from glasgow_service.models import BeamHoldRequest, DacRampRequest, RasterRequest

        for production in (False, True):
            self.svc._config.IsProduction = production
            for enabled in (False, True):
                with self.subTest(IsProduction=production, allowExternalTakeover=enabled):
                    self.svc._config.__dict__["allowExternalTakeover"] = enabled
                    self.svc._allow_external_takeover = enabled
                    self.svc._raster_params_defaults = self.svc._raster_params_defaults.override(
                        external_control=True)
                    self.svc._vector_params_defaults = self.svc._vector_params_defaults.override(
                        external_control=True)

                    raster = self.svc._build_raster_cmd(RasterRequest(resolution=128, dwell=2))
                    vector = self.svc._build_vector_cmd(_lattice_req())
                    ramp = self.svc._build_dac_ramp_cmd(DacRampRequest())
                    hold = self.svc._build_beam_hold_cmd(BeamHoldRequest())
                    for command in (raster, vector, ramp, hold):
                        self.assertTrue(command._external_control)


    def test_pass_samples_match_the_lattice_for_simulation(self):
        self.assertEqual(_simulated_pass_samples("vector", _lattice_req(passes=3)), 20 * 10 * 3)

    def test_a_multi_million_spot_pattern_is_never_materialised(self):
        req = _lattice_req(shape={"kind": "rect", "x0": 0, "x1": 16000, "y0": 0, "y1": 16000}, pitch_x=6.2, dwell=7, passes=3)
        t0 = time.perf_counter()
        cmd = self.svc._build_vector_cmd(req)
        self.assertLess(time.perf_counter() - t0, 1.0)
        self.assertGreater(cmd.pass_pixels, 6_000_000)

    def test_first_points_are_serpentine_dac_codes_with_the_requested_dwell(self):
        req = _lattice_req(shape={"kind": "rect", "x0": 0, "x1": 8, "y0": 0, "y1": 4}, pitch_x=1.0, dwell=5)
        cmd = self.svc._build_vector_cmd(req)
        points = list(itertools.islice(cmd._iter_points, 10))
        self.assertEqual([p[:2] for p in points[:10]],
                         [(1, 1), (2, 1), (3, 1), (4, 1), (5, 1), (6, 1), (7, 1), (8, 1), (8, 2), (7, 2)])
        self.assertTrue(all(p[2] == 5 and p[3] is False for p in points))

    def test_live_zoom_and_other_geometry_updates_are_refused_during_a_lattice_exposure(self):
        req = _lattice_req()
        cmd = self.svc._build_vector_cmd(req, continuous=True)
        self.svc._active_scan = {"kind": "vector", "owner": None}
        self.svc._active_live_request = req
        self.svc._active_command = cmd
        roi = {"x_start": 0, "x_end": 4000, "y_start": 0, "y_end": 4000}
        for geometry in ({"roi": roi, "parallel_rois": None},
                         {"roi": roi, "parallel_rois": None, "points": []},
                         {"gray_rule": {}}):
            with self.assertRaisesRegex(ValueError, "lattice exposure"):
                self.svc.update_live_scan_geometry("vector", geometry)
        self.assertIs(self.svc._active_live_request, req)
        self.assertIs(self.svc._active_command, cmd)

    def test_the_guard_does_not_touch_raster_live_updates(self):
        from glasgow_service.models import RasterRequest
        self.svc._active_live_request = RasterRequest()
        self.svc._active_scan = None
        with self.assertRaisesRegex(ValueError, "no matching continuous scan"):
            self.svc.update_live_scan_geometry("raster", {"roi": None, "parallel_rois": None})

    def test_pre_process_would_materialise_the_stream_and_is_rejected(self):
        with self.assertRaises(ValidationError):
            VectorRequest(pattern=VectorPattern.lattice, pre_process=True,
                          lattice={"shape": {"kind": "rect", "x0": 0, "x1": 8, "y0": 0, "y1": 4}, "pitch_x": 1, "dwell": 1})

    def test_lattice_field_and_pattern_must_agree(self):
        with self.assertRaises(ValidationError):
            VectorRequest(pattern=VectorPattern.lattice)
        with self.assertRaises(ValidationError):
            VectorRequest(pattern=VectorPattern.default,
                          lattice={"shape": {"kind": "rect", "x0": 0, "x1": 1, "y0": 0, "y1": 1}, "pitch_x": 1, "dwell": 1})

    def test_absurd_pitch_is_rejected_before_any_hardware_work(self):
        with self.assertRaises(ValidationError):
            _lattice_req(shape={"kind": "rect", "x0": 0, "x1": 16000, "y0": 0, "y1": 16000}, pitch_x=0.01)

    def test_ring_needs_ordered_radii(self):
        with self.assertRaises(ValidationError):
            _lattice_req(shape={"kind": "ellipse", "cx": 500, "cy": 500, "rx": 50, "ry": 50, "inner_rx": 60, "inner_ry": 60})


if __name__ == "__main__":
    unittest.main()


def test_lattice_simulation_batches_samples_and_preserves_the_last_image():
    import asyncio
    from unittest.mock import patch
    from glasgow_service.models import RasterRequest
    svc = make_service()
    previous = {"kind": "raster", "chunks": []}
    svc._last = previous
    req = _lattice_req(shape={"kind": "rect", "x0": 0, "x1": 512, "y0": 0, "y1": 512},
                       pitch_x=1, cell_start=0, cell_end=100000)

    async def acquire():
        chunks = [chunk async for chunk in svc.vector_scan(req)]
        assert sum(len(chunk) for chunk in chunks) == 100000 * 2
        assert len(chunks) <= 2
        assert svc._last is previous
        assert svc.status().state.value == "idle"
        view = RasterRequest(resolution=16, dwell=1, latency_bytes=65536, preview=True)
        image = [chunk async for chunk in svc.raster_scan(view)]
        assert sum(len(chunk) for chunk in image) == 16 * 16 * 2
        assert svc._last["kind"] == "raster"

    with patch.object(svc, "_maybe_dump_last_outputs"):
        asyncio.run(acquire())


def _filtered_payload():
    import base64
    return dict(pattern="lattice", simulation_only=True, feedback_mode="profile_gray_mask",
                gray_level_range=[100, 255], gray_level_skipped=True,
                profile_gray_mask=dict(resolution=2, pixels=base64.b64encode(bytes([255, 99, 5, 100])).decode(),
                                       roi=dict(x_start=0, x_end=7, y_start=0, y_end=7)),
                lattice=dict(shape=dict(kind="rect", x0=0, x1=7, y0=0, y1=7),
                             pitch_x=2, dwell=7, dac_offset=(40, 30)))


def test_profile_gray_blanking_is_complementary_and_precedes_drift():
    svc = make_service()
    assert svc.defaults()["profile_gray_mask"]
    payload = _filtered_payload()
    skip = list(svc._build_vector_cmd(VectorRequest(**payload))._iter_points)
    payload["gray_level_skipped"] = False
    sputt = list(svc._build_vector_cmd(VectorRequest(**payload))._iter_points)
    assert len(skip) == len(sputt) == 16
    for (x, y, dwell, blank, _), other in zip(skip, sputt):
        assert (x, y, dwell) == other[:3] and dwell == 7
        assert blank == ((x <= 42) == (y <= 32))
        assert blank != other[3]
    payload["lattice"].update(cell_start=3, cell_end=10)
    assert list(svc._build_vector_cmd(VectorRequest(**payload))._iter_points) == sputt[3:10]


def test_profile_gray_rejects_uncovered_or_stale_masks():
    # Masked lattice commands are valid in production as well as simulation.
    VectorRequest(**{**_filtered_payload(), "simulation_only": False})
    for field, value in (("feedback_mode", "standard"), ("gray_level_range", None),
                         ("gray_level_skipped", None), ("profile_gray_mask", None), ("continuous", True)):
        with pytest.raises(ValidationError):
            VectorRequest(**{**_filtered_payload(), field: value})
    for field, value in (("pixels", "abcd"), ("pixels", "!!!"), ("resolution", 257)):
        payload = _filtered_payload()
        payload["profile_gray_mask"][field] = value
        with pytest.raises(ValidationError):
            VectorRequest(**payload)
    payload = _filtered_payload()
    payload["profile_gray_mask"]["roi"]["x_end"] = 6
    with pytest.raises(ValidationError):
        VectorRequest(**payload)


def test_lattice_cell_ranges_are_validated_before_hardware_work():
    for start, end in [(10, 5), (0, 999999), (200, 201)]:
        with pytest.raises(ValidationError):
            _lattice_req(cell_start=start, cell_end=end)


@pytest.mark.parametrize("failure", ["timeout", "usb", "sync"])
def test_lattice_transfer_never_reports_success_after_sender_or_sync_failure(failure):
    import asyncio
    from GlasgowDataIO.IobeamControl.transfer.mock import MockStream
    from GlasgowDataIO.IobeamControl.commands.low_level_commands import BlankCommand

    class BrokenStream(MockStream):
        def __init__(self):
            super().__init__()
            self.padding = False
            self.writes = []

        async def write(self, data):
            self.writes.append(bytes(data))
            if len(data) > 100:
                self.padding = True
                blank = bytes(BlankCommand(enable=True, inline=False))
                assert self.writes[-2] == blank, "exposure is blanked before padding"

        async def flush(self):
            if self.padding:
                if failure == "timeout":
                    await asyncio.Event().wait()
                raise RuntimeError("USB sender failure")

        async def read(self, length):
            if failure == "sync":
                raise RuntimeError("sync failed")
            return await super().read(length)

    async def acquire():
        cmd = VectorScanCommand(cookie=123, iter_points=iter([(10, 10, 7, False, 1)]),
            frame_blank=False, require_sender_completion=True, sender_drain_timeout_s=0.01,
            drain_floor_pixels=32)
        stream = BrokenStream()
        with pytest.raises((TimeoutError, RuntimeError), match="sender drain timed out|USB sender failure|sync failed"):
            async for _ in cmd.transfer(stream, latency=8196):
                pass
        await asyncio.sleep(0)
        assert not [task for task in asyncio.all_tasks() if task is not asyncio.current_task()], "sender is reaped"

    asyncio.run(acquire())


@pytest.mark.parametrize("raster", [False, True])
def test_simulation_only_guard_rejects_hardware_routes_before_acquisition(raster):
    from glasgow_service.models import RasterRequest
    from glasgow_service.service import DeviceNotReady
    service = DeviceService(str(CONFIG_PATH))
    assert service.defaults()["simulation_only_guard"] is True
    req = RasterRequest() if raster else _lattice_req()
    guarded = type(req).model_validate({**req.model_dump(), "simulation_only": True})
    service._config.IsProduction = True
    assert not service._hardware_free(req)
    with pytest.raises(DeviceNotReady, match="Simulation-only"):
        service._hardware_free(guarded)
    service._config.IsProduction = False
    service._action_defaults["smhDeflection"] = {}
    service._simulation_defaults = {"enabled": False}
    with pytest.raises(DeviceNotReady, match="Simulation-only"):
        service._hardware_free(guarded)
    service._simulation_defaults = {"enabled": True}
    assert service._hardware_free(guarded)
