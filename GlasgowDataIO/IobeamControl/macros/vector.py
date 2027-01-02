"""VectorScanCommand — parameterized.

Previously module-level constants encoded the FPGA pipeline depth, the
drain safety factor, the sender drain timeout, and MAX_PIPELINE. Each was
documented as "re-validate this when the bitstream changes" but had no
runtime override hook — meaning a per-build change required editing this
file. They're now constructor parameters with the same defaults, so any
caller can override per-request (from the UI/REST) or per-deployment
(from streamData.json), without editing macro source.

JSON / API → VectorParams → VectorScanCommand is the new flow; see
AutomationPy.buildingblocks.scan_params for the dataclass.
"""

import array
import asyncio
import struct
import time
from dataclasses import dataclass

from GlasgowDataIO.IobeamControl.commands import BaseCommand
from GlasgowDataIO.IobeamControl.commands.low_level_commands import (
    BlankCommand, FlushCommand, SynchronizeCommand, ArrayCommand,
    BeamSelectCommand,
)
from GlasgowDataIO.IobeamControl.commands.structs import OutputMode, CmdType, BeamType
from GlasgowDataIO.IobeamControl.commands import DACCodeRange
from GlasgowDataIO.IobeamControl.transfer.linkStats import LinkStats


BIG_ENDIAN = (struct.pack('@H', 0x1234) == struct.pack('>H', 0x1234))


OBI_SAMPLE_SHIFT = 2


@dataclass(frozen=True)
class AdaptiveGrayFeedbackConfig:
    """Thresholds are raw 14-bit ADC codes (0..0x3FFF), not OBI-aligned samples."""

    gray_min: int
    gray_max: int
    blank_when_inside: bool
    window_points: int = 1
    pipeline_delay_points: int = 0

    def __post_init__(self):
        lo = max(0, min(0x3FFF, int(self.gray_min)))
        hi = max(0, min(0x3FFF, int(self.gray_max)))
        object.__setattr__(self, "gray_min", min(lo, hi))
        object.__setattr__(self, "gray_max", max(lo, hi))
        object.__setattr__(self, "window_points", max(1, int(self.window_points)))
        object.__setattr__(self, "pipeline_delay_points", max(0, int(self.pipeline_delay_points)))


DEFAULT_FPGA_PIPELINE_DEPTH_PIXELS = 14_000
DEFAULT_DRAIN_SAFETY_FACTOR        = 1.5

DEFAULT_SENDER_DRAIN_TIMEOUT_S = 15.0

DEFAULT_MAX_PIPELINE = 8


def default_iter(resolution=2048):
    x_range = DACCodeRange.from_resolution(resolution)
    y_range = DACCodeRange.from_resolution(resolution)
    for x_idx in range(x_range.count):
        x = x_range.start + ((x_idx * x_range.step) >> 8)
        for y_idx in range(y_range.count):
            y = y_range.start + ((y_idx * y_range.step) >> 8)
            yield x, y, 1


def _normalize_point(point):
    if isinstance(point, tuple) or isinstance(point, list):
        if len(point) < 3:
            raise ValueError("vector point tuples must have at least 3 entries")
        blank = None if len(point) < 4 or point[3] is None else bool(point[3])
        pass_index = None if len(point) < 5 or point[4] is None else int(point[4])
        return int(point[0]), int(point[1]), int(point[2]), blank, pass_index

    x = getattr(point, "x", None)
    y = getattr(point, "y", None)
    dwell = getattr(point, "dwell", None)
    if x is None or y is None or dwell is None:
        raise ValueError("vector points must provide x, y, and dwell")
    blank = getattr(point, "blank", None)
    pass_index = getattr(point, "passIndex", None)
    return (
        int(x),
        int(y),
        int(dwell),
        None if blank is None else bool(blank),
        None if pass_index is None else int(pass_index),
    )


def _adaptive_step_commands(x, y, dwell, blank) -> bytearray:
    """One host-decided vector step that always leaves the beam blanked.

    The host then waits on a USB round trip with the DACs parked at (x, y), so
    the step ends with a blanked pixel at the same point. Its inline blank
    takes effect at the pixel boundary, after the requested dwell. The FPGA
    returns ADAPTIVE_STEP_SAMPLES samples; only the first one is data.
    """
    commands = bytearray()
    for step_blank, step_dwell in ((blank, dwell), (True, 0)):
        commands.extend(bytes(BlankCommand(enable=step_blank, inline=True)))
        commands.extend(bytes(ArrayCommand(cmdtype=CmdType.VectorPixel, array_length=0)))
        commands.extend(struct.pack(">HHH", x, y, step_dwell))
    return commands


ADAPTIVE_STEP_SAMPLES = 2


class VectorScanCommand(BaseCommand):
    def __init__(
        self,
        cookie: int,
        output_mode: OutputMode = OutputMode.SixteenBit,
        beam_type: BeamType = BeamType.Ion,
        external_control: bool = True,
        iter_points=None,
        drain_floor_pixels=None,
        adaptive_gray_feedback: AdaptiveGrayFeedbackConfig | None = None,
        *,
        max_pipeline: int               = DEFAULT_MAX_PIPELINE,
        fpga_pipeline_depth_pixels: int = DEFAULT_FPGA_PIPELINE_DEPTH_PIXELS,
        drain_safety_factor: float      = DEFAULT_DRAIN_SAFETY_FACTOR,
        sender_drain_timeout_s: float   = DEFAULT_SENDER_DRAIN_TIMEOUT_S,
        continuous: bool                = False,
        points_factory=None,
        frame_blank: bool = True,
        max_passes: int | None          = None,
        require_sender_completion: bool = False,
        preserve_beam_after_frame: bool = False,
        continue_beam: bool             = False,
    ):
        """
        Args:
            cookie (int):
            output_mode (OutputMode, optional): Defaults to SixteenBit.
            iter_points (iterable, optional): (x, y, dwell) triples.
                Defaults to the full-DAC sweep at resolution=2048.
            drain_floor_pixels (int, optional): Explicit override for the
                drain padding floor. If None, derived from
                `fpga_pipeline_depth_pixels * drain_safety_factor`. Allows
                streamData.json to keep working unchanged.
            max_pipeline (int): Outstanding-chunks cap on the OUT path.
                Previously hardcoded at 4 (down from 32 inherited from
                raster). Surfaced so the right value can come from JSON
                without editing macro source.
            fpga_pipeline_depth_pixels (int): Empirically observed FPGA
                pipeline depth that drain padding must exceed.
            drain_safety_factor (float): Multiplier on the pipeline
                depth before the floor is applied.
            sender_drain_timeout_s (float): Bound on how long transfer()
                waits for the sender task to drain after the receiver
                loop ends, before logging a warning and cancelling.
            require_sender_completion (bool): Lattice exposures fail rather than
                silently completing after a sender/drain error. Also blanks
                before drain padding even when frame blanking is disabled.
            continuous (bool): Live ("Infinite") scan, the vector
                counterpart of OBI's live scan. The point list is replayed
                pass after pass on ONE synchronized command stream until
                ``abort`` is set: no re-sync, no drain padding and no USB
                teardown between passes, so the beam never parks and the
                host receives samples without a gap. Padding and teardown
                run once, after Stop. Not available with adaptive gray
                feedback (each pass there depends on host decisions).
            points_factory (callable, optional): Returns a fresh iterable of
                points for each pass in continuous mode. When omitted,
                ``iter_points`` is materialized once and replayed.
            max_passes (int, optional): End the session by itself after this
                many passes (Repeat N), keeping external control held from the
                first pass to the last. Applies to continuous mode and to
                adaptive gray feedback (each pass still decides per point on
                the host, but all passes share one command stream). ``None``:
                continuous runs until Stop, adaptive runs one pass.
        """
        if iter_points is None:
            iter_points = default_iter()

        self.frame_blank = bool(frame_blank)
        self._preserve_beam_after_frame = bool(preserve_beam_after_frame)
        self._continue_beam = bool(continue_beam)
        if self._preserve_beam_after_frame and (
                beam_type != BeamType.Ion or not external_control or continuous
                or output_mode != OutputMode.SixteenBit):
            raise ValueError("Profile continuity requires a single 16-bit ion frame")
        self._adaptive_gray_feedback = adaptive_gray_feedback
        self.continuous = bool(continuous) and adaptive_gray_feedback is None
        if max_passes is not None and int(max_passes) < 1:
            raise ValueError(f"max_passes must be >= 1, got {max_passes}")
        self._max_passes = None if max_passes is None else int(max_passes)
        self._adaptive_passes = (
            self._max_passes or 1) if adaptive_gray_feedback is not None else 1
        if self._adaptive_passes > 1 and points_factory is None:
            replay = list(iter_points)
            points_factory = lambda: iter(replay)
            iter_points = iter(replay)
        self._adaptive_points_factory = (
            points_factory if self._adaptive_passes > 1 else None)
        if self.continuous and points_factory is None:
            replay = list(iter_points)
            points_factory = lambda: iter(replay)
        self._points_factory = points_factory if self.continuous else None
        if self._points_factory is not None:
            iter_points = self._points_factory()
        self._iter_points = iter_points
        self._processed_points = []
        self._processed_adaptive_points = None
        self._processed = False
        self._cookie = cookie
        self._output_mode = (
            OutputMode.SixteenBit
            if self._adaptive_gray_feedback is not None
            else output_mode
        )
        self._beam_type = beam_type
        self._external_control = bool(external_control)

        self._max_pipeline               = int(max_pipeline)
        self._fpga_pipeline_depth_pixels = int(fpga_pipeline_depth_pixels)
        self._drain_safety_factor        = float(drain_safety_factor)
        self._sender_drain_timeout_s     = float(sender_drain_timeout_s)
        self._require_sender_completion = bool(require_sender_completion)

        if drain_floor_pixels is None:
            drain_floor_pixels = int(
                self._fpga_pipeline_depth_pixels * self._drain_safety_factor
            )
        self._drain_floor_pixels = int(drain_floor_pixels)

        self.abort = asyncio.Event()

    def update_geometry(self, points_factory, pass_pixels: int) -> None:
        """Swap coordinates for later live passes, preserving sample layout."""
        if not self.continuous or self._points_factory is None or pass_pixels != self.pass_pixels:
            raise ValueError("live geometry update must preserve the pass dimensions")
        self._points_factory = points_factory

    def __repr__(self):
        return (f"VectorScanCommand: cookie={self._cookie}, "
                f"output_mode={self._output_mode}, "
                f"beam_type={self._beam_type}, "
                f"external_control={self._external_control}, "
                f"adaptive_gray_feedback={self._adaptive_gray_feedback}, "
                f"max_pipeline={self._max_pipeline}, "
                f"drain_floor_pixels={self._drain_floor_pixels}, "
                f"continuous={self.continuous}")

    def _pre_process_chunks(self, latency):
        if self.continuous:
            return
        print("Pre-processing commands...")
        if self._adaptive_gray_feedback is not None:
            self._processed_adaptive_points = [
                _normalize_point(point) for point in self._iter_points
            ]
            self._processed = True
            print("Done processing")
            return
        for commands, pixel_count in self._iter_chunks(latency):
            self._processed_points.append((commands, pixel_count))
        self._processed = True
        print("Done processing")

    def _iter_adaptive_points(self):
        if self._processed and self._processed_adaptive_points is not None:
            yield from self._processed_adaptive_points
            return
        for point in self._iter_points:
            yield _normalize_point(point)

    @staticmethod
    def _feedback_sample_value(samples) -> int:
        if samples is None or len(samples) == 0:
            return 0
        return int(sum(int(sample) for sample in samples) / len(samples)) >> OBI_SAMPLE_SHIFT

    def _feedback_blank_decision(self, samples) -> bool:
        cfg = self._adaptive_gray_feedback
        assert cfg is not None
        sample_value = self._feedback_sample_value(samples)
        in_range = cfg.gray_min <= sample_value <= cfg.gray_max
        return in_range if cfg.blank_when_inside else not in_range

    @staticmethod
    def _feedback_combine_samples(probe_samples, action_samples, *, probe_dwell: int, action_dwell: int):
        if probe_samples is None:
            return action_samples
        if action_samples is None or len(action_samples) == 0 or action_dwell <= 0:
            return probe_samples

        total_dwell = max(1, int(probe_dwell) + int(action_dwell))
        combined = array.array(action_samples.typecode)
        for idx, action_value in enumerate(action_samples):
            probe_value = int(probe_samples[idx]) if idx < len(probe_samples) else 0
            weighted = ((probe_value * probe_dwell) + (int(action_value) * action_dwell)) / total_dwell
            combined.append(int(round(weighted)))
        return combined

    async def _transfer_adaptive(self, stream):
        cfg = self._adaptive_gray_feedback
        assert cfg is not None

        await BeamSelectCommand(beam_type=self._beam_type).transfer(stream)
        if not self._continue_beam:
            await BlankCommand(enable=True, inline=False).transfer(stream)
            await self.send_external_control(stream)
        await SynchronizeCommand(
            cookie=self._cookie, raster=False, output=OutputMode.SixteenBit,
        ).transfer(stream)

        await stream.read(4)

        def adaptive_passes():
            yield self._iter_adaptive_points()
            for _ in range(self._adaptive_passes - 1):
                yield (_normalize_point(point)
                       for point in self._adaptive_points_factory())

        def adaptive_points():
            for pass_points in adaptive_passes():
                if self.abort.is_set():
                    return
                yield from pass_points

        points_iter = adaptive_points()

        while True:
            try:
                x, y, dwell, _blank, pass_index = next(points_iter)
            except StopIteration:
                break

            if pass_index is not None:
                self._logger.debug("adaptive vector pass index %s", pass_index)

            logical_dwell = max(1, int(dwell))
            probe_dwell = 1
            action_dwell = max(0, logical_dwell - probe_dwell)

            probe_commands = _adaptive_step_commands(x, y, probe_dwell, False)
            if self.abort.is_set():
                probe_commands.extend(bytes(BlankCommand(enable=True, inline=False)))
            await stream.write(probe_commands)
            await stream.flush()
            await FlushCommand().transfer(stream)
            probe_samples = (await self.recv_res(
                ADAPTIVE_STEP_SAMPLES, stream, OutputMode.SixteenBit))[:1]
            blank_state = self._feedback_blank_decision(probe_samples)

            if self.abort.is_set():
                yield probe_samples
                break

            action_samples = None
            if action_dwell > 0:
                action_commands = _adaptive_step_commands(x, y, action_dwell, blank_state)
                if self.abort.is_set():
                    action_commands.extend(bytes(BlankCommand(enable=True, inline=False)))
                await stream.write(action_commands)
                await stream.flush()
                await FlushCommand().transfer(stream)
                action_samples = (await self.recv_res(
                    ADAPTIVE_STEP_SAMPLES, stream, OutputMode.SixteenBit))[:1]

            if blank_state:
                yield probe_samples if probe_samples is not None else action_samples
            else:
                yield self._feedback_combine_samples(
                    probe_samples,
                    action_samples,
                    probe_dwell=probe_dwell,
                    action_dwell=action_dwell,
                )

        if self._preserve_beam_after_frame and not self.abort.is_set():
            await self.send_profile_boundary(stream)
            return
        await BlankCommand(enable=True, inline=False).transfer(stream)
        await FlushCommand().transfer(stream)

    def _iter_passes(self):
        """Point iterables to scan: one pass, N passes, or passes forever."""
        if not self.continuous:
            yield self._iter_points
            return
        yield self._iter_points
        passes = 1
        while self._max_passes is None or passes < self._max_passes:
            yield self._points_factory()
            passes += 1

    def _iter_chunks(self, latency):
        if self._processed:
            for commands, pixel_count in self._processed_points:
                yield commands, pixel_count
            return

        diagnostics = getattr(self, "exposure_diagnostics", None)
        first_point = last_point = None
        commands = bytearray()
        vector_body = bytearray()
        current_blank = None
        saw_explicit_blank = False
        current_pass_index = None

        def get_command(pixel_count):
            cmd = ArrayCommand(cmdtype=CmdType.VectorPixel,
                               array_length=pixel_count - 1)
            return bytes(cmd)

        def flush_vector_body():
            nonlocal vector_body, vector_body_count
            if vector_body_count > 0:
                commands.extend(get_command(vector_body_count))
                commands.extend(vector_body)
                vector_body = bytearray()
                vector_body_count = 0

        chunk_pixel_count = 0
        vector_body_count = 0
        total_dwell = 0
        for points in self._iter_passes():
            # The sender unblanks between frames, so each pass must state its
            # blank level again even if it matches the previous pass's last point.
            current_blank = None
            for point in points:
                normalized = _normalize_point(point)
                x, y, dwell, blank, pass_index = normalized
                if diagnostics is not None:
                    last_point = normalized
                    if first_point is None:
                        first_point = last_point
                if pass_index is not None and current_pass_index != pass_index:
                    self._logger.debug("vector pass index %s", pass_index)
                    current_pass_index = pass_index
                if blank is not None:
                    saw_explicit_blank = True
                    if current_blank is None or current_blank != blank:
                        flush_vector_body()
                        commands.extend(bytes(BlankCommand(enable=blank, inline=True)))
                        current_blank = blank
                chunk_pixel_count += 1
                vector_body_count += 1
                total_dwell += dwell
                vector_body.extend(struct.pack(">HHH", x, y, dwell))
                if total_dwell >= latency:
                    flush_vector_body()
                    self._diag_chunk_points = (first_point, last_point)
                    yield (memoryview(commands), chunk_pixel_count)
                    first_point = last_point = None
                    commands = bytearray()
                    chunk_pixel_count = 0
                    total_dwell = 0
                if chunk_pixel_count == 65536:
                    flush_vector_body()
                    self._diag_chunk_points = (first_point, last_point)
                    yield (memoryview(commands), chunk_pixel_count)
                    first_point = last_point = None
                    commands = bytearray()
                    chunk_pixel_count = 0
                    total_dwell = 0

            if self.continuous and chunk_pixel_count > 0:
                flush_vector_body()
                self._diag_chunk_points = (first_point, last_point)
                yield (memoryview(commands), chunk_pixel_count)
                first_point = last_point = None
                commands = bytearray()
                chunk_pixel_count = 0
                total_dwell = 0

        if chunk_pixel_count > 0:
            flush_vector_body()
            if (saw_explicit_blank and current_blank is False
                    and not self._preserve_beam_after_frame):
                commands.extend(bytes(BlankCommand(enable=True)))
            self._diag_chunk_points = (first_point, last_point)
            yield (memoryview(commands), chunk_pixel_count)

    @BaseCommand.log_transfer
    async def transfer(self, stream, *, latency: int = 65536 * 65536):
        if self._adaptive_gray_feedback is not None:
            async for chunk in self._transfer_adaptive(stream):
                yield chunk
            return

        self._logger.debug(
            f"transfer - {latency=} max_pipeline={self._max_pipeline} "
            f"drain_floor={self._drain_floor_pixels}"
        )

        diagnostics = getattr(self, "exposure_diagnostics", None)
        max_pipeline = self._max_pipeline

        tokens = max_pipeline
        token_sem = asyncio.Semaphore(max_pipeline)

        count_queue = asyncio.Queue()
        end_marker = object()
        stats = LinkStats("vector", dwell=getattr(self, "link_dwell", None),
                          beam_hz=getattr(self, "link_beam_hz", None))
        outcome = "error"
        summary_logged = False
        sent_total = None

        def emit_summary(result):
            nonlocal summary_logged
            if not summary_logged:
                summary_logged = True
                self._logger.info(stats.summary(result))

        self._link_stats = stats

        async def sender():
            nonlocal tokens, sent_total
            total_pixels = 0
            between_frames = False
            end_queued = False
            try:
                for commands, pixel_count in self._iter_chunks(latency):
                    self._logger.debug(f"sender: tokens={tokens}")
                    if token_sem.locked():
                        await FlushCommand().transfer(stream)
                    await token_sem.acquire()
                    if self.abort.is_set():
                        commands = bytes(commands) + bytes(BlankCommand(
                            enable=True, inline=False))
                    if between_frames:
                        await BlankCommand(enable=False, inline=True).transfer(stream)
                        between_frames = False
                    await stream.write(commands)
                    t_flush = time.perf_counter()
                    await stream.flush()
                    stats.sent(time.perf_counter() - t_flush)
                    if diagnostics is not None:
                        diagnostics.command_sent(pixel_count, commands, getattr(self, "_diag_chunk_points", None))
                    tokens -= 1
                    total_pixels += pixel_count
                    pass_pixels = getattr(self, "pass_pixels", 0)
                    if (self.frame_blank and self.continuous and pass_pixels
                            and total_pixels % pass_pixels == 0):
                        await BlankCommand(enable=True, inline=False).transfer(stream)
                        between_frames = True
                    await count_queue.put(pixel_count)
                    if self.abort.is_set():
                        break
                    await asyncio.sleep(0)

                if self.abort.is_set() or (not self._preserve_beam_after_frame and (self.frame_blank or self._require_sender_completion)):
                    await BlankCommand(enable=True, inline=False).transfer(stream)

                sent_total = total_pixels
                await count_queue.put(end_marker)
                end_queued = True

                if self._preserve_beam_after_frame:
                    await self.send_profile_boundary(stream)
                    return
                padding_pixels = max(
                    self._drain_floor_pixels, total_pixels // 200)
                self._logger.debug(
                    f"vector drain padding: {padding_pixels} px "
                    f"(floor={self._drain_floor_pixels}, "
                    f"scan_pixels={total_pixels}, "
                    f"ratio_term={total_pixels // 200})"
                )
                if diagnostics is not None:
                    diagnostics.drain(padding_pixels)
                padding_body = bytearray()
                for _ in range(padding_pixels):
                    padding_body.extend(struct.pack(">HHH", 0, 0, 1))
                padding = (
                    bytes(ArrayCommand(cmdtype=CmdType.VectorPixel,
                                       array_length=padding_pixels - 1))
                    + bytes(padding_body)
                )
                await stream.write(padding)
                await stream.flush()
                if diagnostics is not None:
                    diagnostics.drain_flushed()

                await FlushCommand().transfer(stream)
            finally:
                if not end_queued:
                    await count_queue.put(end_marker)

        await BeamSelectCommand(beam_type=self._beam_type).transfer(stream)
        if not self._continue_beam:
            await BlankCommand(enable=True, inline=False).transfer(stream)
            await self.send_external_control(stream)
        if self._beam_type != BeamType.NoBeam:
            await BlankCommand(enable=False, inline=True).transfer(stream)
        await SynchronizeCommand(
            cookie=self._cookie, raster=False, output=self._output_mode,
        ).transfer(stream)
        sender_task = asyncio.create_task(sender())
        receiver_complete = False

        try:
            cookie = await stream.read(4)
            if diagnostics is not None:
                diagnostics.synchronize(cookie, struct.pack(">HH", 0xffff, self._cookie))
            while True:
                pixel_count = await count_queue.get()
                if pixel_count is end_marker:
                    break
                tokens += 1
                token_sem.release()
                if tokens == max_pipeline + 1:
                    if self.abort.is_set():
                        outcome = "aborted"
                        break
                self._logger.debug(f"recver: tokens={tokens}")
                t_read = time.perf_counter()
                res = await self.recv_res(pixel_count, stream, self._output_mode)
                stats.received(time.perf_counter() - t_read, pixel_count)
                if not self._require_sender_completion and sent_total is not None and stats.pixels_recv >= sent_total:
                    emit_summary("ok")
                t_yield = time.perf_counter()
                yield res
                stats.consumed(time.perf_counter() - t_yield)
            receiver_complete = True
            if outcome != "aborted":
                outcome = "ok"
        except GeneratorExit:
            outcome = "closed"
            raise
        finally:
            if not self._require_sender_completion:
                emit_summary(outcome)
            if not receiver_complete:
                sender_task.cancel()
                await asyncio.gather(sender_task, return_exceptions=True)
            else:
                try:
                    await asyncio.wait_for(
                        asyncio.shield(sender_task),
                        timeout=self._sender_drain_timeout_s,
                    )
                except asyncio.TimeoutError as exc:
                    sender_task.cancel()
                    await asyncio.gather(sender_task, return_exceptions=True)
                    self._logger.warning(
                        f"sender task did not finish drain in "
                        f"{self._sender_drain_timeout_s:.0f}s; cancelled")
                    if self._require_sender_completion or self._preserve_beam_after_frame:
                        emit_summary("error")
                        raise TimeoutError("Exposure sender drain timed out; completion is uncertain") from exc
                except asyncio.CancelledError:
                    sender_task.cancel()
                    await asyncio.gather(sender_task, return_exceptions=True)
                    raise
                except Exception:
                    self._logger.exception(
                        "sender task raised during transfer cleanup")
                    if self._require_sender_completion or self._preserve_beam_after_frame:
                        emit_summary("error")
                        raise
            if self._require_sender_completion or self._preserve_beam_after_frame:
                emit_summary(outcome)
