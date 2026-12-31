import asyncio
from pathlib import Path
from types import SimpleNamespace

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
        service._action_defaults.pop("smhDeflection", None)
        await service.start()
        held = {"A0": 1, "A1": 1}
        assert service.status().scan_selector.commanded == {"A0": None, "A1": None}
        service._conn = SimpleNamespace(connected=True)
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
        assert final.commanded == held
        assert active.commanded == held

    asyncio.run(run())


def test_unqualified_selector_warns_without_eager_connection():
    async def run():
        config = Path(__file__).resolve().parents[2] / "GlasgowDataIO/Json/streamData.json"
        service = DeviceService(str(config))
        service._config.__dict__["allowExternalTakeover"] = True
        service._allow_external_takeover = True
        service._action_defaults["smhDeflection"].pop("generatorDacRanges", None)
        await service.start()
        status = service.status().scan_selector
        assert status.event == "no_command"
        assert status.blocked_reason is None
        assert status.commanded == {"A0": None, "A1": None}
        assert any("generatorDacRanges is unset" in warning
                   for warning in service.status().warnings)
        assert any("voltageEnvelope is unset" in warning
                   for warning in service.status().warnings)

    asyncio.run(run())
