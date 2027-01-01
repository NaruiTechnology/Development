from abc import abstractmethod, ABCMeta
import asyncio
import logging
import random
import struct
import time

logger = logging.getLogger()

from GlasgowDataIO.IobeamControl.commands.low_level_commands import (
    SynchronizeCommand, FlushCommand, BlankCommand, ExternalCtrlCommand,
)
from GlasgowDataIO.IobeamControl.commands.structs import OutputMode
from AutomationPy.buildingblocks.automation_log import AutomationLog


class TransferError(Exception):
    pass


class Stream(metaclass=ABCMeta):
    def __init__(self, config):
        self._logger = AutomationLog.GetLogger(config.LogName) if config is not None else logger.getChild("Stream")

    @abstractmethod
    async def write(self, data: bytes | bytearray | memoryview):
        ...
    @abstractmethod
    async def flush(self):
        ...
    @abstractmethod
    async def read(self, length: int) -> memoryview:
        ...
    @abstractmethod
    async def readuntil(self, separator=b'\n', *, flush=True, max_count=False) -> memoryview:
        ...



def _kind_for_command(command):
    """Map a command instance to a kind string for save_scan_from_config().

    Uses class-name matching rather than isinstance() so we don't
    introduce a circular import on macros.raster / macros.vector.
    Returns None for commands whose output isn't a scan image.
    """
    name = type(command).__name__
    if name == "RasterScanCommand":
        return "raster"
    if name == "VectorScanCommand":
        return "vector"
    return None


def _scan_config_for_kind(connection_config, kind):
    """Pull the rasterScan / vectorScan dict out of the AutomationConfig.

    Mirrors the lookup pattern the unit tests already use:
        util.GetStateConfigByName(config, 'streamData')[Consts.ACTION_DATA]
            .get('rasterScan' | 'vectorScan')
    Returns None on any missing piece -- the saver treats None as opt-out.
    """
    if connection_config is None:
        return None
    try:
        import AutomationPy.buildingblocks.utils as util
        from AutomationPy.buildingblocks.definitions import Consts
    except ImportError:
        return None
    try:
        state_cfg = util.GetStateConfigByName(connection_config, Consts.STREAM_DATA)
        action    = state_cfg.get(Consts.ACTION_DATA, {}) or {}
    except Exception:
        return None
    return action.get("rasterScan" if kind == "raster" else "vectorScan")


def _vector_iter_points(command):
    """Best-effort recovery of the (x, y, dwell) iterator for a vector scan.

    VectorScanCommand stores its iterator on `_iter_points`; once
    `transfer()` has run, that generator is exhausted. If the user
    pre-processed the chunks (`_pre_process_chunks(...)`) we can't
    reconstruct the per-pixel coords from `_processed_points` (it only
    holds the raw command bytes). So we fall back to default_iter()
    if no usable iterator survived. For deterministic vector scans
    this happens to be correct; for custom iterators the scatter plot
    will be misaligned. Users who want exact custom-iterator display
    should pass display.enabled=true AND ensure their iterator can be
    re-instantiated, or call save_scan_from_config() explicitly.
    """
    try:
        from GlasgowDataIO.IobeamControl.macros.vector import default_iter
    except ImportError:
        return None
    return default_iter()


async def _auto_save_scan(command, chunks, connection_config):
    """Best-effort PNG save after transfer_multiple completes.

    Never raises; logs and returns on any error. Called from the
    successful exit path of transfer_multiple.
    """
    if not chunks:
        return

    kind = _kind_for_command(command)
    if kind is None:
        return

    scan_config = _scan_config_for_kind(connection_config, kind)
    if not scan_config:
        return

    display_cfg = scan_config.get("display") or {}
    if not display_cfg.get("enabled"):
        return

    try:
        from GlasgowDataIO.IobeamControl.macros.scan_display import save_scan_from_config
    except ImportError as exc:
        logger.warning(f"auto-save: scan_display unavailable: {exc}")
        return

    try:
        if kind == "raster":
            x_res = getattr(command._x_range, "count", None) if hasattr(command, "_x_range") else None
            y_res = getattr(command._y_range, "count", None) if hasattr(command, "_y_range") else None
            saved = save_scan_from_config(
                chunks, "raster", scan_config,
                x_res=x_res, y_res=y_res,
            )
        else:
            saved = save_scan_from_config(
                chunks, "vector", scan_config,
                iter_points=_vector_iter_points(command),
            )
        if saved:
            logger.info(f"auto-save: wrote {kind} scan to {saved}")
    except Exception as exc:
        logger.warning(f"auto-save: failed to save {kind} scan: {exc}")


class Connection(metaclass=ABCMeta):
    def __init__(self, config=None):
        self._logger = AutomationLog.GetLogger(config.LogName) if config is not None else logger.getChild("Connection")
        self._stream = None
        self._synchronized = False
        self._next_cookie = random.randrange(0, 0x10000, 2)
        self._config = config

    @property
    def connected(self):
        return self._stream is not None

    @property
    def synchronized(self):
        return self._synchronized

    @abstractmethod
    async def _connect(self):
        ...

    def _disconnect(self):
        if not self.connected:
            return
        self._stream = None
        self._synchronized = False

    async def _post_transfer_cleanup(self):
        """Hook called after every transfer*() call returns or raises.

        Subclasses with hardware state that must be cycled between transfers
        override this. The default is a no-op so MockConnection and any
        non-hardware backend stays clean.

        Implementations MUST be idempotent and tolerant of being called when
        the stream is already torn down -- they run in `finally` blocks.
        """
        return

    async def _synchronize(self):
        if not self.connected:
            await self._connect()
        if self.synchronized:
            self._logger.debug("already synced")
            return

        cookie, self._next_cookie = self._next_cookie, (self._next_cookie + 2) & 0xffff
        self._logger.debug(f'synchronizing with cookie {cookie:#06x}')

        cmd = bytearray()
        cmd.extend(bytes(SynchronizeCommand(raster=True, output=OutputMode.SixteenBit, cookie=cookie)))
        cmd.extend(bytes(FlushCommand()))
        await self._stream.write(cmd)
        await self._stream.flush()
        res = struct.pack(">HH", 0xffff, cookie)
        data = await self._stream.readuntil(res)
        if not bytes(data).endswith(res):
            self._logger.error(f"unexpected synchronization response: {data!r} (expected to end with {res!r})")
            raise TransferError("synchronization failed")

        self._synchronized = True
        self._logger.debug("synchronization complete")

    RELEASE_TIMEOUT_S = 5.0

    async def _release_external_control(self, command) -> bool | None:
        """Hand the beam back to the instrument after a scan.

        A scan command takes external control (scan-select and blank-enable
        relays) and leaves the beam blanked after its last pixel. Without this
        the FPGA keeps holding the instrument after USB is closed, until the
        next connection pulses the gateware reset.

        Sends Blank(on) -> ExternalCtrl(off) -> Synchronize. The gateware
        keeps the beam blanked for ext_switch_delay while the relays fall
        back, then releases the blank pins. Waiting for the FFFF+cookie
        reply proves the FPGA executed the release, and reading up to it
        drains any queued pixels so backpressure cannot stall the release.

        A successful profile frame can explicitly retain external control;
        its caller later invokes this release path when the full process ends.

        Never raises: it runs in `finally` paths, including after USB errors.
        """
        if not getattr(command, "_external_control", False):
            return
        if (getattr(command, "_preserve_beam_after_frame", False)
                and getattr(command, "_transfer_completed", False)
                and not getattr(getattr(command, "abort", None), "is_set", lambda: False)()):
            if hasattr(command, "_cookie"):
                expected = struct.pack(">HH", 0xffff, command._cookie ^ 0x8000)
                try:
                    if bytes(await asyncio.wait_for(self._stream.read(4), self.RELEASE_TIMEOUT_S)) != expected:
                        raise TransferError("Profile frame boundary mismatch")
                except BaseException:
                    command._transfer_completed = False
                    await self._release_external_control(command)
                    raise
            if getattr(command, "abort", None) and command.abort.is_set():
                command._transfer_completed = False
                return await self._release_external_control(command)
            self._keep_stream_open_after_transfer = True
            self._logger.info("keeping ion beam on between profile frames")
            return
        observe = getattr(command, "selector_observer", None)
        if observe:
            observe("release_pending", None)
        if not self.connected:
            if observe:
                observe("release_disconnected", None)
            self._logger.warning(
                "external control not released: connection already closed; "
                "the next connection's gateware reset will release it")
            return
        cookie, self._next_cookie = self._next_cookie, (self._next_cookie + 2) & 0xffff
        cmd = bytearray()
        cmd.extend(bytes(BlankCommand(enable=True, inline=False)))
        cmd.extend(bytes(ExternalCtrlCommand(enable=False)))
        cmd.extend(bytes(SynchronizeCommand(raster=True, output=OutputMode.SixteenBit, cookie=cookie)))
        cmd.extend(bytes(FlushCommand()))
        res = struct.pack(">HH", 0xffff, cookie)

        async def handshake():
            async def send_release():
                await self._stream.write(cmd)
                await self._stream.flush()

            sender = asyncio.create_task(send_release())
            reader = asyncio.create_task(self._stream.readuntil(res, flush=False))
            try:
                _, data = await asyncio.gather(sender, reader)
                return data
            finally:
                for task in (sender, reader):
                    if not task.done():
                        task.cancel()
                await asyncio.gather(sender, reader, return_exceptions=True)

        t_release = time.perf_counter()
        try:
            data = await asyncio.wait_for(handshake(), timeout=self.RELEASE_TIMEOUT_S)
        except asyncio.CancelledError:
            if observe:
                observe("release_cancelled", None)
            self._logger.warning(
                "external control release interrupted by cancellation; "
                "the next connection's gateware reset will release it")
            raise
        except Exception as exc:
            if observe:
                observe("release_failed", None)
            self._logger.warning(
                f"external control release failed ({type(exc).__name__}: {exc}) "
                f"after {time.perf_counter() - t_release:.3f}s; "
                "the next connection's gateware reset will release it")
            return
        if bytes(data).endswith(res):
            if observe:
                observe("release_acknowledged", False)
            self._logger.info("external control released to the instrument in %.3fs",
                              time.perf_counter() - t_release)
            return True
        else:
            if observe:
                observe("release_unconfirmed", None)
            self._logger.warning(
                f"external control release not confirmed: no reply cookie {cookie:#06x}")

    def _handle_incomplete_read(self, exc):
        self._disconnect()
        raise TransferError("connection closed") from exc

    def get_cookie(self):
        cookie, self._next_cookie = (self._next_cookie + 1) & 0xffff, (self._next_cookie + 2) & 0xffff
        self._logger.debug(f"allocating cookie {cookie:#06x}")
        return cookie

    async def transfer(self, command, **kwargs):
        self._logger.debug(f"transfer {command!r}")
        try:
            if not self.synchronized:
                await self._synchronize()
            return await command.transfer(self._stream, **kwargs)
        except asyncio.IncompleteReadError as e:
            self._handle_incomplete_read(e)
        finally:
            try:
                await self._release_external_control(command)
            finally:
                await self._post_transfer_cleanup()

    async def transfer_multiple(self, command, **kwargs):
        """Stream chunks from `command` and (best-effort) save a PNG.

        Auto-save behaviour:
          * Activates when self._config is an AutomationConfig that
            carries a `streamData.action.<rasterScan|vectorScan>.display`
            block with `enabled: true` and a non-empty `saveAs` path.
          * Path is expanded ($VARS + ~) by save_scan_from_config.
          * Save failure never breaks the scan; chunks are yielded to
            the caller exactly as before.
        """
        self._logger.debug(f"transfer multiple {command!r}")

        captured_chunks = []
        command_iter = None
        retain_chunks = not getattr(command, "continuous", False)
        completed = False

        try:
            if not self.synchronized:
                await self._synchronize()
            self._logger.debug(f"synchronize transfer_multiple")
            command_iter = command.transfer(self._stream, **kwargs)
            async for value in command_iter:
                if retain_chunks and value is not None:
                    captured_chunks.append(value)
                yield value
                self._logger.debug(f"yield transfer_multiple")
            completed = True
        except asyncio.IncompleteReadError as e:
            self._handle_incomplete_read(e)
        else:
            try:
                await _auto_save_scan(command, captured_chunks, self._config)
            except Exception as exc:
                self._logger.warning(f"auto-save unexpected failure: {exc}")
        finally:
            if getattr(command, "_preserve_beam_after_frame", False):
                command._transfer_completed = completed
            try:
                if command_iter is not None:
                    await command_iter.aclose()
            finally:
                try:
                    await self._release_external_control(command)
                finally:
                    await self._post_transfer_cleanup()

    async def transfer_raw(self, command, flush: bool = False, **kwargs):
        self._logger.debug(f"transfer {command!r}")
        try:
            await self._synchronize()
            await self._stream.write(bytes(command))
            await self._stream.flush()
        finally:
            await self._post_transfer_cleanup()

    async def transfer_bytes(self, data: bytes, flush: bool = False, **kwargs):
        try:
            if not self.synchronized:
                await self._synchronize()
            await self._stream.write(data)
            await self._stream.flush()
        finally:
            await self._post_transfer_cleanup()
