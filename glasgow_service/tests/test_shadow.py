import json
from pathlib import Path

import pytest
from glasgow_service.service import _gray_range_to_u14
from glasgow_service.models import VectorRequest
from glasgow_service.exposure_lattice_adapter import _profile_blanking, lattice_stream

data = json.loads(Path(__file__).with_name("blanking.json").read_text())


def test_contract():
    ranges = [_gray_range_to_u14((v, v)) for v in range(256)]
    for adc in range(16384):
        lo, hi = ranges[round(adc * 255 / 16383)]
        assert lo <= adc <= hi
    assert sum(b-a+1 for a, b in ranges) == 16384
    for adc, gray in data["gray"]:
        assert round(adc * 255 / 16383) == gray
    req = VectorRequest(pattern="lattice", lattice=data["lattice"], feedback_mode="profile_gray_mask",
                        profile_gray_mask=data["mask"], gray_level_range=(255, 255), gray_level_skipped=True)
    for x, y, blank in data["points"]:
        assert _profile_blanking(req)(x, y) == blank
    stream, _ = lattice_stream(req)
    assert list(stream()) == [(0, 0, 65535, False, 1), (0, 0, 34, False, 1)]
    for ticks in [[0]*7, [True]*8, [65536]*8]:
        with pytest.raises(ValueError):
            VectorRequest(pattern="lattice", lattice=dict(data["lattice"], tile_dwell=ticks))


def test_unusable_rules():
    from glasgow_service.models import RasterRequest
    from .test_simulation_scan_path import make_service
    with pytest.raises(ValueError, match="Raster scans"):
        RasterRequest(gray_level_range=[1, 12], gray_level_skipped=True)
    with pytest.raises(ValueError, match="explicit blank"):
        make_service()._build_vector_cmd(
            VectorRequest(gray_level_range=[1, 12], gray_level_skipped=True))
