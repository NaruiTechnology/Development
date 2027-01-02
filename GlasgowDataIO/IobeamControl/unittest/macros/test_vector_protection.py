"""Points marked blank must stay blanked, as seen in the host's command stream."""
import array
import asyncio
import struct
import unittest
from unittest import mock

from GlasgowDataIO.IobeamControl.commands import DACCodeRange
from GlasgowDataIO.IobeamControl.commands.low_level_commands import BlankCommand, VectorPixelCommand
from GlasgowDataIO.IobeamControl.macros.raster import RasterScanCommand
from GlasgowDataIO.IobeamControl.macros.vector import AdaptiveGrayFeedbackConfig, VectorScanCommand


class _Stream:
    """Follows the blank level through the bytes the host writes."""

    def __init__(self):
        self.pending = bytearray()
        self.blank = True
        self.inline = None
        self.pixels = []          # (x, dwell, blanked)
        self.blank_at_wait = []   # blank level whenever the host waits for samples

    async def write(self, data):
        self.pending += bytes(data)
        i, b = 0, self.pending
        while i < len(b):
            kind, low = b[i] >> 4, b[i] & 15
            if kind == 5:           # Blank
                if low & 2:
                    self.inline = bool(low & 1)
                else:
                    self.blank = bool(low & 1)
                i += 1
            elif kind == 0:         # Synchronize
                i += 3
            elif kind == 8:         # Array of vector pixels
                count = struct.unpack_from(">H", b, i + 1)[0] + 1
                i += 3
                for _ in range(count):
                    x, _y, dwell = struct.unpack_from(">HHH", b, i)
                    if self.inline is not None:
                        self.blank, self.inline = self.inline, None
                    self.pixels.append((x, dwell, self.blank))
                    i += 6
            else:
                i += 1
        del b[:i]

    async def flush(self):
        pass

    async def read(self, size):
        self.blank_at_wait.append(self.blank)
        return bytes(size)


async def _no_external_control(self, stream):
    pass


async def _receive(self, count, stream, mode):
    await stream.read(count * 2)
    return array.array("H", [0] * count)


@mock.patch.object(VectorScanCommand, "send_external_control", _no_external_control)
@mock.patch.object(VectorScanCommand, "recv_res", _receive)
class VectorProtectionTest(unittest.TestCase):
    @staticmethod
    def run_command(command):
        stream = _Stream()

        async def run():
            return [chunk async for chunk in command.transfer(stream, latency=65536)]

        return stream, asyncio.run(run())

    def test_every_repeated_pass_keeps_its_blank_points(self):
        points = [(10, 0, 16, True), (20, 0, 16, False), (30, 0, 16, True)]
        command = VectorScanCommand(cookie=1, iter_points=points, continuous=True,
                                    max_passes=3, frame_blank=True, drain_floor_pixels=1)
        command.pass_pixels = len(points)
        stream, _ = self.run_command(command)
        self.assertEqual([blanked for _, _, blanked in stream.pixels[:9]],
                         [True, False, True] * 3)

    def test_adaptive_feedback_never_waits_with_the_beam_on(self):
        for protect in (True, False):
            config = AdaptiveGrayFeedbackConfig(gray_min=0, gray_max=0x3FFF,
                                                blank_when_inside=protect)
            command = VectorScanCommand(cookie=1, iter_points=[(10, 0, 16), (20, 0, 16)],
                                        adaptive_gray_feedback=config)
            stream, chunks = self.run_command(command)
            self.assertTrue(all(stream.blank_at_wait), f"beam on during a wait, {protect=}")
            self.assertEqual([len(chunk) for chunk in chunks], [1, 1])
            exposed = [(x, dwell) for x, dwell, blanked in stream.pixels if not blanked]
            probes = [(10, 1), (20, 1)]
            expected = probes if protect else [(10, 1), (10, 15), (20, 1), (20, 15)]
            self.assertEqual(exposed, expected)



    def test_padding_is_blank_without_frame_blank(self):
        command = VectorScanCommand(cookie=1, iter_points=[(10, 0, 16, False)],
                                    frame_blank=False, drain_floor_pixels=2)
        command.pass_pixels = 1
        stream, _ = self.run_command(command)
        self.assertEqual(stream.pixels, [(10, 16, False), (0, 1, True), (0, 1, True)])
    def test_raster_drain_padding_is_blank_without_frame_blank(self):
        command = RasterScanCommand(cookie=1, x_range=DACCodeRange(0, 4, 256),
                                    y_range=DACCodeRange(0, 4, 256), dwell_time=1,
                                    frame_blank=False, padding_min_pixels=2)
        written = bytearray()

        class Stream:
            async def write(self, data):
                written.extend(bytes(data))

            async def read(self, size):
                return array.array("H", bytes(size))

            async def flush(self):
                pass

            async def send(self, data):
                await self.write(data)

        async def run():
            async for _ in command.transfer(Stream(), latency=65536):
                pass
            await asyncio.sleep(0.05)

        asyncio.run(run())
        padding = bytes(VectorPixelCommand(x_coord=0, y_coord=0, dwell_time=command._padding_dwell))
        before = bytes(written[:written.index(padding)])
        self.assertTrue(before.endswith(bytes(BlankCommand(enable=True, inline=False))))


if __name__ == "__main__":
    unittest.main()
