import asyncio
from pathlib import Path

import pytest

from glasgow_service.service import DeviceService, RasterScanCommand, DACCodeRange
from GlasgowDataIO.IobeamControl.unittest.test_external_control_release import (
    RecordingConnection, RecordingStream,
)


@pytest.mark.parametrize("reply", [True, False])
def test_selector_status(reply):
    async def run():
        config = Path(__file__).resolve().parents[2] / "GlasgowDataIO/Json/streamData.json"
        service = DeviceService(str(config))
        service._allow_external_takeover = True
        service._action_defaults["beam"] = {"ion": {"pinout": {"scan_enable": "A0,A1"}}}
        await service.start()
        unknown = {"A0": None, "A1": None}
        assert service.status().scan_selector.commanded == unknown
        axis = DACCodeRange(start=0, count=1, step=1)
        cmd = RasterScanCommand(axis, axis, 1, 2)
        service._activate_command(cmd)
        stream = RecordingStream(reply=reply)
        await cmd.send_external_control(stream)
        active = service.status().scan_selector
        assert active.commanded == {"A0": 1, "A1": 1}
        assert not active.readback_available
        await RecordingConnection(stream)._release_external_control(cmd)
        final = service.status().scan_selector
        assert final.event == ("release_acknowledged" if reply else "release_unconfirmed")
        assert final.commanded == ({"A0": 0, "A1": 0} if reply else unknown)
        assert active.commanded == {"A0": 1, "A1": 1}

    asyncio.run(run())


def test_uncalibrated_selector_stays_unknown():
    from glasgow_service.service import DeviceNotReady

    async def run():
        config = Path(__file__).resolve().parents[2] / "GlasgowDataIO/Json/streamData.json"
        service = DeviceService(str(config))
        service._config.__dict__["allowExternalTakeover"] = True
        service._allow_external_takeover = True
        service._action_defaults["smhDeflection"].pop("generatorDacRanges", None)
        await service.start()
        assert "generatorDacRanges" in service.status().scan_selector.blocked_reason
        with pytest.raises(DeviceNotReady):
            await service._ensure_conn()
        status = service.status().scan_selector
        assert status.event == "blocked"
        assert status.commanded == {"A0": None, "A1": None}

    asyncio.run(run())
