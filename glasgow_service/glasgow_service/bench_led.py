"""Local, isolated C3 LED fixture. Never use the beam controller for this."""
import logging
import re
from contextlib import AsyncExitStack, asynccontextmanager, closing
from pathlib import Path

import usb1

from amaranth import Cat, Const, Elaboratable, Module, Signal
from amaranth.lib import io

from GlasgowDataIO.IobeamControl.glasgowLib.glasgow.hardware.assembly import HardwareAssembly
from GlasgowDataIO.IobeamControl.glasgowLib.glasgow.hardware.device import (
    GlasgowDevice, VID_QIHW, PID_GLASGOW, COMPATIBLE_API_LEVELS,
)
from .device_lock import DeviceLock

ARM = Path.home() / ".config/iobeam/isolated-led-c3"
USB = Path("/sys/bus/usb/devices")
BOOT = Path("/proc/sys/kernel/random/boot_id")


def armed(svc, logger=None):
    if not ARM.is_file():
        return None
    action = svc._action_defaults
    pins = action.get("beam", {}).get("ion", {}).get("pinout", {})
    if (bool(getattr(svc._config, "IsProduction", True))
            or action.get("simulation", {}).get("enabled") is not True
            or pins.get("scan_enable") != "A0,A1"):
        return None
    fields = ARM.read_text().split()
    if len(fields) == 3 and fields[0] == "persistent":
        _, serial, port = fields
        if port == "auto" and re.fullmatch(r"C3-[0-9]{8}T[0-9]{6}Z", serial):
            matches = []
            for device in USB.iterdir():
                if not re.fullmatch(r"\d+-\d+(?:\.\d+)*", device.name):
                    continue
                try:
                    if (int((device / "idVendor").read_text(), 16) == VID_QIHW
                            and int((device / "idProduct").read_text(), 16) == PID_GLASGOW
                            and (device / "serial").read_text().strip() == serial):
                        matches.append(device)
                except (OSError, ValueError):
                    continue
            if len(matches) != 1:
                if logger:
                    logger.warning("[bench_led] %d USB matches for %s; check USB passthrough",
                                   len(matches), serial)
                return None
            port = matches[0].name
            if logger:
                logger.info("[bench_led] found %s on USB port %s", serial, port)
        if not serial.startswith("C3-") or not re.fullmatch(r"\d+-\d+(?:\.\d+)*", port):
            return None
        device = USB / port
        try:
            if (device / "serial").read_text().strip() != serial:
                return None
            return serial, int((device / "busnum").read_text()), int((device / "devnum").read_text())
        except (OSError, ValueError):
            return None
    if len(fields) == 4:
        boot, serial, bus, address = fields
        if (boot == BOOT.read_text().strip() and serial.startswith("C3-")
                and bus.isdecimal() and address.isdecimal()):
            return serial, int(bus), int(address)
    return None


def ion_selected(action):
    return action.get("enableIbeam") is True and action.get("enableEbeam", False) is False


class FixtureDevice(GlasgowDevice):
    def __init__(self, serial, bus, address):
        self.attachment = (bus, address)
        super().__init__(serial=serial)

    async def download_target(self, plan, *, reload=False):
        try:
            return await super().download_target(plan, reload=reload)
        except (usb1.USBErrorPipe, TimeoutError):
            # Only the isolated fixture is held here, before any stream starts.
            logging.getLogger("GlasgowService").warning(
                "Resetting stalled simulation LED fixture and retrying configuration")
            self.usb_handle.resetDevice()
            return await super().download_target(plan, reload=True)

    def _enumerate_devices(self, context):
        devices = {}
        for dev in context.getDeviceIterator(skip_on_error=True):
            if (dev.getVendorID(), dev.getProductID()) != (VID_QIHW, PID_GLASGOW):
                continue
            if (dev.getBusNumber(), dev.getDeviceAddress()) != self.attachment:
                continue
            version = dev.getbcdDevice()
            if version & 255 == 0x33 and version >> 8 in COMPATIBLE_API_LEVELS:
                with closing(dev.open()) as handle:
                    devices[handle.getSerialNumber()] = ("C3", dev)
        return devices


class Indicators(Elaboratable):
    def __init__(self, port, takeover):
        self.port = port
        self.takeover = takeover
        self.pads = Signal(2)

    def elaborate(self, platform):
        m = Module()
        m.submodules.driver = driver = io.Buffer("io", self.port)
        m.d.sync += self.pads.eq(driver.i)
        m.d.comb += [driver.oe.eq(1), driver.o.eq(3 if self.takeover else 0)]
        return m


class BlankIndicators(Elaboratable):
    def __init__(self, port, selected):
        self.port = port
        self.selected = selected
        self.active = Signal()

    def elaborate(self, platform):
        m = Module()
        m.submodules.driver = driver = io.Buffer("o", self.port)
        on = self.active & Const(int(self.selected), 1)
        m.d.comb += driver.o.eq(Cat(on, ~on, Const(int(self.selected), 1)))
        return m


def image(selected, takeover):
    assembly = HardwareAssembly(revision="C3")
    assembly.use_voltage({"A": 3.3})
    leds = assembly.add_submodule(Indicators(assembly.add_port("A0,A1", name="indicators"), takeover))
    blank = assembly.add_submodule(BlankIndicators(assembly.add_port("A2,A3,A4", name="blank"), selected))
    return (assembly,
            assembly.add_ro_register(leds.pads), assembly.add_rw_register(blank.active))


async def run(svc, logger):
    try:
        target = armed(svc, logger)
        if not target:
            return
        serial, bus, address = target
        assembly, pads, _ = image(ion_selected(svc._action_defaults), svc._allow_external_takeover)
        await assembly.artifact().get_bitstream()
        with DeviceLock("isolated LED fixture"):
            device = FixtureDevice(serial, bus, address)
            try:
                usb = device.usb_handle.getDevice()
                if (usb.getBusNumber(), usb.getDeviceAddress()) != (bus, address):
                    raise RuntimeError("USB attachment changed; re-arm the isolated fixture")
                if armed(svc) != target:
                    return
                device.usb_handle.releaseInterface(0)
                await assembly.start(device=device, reload_bitstream=True)
                try:
                    expected = 3 if svc._allow_external_takeover else 0
                    if await pads.get() != expected or "alert" in await device.status():
                        raise RuntimeError("A0/A1 readback or port alert")
                    logger.info("[bench_led] %s takeover pin readback=%d", serial, expected)
                finally:
                    await assembly.stop()
            finally:
                device.close()
    except Exception:
        logger.exception("[bench_led] isolated indicators unavailable")


@asynccontextmanager
async def _stream_indicator(svc, req):
    """Show simulated stream activity on the explicitly armed LED fixture."""
    target = armed(svc)
    if not target or not ion_selected(svc._action_defaults) or req.beam_type != "Ion":
        yield
        return
    with DeviceLock("simulated stream LED fixture"):
        assembly, _, active = image(True, svc._allow_external_takeover)
        with closing(FixtureDevice(*target)) as device:
            if armed(svc) != target:
                raise RuntimeError("Isolated LED fixture attachment changed")
            device.usb_handle.releaseInterface(0)
            await assembly.start(device=device)
            try:
                await active.set(1)
                yield
            finally:
                try:
                    await active.set(0)
                finally:
                    await assembly.stop()

@asynccontextmanager
async def stream_indicator(svc, req):
    """A display fixture failure must not interrupt the simulated data stream."""
    display = AsyncExitStack()
    logger = logging.getLogger("GlasgowService")
    try:
        await display.enter_async_context(_stream_indicator(svc, req))
    except Exception:
        logger.warning("Simulation LED fixture unavailable", exc_info=True)
    try:
        yield
    finally:
        try:
            await display.aclose()
        except Exception:
            logger.warning("Simulation LED fixture cleanup failed", exc_info=True)
