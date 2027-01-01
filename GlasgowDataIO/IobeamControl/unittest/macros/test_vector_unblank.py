"""Streamed vector scans must unblank the beam before the first point.

Same root cause as the raster macro: the gateware resets blanked, and points
without an explicit blank flag never send a BlankCommand.
"""
import asyncio
import unittest

from GlasgowDataIO.IobeamControl.macros.vector import VectorScanCommand
from GlasgowDataIO.IobeamControl.commands import BeamType
from GlasgowDataIO.IobeamControl.commands.low_level_commands import BlankCommand
from GlasgowDataIO.IobeamControl.transfer.mock import MockConnection, MockStream


class RecordingStream(MockStream):
    def __init__(self):
        super().__init__()
        self.writes = []

    async def read(self, length):
        if length == 4:
            return b"\xff\xff\x80\x7b"
        return await super().read(length)

    async def write(self, data):
        self.writes.append(bytes(data))


async def _run(beam_type, *, preserve_beam=False, continue_beam=False):
    points = [(x * 64, y * 64, 4) for y in range(8) for x in range(8)]
    cmd = VectorScanCommand(iter_points=iter(points), cookie=123,
                            beam_type=beam_type, external_control=True,
                            preserve_beam_after_frame=preserve_beam,
                            continue_beam=continue_beam)
    conn = MockConnection()
    await conn._connect()
    conn._stream = RecordingStream()
    async for _ in conn.transfer_multiple(cmd, latency=65536):
        pass
    return conn._stream.writes


class VectorUnblankTest(unittest.TestCase):
    def test_unblank_precedes_sync_and_points(self):
        writes = asyncio.run(_run(BeamType.Ion))
        unblank = bytes(BlankCommand(enable=False, inline=True))
        self.assertEqual(writes[:4], [b"\x42", b"\x51", b"\x31", unblank])
        self.assertEqual(writes[4][:1], b"\x00")

    def test_no_beam_is_not_unblanked(self):
        writes = asyncio.run(_run(BeamType.NoBeam))
        self.assertNotIn(bytes(BlankCommand(enable=False, inline=True)), writes)

    def test_profile_frame_finishes_with_beam_on_for_next_frame(self):
        writes = asyncio.run(_run(BeamType.Ion, preserve_beam=True, continue_beam=True))
        joined = b"".join(writes)
        self.assertIn(bytes(BlankCommand(enable=False, inline=True)), joined)
        self.assertNotIn(bytes(BlankCommand(enable=True, inline=False)), joined)
        self.assertNotIn(b"\x51", writes[:2], "continuation must not toggle external control")


if __name__ == "__main__":
    unittest.main()
