"""Isolated revC3 bench only. No scan, blanker, DAC or beam controller."""
import argparse
import asyncio

from amaranth import Elaboratable, Module, Signal
from amaranth.lib import io

from .glasgowLib.glasgow.hardware.assembly import HardwareAssembly
from .glasgowLib.glasgow.hardware.device import GlasgowDevice


class RelayPulse(Elaboratable):
    def __init__(self, port, cycles):
        self.port = port
        self.cycles = cycles
        self.trigger = Signal()

    def elaborate(self, platform):
        m = Module()
        m.submodules.driver = driver = io.Buffer("o", self.port)
        remaining = Signal(range(self.cycles + 1))
        previous = Signal()
        m.d.sync += previous.eq(self.trigger)
        # A stalled host cannot extend a pulse by leaving trigger asserted.
        with m.If(~self.trigger):
            m.d.sync += remaining.eq(0)
        with m.Elif(~previous):
            m.d.sync += remaining.eq(self.cycles)
        with m.Elif(remaining != 0):
            m.d.sync += remaining.eq(remaining - 1)
        m.d.comb += driver.o.eq(remaining.any().replicate(2))
        return m


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--build-only", action="store_true")
    mode.add_argument("--isolated-c3", metavar="SERIAL",
                      help="Confirm bare board, all instrument cables removed, service idle")
    args = parser.parse_args()
    assembly = HardwareAssembly(revision="C3")
    assembly.use_voltage({"A": 3.3})
    port = assembly.add_port("A0,A1", name="relay")
    pulse = assembly.add_submodule(RelayPulse(port, 2 * 48_000_000))
    trigger = assembly.add_rw_register(pulse.trigger)
    bitstream = await assembly.artifact().get_bitstream()
    print(f"C3 bench image built ({len(bitstream)} bytes)")
    if args.build_only:
        return
    if not args.isolated_c3.startswith("C3-"):
        parser.error("requires a C3 serial number")
    device = GlasgowDevice(serial=args.isolated_c3)
    try:
        await assembly.start(device=device, reload_bitstream=True)
        try:
            await trigger.set(0)
            print("A0/A1 commanded LOW for 2 s", flush=True)
            await asyncio.sleep(2)
            await trigger.set(1)
            print("A0/A1 commanded HIGH for 2 s, then FPGA returns LOW", flush=True)
            await asyncio.sleep(3)
        finally:
            await trigger.set(0)
            await assembly.stop()
    finally:
        device.close()


if __name__ == "__main__":
    asyncio.run(main())
