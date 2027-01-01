import inspect
import array
from abc import ABCMeta, abstractmethod
import asyncio

import logging
logger = logging.getLogger()

import struct
BIG_ENDIAN = (struct.pack('@H', 0x1234) == struct.pack('>H', 0x1234))

__all__ = []
from .structs import CmdType, OutputMode, BeamType, u14, u16, fp8_8, DwellTime, DACCodeRange
__all__ += ["CmdType", "OutputMode", "BeamType", "u14", "u16", "fp8_8", "DwellTime", "DACCodeRange"]


class BaseCommand(metaclass=ABCMeta):
    selector_observer = None

    async def send_profile_boundary(self, stream):
        # Synchronize retires pending ADC samples without exposing dummy pixels.
        await SynchronizeCommand(cookie=self._cookie ^ 0x8000, raster=True,
                                 output=OutputMode.SixteenBit).transfer(stream)
        await FlushCommand().transfer(stream)

    async def send_external_control(self, stream):
        try:
            await ExternalCtrlCommand(enable=self._external_control).transfer(stream)
        except (Exception, asyncio.CancelledError):
            if self.selector_observer:
                self.selector_observer("write_failed", None)
            raise
        if self.selector_observer:
            self.selector_observer("command_flushed", self._external_control)

    def __init_subclass__(cls):
        cls._logger = logger.getChild(f"Command.{cls.__name__}")

    @classmethod
    def log_transfer(cls, transfer):
        if inspect.isasyncgenfunction(transfer):
            async def wrapper(self, *args, **kwargs):
                repr_short = repr(self).replace(self.__class__.__name__, "cls")
                self._logger.debug(f"iter begin={repr_short}")
                async for chunk in transfer(self, *args, **kwargs):
                    if isinstance(chunk, list):
                        self._logger.debug(f"iter chunk=<list of {len(chunk)}>")
                    elif isinstance(chunk, array.array):
                        self._logger.debug(f"iter chunk=<array of {len(chunk)}>")
                    else:
                        self._logger.debug(f"iter chunk={chunk!r}")
                    yield chunk
                self._logger.debug(f"iter end={repr_short}")
        else:
            async def wrapper(self, *args, **kwargs):
                repr_short = repr(self).replace(self.__class__.__name__, "cls")
                self._logger.debug(f"begin={repr_short}")
                await transfer(self, *args, **kwargs)
                self._logger.debug(f"end={repr_short}")
        return wrapper

    @abstractmethod
    async def transfer(self, stream):
        ...

    async def recv_res(self, pixel_count, stream, output_mode: OutputMode):
        self._logger.debug(f"waiting to receive {pixel_count} pixels, {output_mode=}")
        if output_mode == OutputMode.NoOutput:
            await asyncio.sleep(0)
            return None

        if output_mode == OutputMode.SixteenBit:
            want_bytes = pixel_count * 2
            self._logger.debug(f"[recv_res] requesting {want_bytes} bytes (SixteenBit, pixel_count={pixel_count})")
            try:
                raw = await stream.read(want_bytes)
                self._logger.debug(f"[recv_res] got {len(raw)} bytes")
            except Exception as e:
                self._logger.debug(f"[recv_res] EXCEPTION: {type(e).__name__}: {e}")
                raise
            res = array.array('H', bytes(raw))
            if not BIG_ENDIAN:
                res.byteswap()
            await asyncio.sleep(0)
            return res

        if output_mode == OutputMode.EightBit:
            want_bytes = pixel_count
            self._logger.debug(f"[recv_res] requesting {want_bytes} bytes (EightBit, pixel_count={pixel_count})")
            try:
                raw = await stream.read(want_bytes)
                self._logger.debug(f"[recv_res] got {len(raw)} bytes")
            except Exception as e:
                self._logger.debug(f"[recv_res] EXCEPTION: {type(e).__name__}: {e}")
                raise
            res = array.array('B', raw)
            await asyncio.sleep(0)
            return res


__all__ += ["BaseCommand"]

from .low_level_commands import (SynchronizeCommand, AbortCommand, FlushCommand, ExternalCtrlCommand,
                    BeamSelectCommand, BlankCommand, DelayCommand, RasterRegionCommand,
                    RasterPixelCommand, ArrayCommand, RasterPixelRunCommand,
                    RasterPixelFreeRunCommand, VectorPixelCommand, Command)
__all__ += ["SynchronizeCommand", "AbortCommand", "FlushCommand", "ExternalCtrlCommand",
            "BeamSelectCommand", "BlankCommand", "DelayCommand", "RasterRegionCommand",
            "RasterPixelCommand", "ArrayCommand", "RasterPixelRunCommand",
            "RasterPixelFreeRunCommand", "VectorPixelCommand", "Command"]