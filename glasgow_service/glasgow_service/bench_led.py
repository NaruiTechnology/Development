"""Local, isolated C3 LED fixture. Never use the beam controller for this."""
import asyncio
import re
from contextlib import closing
from pathlib import Path

from amaranth import Elaboratable, Module, Signal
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
    if not ARM.is_file() or svc._config.IsProduction is not False:
        return None
    action = svc._action_defaults
    pins = action.get("beam", {}).get("ion", {}).get("pinout", {})
    if (action.get("simulation", {}).get("enabled") is not True
            or pins.get("scan_enable") != "A0,A1" or not svc._allow_external_takeover):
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
        # Linux may assign a new device number after reboot. Resolve only
        # this port, then FixtureDevice independently verifies the USB serial.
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

    def _enumerate_devices(self, context):
        # Never upload firmware or open other boards during automatic startup.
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
    def __init__(self, port, cycles=96_000_000):
        self.port = port
        self.cycles = cycles
        self.trigger = Signal()
        self.pads = Signal(2)

    def elaborate(self, platform):
        m = Module()
        m.submodules.driver = driver = io.Buffer("io", self.port)
        ticks = Signal(range(self.cycles + 1))
        previous = Signal()
        m.d.sync += [previous.eq(self.trigger), self.pads.eq(driver.i)]
        with m.If(self.trigger == 0):
            m.d.sync += ticks.eq(0)
        with m.Elif(~previous):
            m.d.sync += ticks.eq(self.cycles)
        with m.Elif(ticks.any()):
            m.d.sync += ticks.eq(ticks - 1)
        m.d.comb += [driver.oe.eq(1), driver.o.eq(ticks.any().replicate(2))]
        return m


def image():
    assembly = HardwareAssembly(revision="C3")
    assembly.use_voltage({"A": 3.3})
    leds = assembly.add_submodule(Indicators(assembly.add_port("A0,A1", name="indicators")))
    return assembly, assembly.add_rw_register(leds.trigger), assembly.add_ro_register(leds.pads)


async def run(svc, logger):
    try:
        target = armed(svc, logger)
        if not target:
            return
        serial, bus, address = target
        assembly, trigger, pads = image()
        await assembly.artifact().get_bitstream()
        with DeviceLock("isolated LED fixture"):
            device = FixtureDevice(serial, bus, address)
            try:
                usb = device.usb_handle.getDevice()
                if (usb.getBusNumber(), usb.getDeviceAddress()) != (bus, address):
                    raise RuntimeError("USB attachment changed; re-arm the isolated fixture")
                if armed(svc) != target:
                    return
                # Linux cannot select a configuration while interface 0 is claimed.
                device.usb_handle.releaseInterface(0)
                await assembly.start(device=device, reload_bitstream=True)
                try:
                    await trigger.set(0)
                    if await pads.get() != 0:
                        raise RuntimeError("expected A0/A1 low")
                    if not ion_selected(svc._action_defaults) or armed(svc) != target:
                        logger.info("[bench_led] ion disabled, FPGA A0=0 A1=0")
                        return
                    await trigger.set(1)
                    await asyncio.sleep(0.1)
                    if await pads.get() != 3 or "alert" in await device.status():
                        raise RuntimeError("A0/A1 readback or port alert")
                    logger.info("[bench_led] %s ion pulse FPGA A0=1 A1=1", serial)
                    await asyncio.sleep(2)
                    if await pads.get() != 0:
                        raise RuntimeError("FPGA pulse did not expire")
                    logger.info("[bench_led] pulse complete FPGA A0=0 A1=0")
                finally:
                    await trigger.set(0)
                    await assembly.stop()
            finally:
                device.close()
    except Exception:
        logger.exception("[bench_led] isolated indicators unavailable")
