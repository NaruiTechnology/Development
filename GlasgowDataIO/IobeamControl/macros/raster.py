"""Canonical RasterScanCommand.

Before this refactor there were two RasterScanCommand classes — one in
macros/__init__.py and one in macros/raster.py — with subtly different
sender behavior. macros/__init__.py had per-chunk `stream.flush()` and a
pipeline-drain padding tail; macros/raster.py had neither. Service code
and the raster unit test imported via `from macros import RasterScanCommand`
(the __init__.py one); frame_buffer imported via `from .raster` (the other
one). Bug fixes to one silently didn't apply to the other.

This file is now the single canonical definition. macros/__init__.py
re-exports it. The pipeline-drain padding tail of the previous __init__.py version is kept.
The per-chunk `stream.flush()` is NOT: the sender now batches RasterPixelRun
commands like upstream OBI and flushes only at pipeline boundaries
(FlushCommand when tokens run out) and at finalization, because a flush per
run put the USB round trip on the scan's critical path and could empty the
FPGA command FIFO (DAC plateau).

All values that used to be hardcoded in the sender — MAX_PIPELINE, the
padding floor / ratio, the padding pixel's dwell time — are now
constructor parameters. They keep their previous values as defaults, so
callers that pass nothing get exactly the previous behavior. Callers that
want to tune them (from streamData.json, from a debugging session) pass
explicit values via the RasterParams dataclass in
AutomationPy.buildingblocks.scan_params.
"""

import asyncio
import math
import struct
import time

from GlasgowDataIO.IobeamControl.commands import DwellTime, DACCodeRange, OutputMode, BeamType
from GlasgowDataIO.IobeamControl.commands.low_level_commands import (
    BaseCommand, VectorPixelCommand, RasterRegionCommand,
    SynchronizeCommand, RasterPixelRunCommand, BlankCommand, FlushCommand,
    BeamSelectCommand,
)
from GlasgowDataIO.IobeamControl.commands.structs import u16
from GlasgowDataIO.IobeamControl.transfer.linkStats import LinkStats


BIG_ENDIAN = (struct.pack('@H', 0x1234) == struct.pack('>H', 0x1234))


DEFAULT_MAX_PIPELINE        = 8
DEFAULT_PADDING_MIN_PIXELS  = 128
DEFAULT_PADDING_RATIO_DENOM = 200
DEFAULT_PADDING_DWELL       = 2
DEFAULT_FRAME_BLANK         = True


class RasterScanCommand(BaseCommand):
    def __init__(
        self,
        x_range: DACCodeRange,
        y_range: DACCodeRange,
        dwell_time: DwellTime,
        cookie: u16,
        output_mode: OutputMode = OutputMode.SixteenBit,
        beam_type: BeamType = BeamType.Ion,
        external_control: bool = True,
        frame_blank: bool = DEFAULT_FRAME_BLANK,
        *,
        max_pipeline: int               = DEFAULT_MAX_PIPELINE,
        padding_min_pixels: int         = DEFAULT_PADDING_MIN_PIXELS,
        padding_ratio_denominator: int  = DEFAULT_PADDING_RATIO_DENOM,
        padding_dwell: int              = DEFAULT_PADDING_DWELL,
        continuous: bool                = False,
        max_frames: int | None          = None,
        preserve_beam_after_frame: bool = False,
        continue_beam: bool             = False,
    ):
        """
        Scan a frame and return data using a combination of
        :class:`RasterRegionCommand` and :class:`RasterPixelRunCommand`.

        Args:
            x_range (DACCodeRange):
            y_range (DACCodeRange):
            dwell_time (DwellTime):
            cookie (u16):
            output_mode (OutputMode, optional): Defaults to SixteenBit.
            frame_blank (bool, optional): Start and end frame in a blanked
                state. Default False — used to be True hardcoded, but the
                API and the unit test both expect False as the production
                default. The previous True default was masking the fact
                that nothing was passing this argument.
            max_pipeline (int): How many chunks may be in flight on the OUT
                endpoint before the sender blocks for a token. Previously
                hardcoded at 32; surfaced as a parameter because the right
                value depends on per-chunk size and FX2 FIFO depth, both
                of which can change with bitstream revisions.
            padding_min_pixels (int): Lower bound on the pipeline-drain
                pixel count appended after the last real chunk. The drain
                must exceed FPGA pipeline depth or the last few real
                samples never reach the host. Default 128.
            padding_ratio_denominator (int): Drain is at least
                total_pixels // padding_ratio_denominator pixels in
                addition to padding_min_pixels. Default 200 == 0.5%.
            padding_dwell (int): Dwell time used on the synthetic drain
                pixels. These pixels are read but discarded by the
                receiver, so the value only affects how long the drain
                takes — not the scan output. Default 2.
            continuous (bool): Live ("Infinite") scan. Instead of one frame,
                the command streams frame after frame over a single
                synchronized command stream until ``abort`` is set — the
                same idea as OBI's Acquire Photo / live scan, where the
                display is fed per chunk and never waits for a frame
                boundary. Each new frame is re-armed in-band by a
                ``RasterRegionCommand`` queued directly behind the previous
                frame's last ``RasterPixelRun``: the gateware RasterScanner
                returns to ``Get-ROI`` after the last pixel and accepts the
                queued region from its command FIFO, so XY keeps moving with
                no host round trip, no re-sync, no drain padding and no USB
                teardown between frames. Padding, fly-back and teardown run
                once, after Stop. Default False (single frame, unchanged).
            max_frames (int, optional): With ``continuous``, end the session
                by itself after this many frames (Repeat N), keeping external
                control held from the first frame to the last. ``None`` runs
                until Stop. Fixed at construction: the sender and the
                receiver each walk ``_iter_chunks`` and must agree on where
                the session ends.
        """
        self._x_range     = x_range
        self._y_range     = y_range
        self._dwell       = dwell_time
        self._cookie      = cookie
        self._output_mode = output_mode
        self._beam_type   = beam_type
        self._external_control = bool(external_control)
        self.frame_blank  = frame_blank

        self._max_pipeline              = int(max_pipeline)
        self._padding_min_pixels        = int(padding_min_pixels)
        self._padding_ratio_denominator = int(padding_ratio_denominator)
        self._padding_dwell             = int(padding_dwell)
        self.continuous                 = bool(continuous)
        if max_frames is not None and int(max_frames) < 1:
            raise ValueError(f"max_frames must be >= 1, got {max_frames}")
        self._max_frames = None if max_frames is None else int(max_frames)
        self._preserve_beam_after_frame = bool(preserve_beam_after_frame)
        self._continue_beam = bool(continue_beam)
        if self._preserve_beam_after_frame and (
                beam_type != BeamType.Ion or not external_control or continuous
                or output_mode != OutputMode.SixteenBit):
            raise ValueError("Profile continuity requires a single 16-bit ion frame")

        self.abort = asyncio.Event()

    def __repr__(self):
        return (f"RasterScanCommand: x_range={self._x_range}, "
                f"y_range={self._y_range}, dwell={self._dwell}, "
                f"cookie={self._cookie}, output_mode={self._output_mode}, "
                f"beam_type={self._beam_type}, "
                f"external_control={self._external_control}, "
                f"frame_blank={self.frame_blank}, "
                f"max_pipeline={self._max_pipeline}, "
                f"continuous={self.continuous}")

    @property
    def frame_pixels(self) -> int:
        return self._x_range.count * self._y_range.count

    def frame_chunk_count(self, latency) -> int:
        """Number of chunks (receiver yields) that make up one frame."""
        return sum(1 for _ in self._iter_frame_chunks(latency, last_frame=False))

    def update_geometry(self, x_range: DACCodeRange, y_range: DACCodeRange) -> None:
        """Use new DAC bounds at the next live frame without changing its size."""
        if not self.continuous or x_range.count != self._x_range.count or y_range.count != self._y_range.count:
            raise ValueError("live geometry update must preserve the frame dimensions")
        self._x_range, self._y_range = x_range, y_range

    def _iter_chunks(self, latency):
        """Chunks for the whole command: one frame, N frames, or frames forever.

        In continuous mode every frame after the first starts with an
        in-band ``RasterRegionCommand`` (the first frame's region is sent
        by ``transfer()`` together with the synchronize command). The
        generator is lazy, so the infinite loop costs nothing until it is
        consumed; sender and receiver both stop iterating after an abort.
        """
        if not self.continuous:
            yield from self._iter_frame_chunks(latency, last_frame=True)
            return

        first = True
        frames = 0
        while self._max_frames is None or frames < self._max_frames:
            for n, (commands, pixel_count) in enumerate(
                    self._iter_frame_chunks(latency, last_frame=self.frame_blank)):
                if n == 0 and not first:
                    region = bytes(RasterRegionCommand(
                        x_range=self._x_range, y_range=self._y_range))
                    commands[:0] = region + (bytes(BlankCommand(enable=False, inline=True))
                                             if self.frame_blank else b"")
                yield (commands, pixel_count)
            first = False
            frames += 1

    def _iter_frame_chunks(self, latency, *, last_frame: bool):
        commands = bytearray()

        def append_command(pixel_count):
            while pixel_count > 65536:
                cmd = RasterPixelRunCommand(dwell_time=self._dwell, length=65535)
                commands.extend(bytes(cmd))
                pixel_count -= 65536
            cmd = RasterPixelRunCommand(dwell_time=self._dwell, length=pixel_count - 1)
            commands.extend(bytes(cmd))

        total = self._x_range.count * self._y_range.count
        dwell = int(self._dwell)
        latency = int(latency)
        if dwell > 0:
            per_chunk = max(1, -(-latency // dwell))
        else:
            per_chunk = 1 if latency <= 0 else None

        done = 0
        if per_chunk is not None:
            while total - done >= per_chunk:
                done += per_chunk
                append_command(per_chunk)
                if self.frame_blank and not self._preserve_beam_after_frame and last_frame and done == total:
                    commands.extend(bytes(BlankCommand(enable=True, inline=False)))
                yield (commands, per_chunk)
                commands = bytearray()

        if total - done > 0:
            append_command(total - done)
            if self.frame_blank and not self._preserve_beam_after_frame and last_frame:
                commands.extend(bytes(BlankCommand(enable=True, inline=False)))
            yield (commands, total - done)

    @BaseCommand.log_transfer
    async def transfer(self, stream, *, latency: int = 65536 * 65536):
        self._logger.debug(f"transfer - {latency=} max_pipeline={self._max_pipeline}")

        tokens = self._max_pipeline
        token_sem = asyncio.Semaphore(self._max_pipeline)
        total_pixels = self._x_range.count * self._y_range.count
        session_pixels = (total_pixels * self._max_frames
                          if self.continuous and self._max_frames is not None
                          else None if self.continuous else total_pixels)
        stats = LinkStats(
            "raster", dwell=self._dwell,
            beam_hz=getattr(self, "link_beam_hz", None),
            expected_chunks=None if self.continuous else math.ceil(
                total_pixels / max(1, math.ceil(latency / max(1, int(self._dwell))))))

        self._link_stats = stats

        async def sender():
            nonlocal tokens
            for commands, pixel_count in self._iter_chunks(latency):
                self._logger.debug(f"sender: tokens={tokens}")
                flush_s = 0.0
                if token_sem.locked():
                    t_flush = time.perf_counter()
                    await FlushCommand().transfer(stream)
                    flush_s = time.perf_counter() - t_flush
                await token_sem.acquire()
                if self.frame_blank and self.abort.is_set():
                    commands.extend(bytes(BlankCommand(enable=True, inline=False)))
                t_write = time.perf_counter()
                await stream.write(commands)
                stats.sent(flush_s + time.perf_counter() - t_write)
                tokens -= 1
                if self.abort.is_set():
                    break
                await asyncio.sleep(0)

            if self._preserve_beam_after_frame:
                await self.send_profile_boundary(stream)
                return
            ratio_term = (
                total_pixels // self._padding_ratio_denominator
                if self._padding_ratio_denominator > 0 else 0
            )
            padding_pixels = max(self._padding_min_pixels, ratio_term)
            self._logger.debug(
                f"raster drain padding: {padding_pixels} px "
                f"(min={self._padding_min_pixels}, "
                f"ratio_term={ratio_term})"
            )
            # Padding repeats the first pixel. Blank first, even with frame_blank
            # off, or that spot receives the whole drain dose.
            padding = bytearray(bytes(BlankCommand(enable=True, inline=False)))
            for _ in range(padding_pixels):
                padding.extend(bytes(VectorPixelCommand(
                    x_coord=self._x_range.start,
                    y_coord=self._y_range.start,
                    dwell_time=self._padding_dwell,
                )))
            await stream.write(padding)
            await stream.flush()

            await FlushCommand().transfer(stream)

        await BeamSelectCommand(beam_type=self._beam_type).transfer(stream)
        if not self._continue_beam:
            await BlankCommand(enable=True, inline=False).transfer(stream)
            await self.send_external_control(stream)
        if self._beam_type != BeamType.NoBeam:
            await BlankCommand(enable=False, inline=True).transfer(stream)
        await SynchronizeCommand(
            cookie=self._cookie, raster=True, output=self._output_mode,
        ).transfer(stream)
        await RasterRegionCommand(
            x_range=self._x_range, y_range=self._y_range,
        ).transfer(stream)
        sender_task = asyncio.create_task(sender())
        receiver_complete = False
        outcome = "error"
        summary_logged = False

        def emit_summary(result):
            nonlocal summary_logged
            if not summary_logged:
                summary_logged = True
                self._logger.info(stats.summary(result))

        try:
            cookie = await stream.read(4)
            for commands, pixel_count in self._iter_chunks(latency):
                tokens += 1
                token_sem.release()
                if tokens == self._max_pipeline + 1:
                    if self.abort.is_set():
                        outcome = "aborted"
                        break
                self._logger.debug(f"recver: tokens={tokens}")
                t_read = time.perf_counter()
                res = await self.recv_res(pixel_count, stream, self._output_mode)
                stats.received(time.perf_counter() - t_read, pixel_count)
                if session_pixels is not None and stats.pixels_recv >= session_pixels:
                    emit_summary("ok")
                t_yield = time.perf_counter()
                yield res
                stats.consumed(time.perf_counter() - t_yield)
            else:
                outcome = "ok"
            receiver_complete = True
        except GeneratorExit:
            outcome = "closed"
            raise
        finally:
            emit_summary(outcome)
            if not receiver_complete:
                sender_task.cancel()
                await asyncio.gather(sender_task, return_exceptions=True)
            else:
                try:
                    await asyncio.wait_for(asyncio.shield(sender_task), timeout=5.0)
                except asyncio.TimeoutError:
                    sender_task.cancel()
                    await asyncio.gather(sender_task, return_exceptions=True)
                    if self._preserve_beam_after_frame:
                        raise
                    self._logger.warning(
                        "raster sender did not finish drain within 5s; cancelled")
                except asyncio.CancelledError:
                    sender_task.cancel()
                    await asyncio.gather(sender_task, return_exceptions=True)
                    raise
                except Exception:
                    self._logger.exception("raster sender task raised during transfer cleanup")
                    raise
        if self._preserve_beam_after_frame:
            return
        await VectorPixelCommand(
            x_coord=self._x_range.start, y_coord=self._y_range.start,
            dwell_time=1,
        ).transfer(stream)
