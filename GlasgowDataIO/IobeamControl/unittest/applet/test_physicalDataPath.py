"""Exercise the real input-buffer branch through the scan USB FIFOs.

SimulationPort replaces electrical pads only; parser, executor, bus capture,
supersampler and serializer are the production modules, with loopback disabled.
"""
import unittest
from types import SimpleNamespace

from amaranth import Fragment, Signal
from amaranth.lib import io
from amaranth.sim import Simulator

from GlasgowDataIO.IobeamControl.applet.iobeamDataSubtarget import IobeamDataSubtarget
from GlasgowDataIO.IobeamControl.commands.low_level_commands import (
    SynchronizeCommand, VectorPixelCommand, RasterRegionCommand, RasterPixelCommand,
    RasterPixelRunCommand, FlushCommand,
)
from GlasgowDataIO.IobeamControl.commands.structs import DACCodeRange, OutputMode, Transforms
from GlasgowDataIO.IobeamControl.unittest.applet.test_obiPinMapping import pin_config


class PadPlatform:
    def add_resources(self, resources):
        self.ports = {"led": io.SimulationPort("o", 1)}
        for resource in resources:
            if resource.name == "data":
                self.ports["data"] = io.SimulationPort("io", 14)
            elif resource.name == "control":
                self.ports["control"] = SimpleNamespace(**{
                    sub.name: io.SimulationPort(sub.ios[0].dir, 1, invert=sub.ios[0].invert)
                    for sub in resource.ios
                })

    def request(self, name, *, dir):
        return self.ports[name]


class PhysicalDataPathTest(unittest.TestCase):
    def test_live_zoom_changes_physical_dac_latches_without_resynchronizing(self):
        tx = SimpleNamespace(r_data=Signal(8), r_rdy=Signal(), r_en=Signal())
        rx = SimpleNamespace(w_data=Signal(8), w_rdy=Signal(), w_en=Signal())
        platform = PadPlatform()
        dut = IobeamDataSubtarget(
            ports=SimpleNamespace(), out_fifo=tx, in_fifo=rx,
            pin_config=pin_config("streamData.json"),
            transforms=Transforms(False, False, False))
        sim = Simulator(Fragment.get(dut, platform))
        sim.add_clock(1 / 48_000_000)
        commands = [SynchronizeCommand(cookie=123, output=OutputMode.SixteenBit, raster=True)]
        expected = []
        for start, step in ((0, 16), (4096, 8), (0, 16)):
            commands += [
                RasterRegionCommand(DACCodeRange(start, 4, step * 256),
                                    DACCodeRange(start, 2, step * 256)),
                RasterPixelRunCommand(dwell_time=1, length=7), FlushCommand(),
            ]
            expected += [(start + x * step, start + y * step)
                         for y in range(2) for x in range(4)]
        wire = b"".join(bytes(command) for command in commands)

        async def bench(ctx):
            sent = 0
            observed = []
            x_code = 0
            previous_x = previous_y = 0
            control = platform.ports["control"]
            for tick in range(5000):
                ctx.set(tx.r_rdy, sent < len(wire) and tick % 5 != 0)
                ctx.set(tx.r_data, wire[sent] if sent < len(wire) else 0)
                ctx.set(rx.w_rdy, tick % 47 >= 18)
                ctx.set(platform.ports["data"].i, 0x1234)
                if ctx.get(tx.r_rdy) and ctx.get(tx.r_en):
                    sent += 1
                x_latch = ctx.get(control.dac_x_le_clk.o)
                y_latch = ctx.get(control.dac_y_le_clk.o)
                if x_latch and not previous_x:
                    x_code = ctx.get(platform.ports["data"].o)
                if y_latch and not previous_y:
                    position = (x_code, ctx.get(platform.ports["data"].o))
                    # The DAC bus repeats the last position during idle cycles.
                    if not observed or position != observed[-1]:
                        observed.append(position)
                previous_x, previous_y = x_latch, y_latch
                await ctx.tick()
            self.assertEqual(sent, len(wire))
            self.assertEqual(observed, expected)

        sim.add_testbench(bench)
        sim.run()

    def test_raw_samples_reach_usb_in_both_scan_modes_with_backpressure(self):
        for raster in (False, True):
            for mode in (OutputMode.SixteenBit, OutputMode.EightBit):
                for code in (0, 1, 0x1234, 0x3fff):
                    with self.subTest(raster=raster, mode=mode, code=code):
                        self.check_path(raster, mode, code)

    def test_stretched_timing_profile_reaches_usb_path(self):
        for raster in (False, True):
            with self.subTest(raster=raster):
                self.check_path(raster, OutputMode.SixteenBit, 0x1234,
                                adc_half_period=8, adc_settle_cycles=4,
                                adc_latch_cycles=4)

    def test_calibrated_ranges_bound_raster_and_vector_dac_writes(self):
        for raster in (False, True):
            for timing in ({}, {"adc_half_period": 8, "adc_settle_cycles": 4, "adc_latch_cycles": 4}):
                with self.subTest(raster=raster, timing=timing):
                    self.check_path(
                        raster, OutputMode.SixteenBit, 0x1234,
                        expected_dac=({1, 2}, {5} if raster else {5, 6}),
                        generator_dac_limits=((1, 2), (5, 6)),
                        transforms=Transforms(False, True, False),
                        **timing)

    def check_path(self, raster, mode, code, *, expected_dac=None, transforms=None, **timing):
        pins = pin_config("streamData.json")
        tx = SimpleNamespace(r_data=Signal(8), r_rdy=Signal(), r_en=Signal())
        rx = SimpleNamespace(w_data=Signal(8), w_rdy=Signal(), w_en=Signal())
        platform = PadPlatform()
        dut = IobeamDataSubtarget(ports=SimpleNamespace(), out_fifo=tx,
                                 in_fifo=rx, pin_config=pins,
                                 **timing,
                                 transforms=transforms or Transforms(False, False, False))
        sim = Simulator(Fragment.get(dut, platform))
        sim.add_clock(1 / 48_000_000)
        commands = [SynchronizeCommand(cookie=0x1234, output=mode, raster=raster)]
        if raster:
            commands.append(RasterRegionCommand(DACCodeRange(0, 4, 256), DACCodeRange(16383, 1, 256)))
            commands.extend(RasterPixelCommand(dwell_time=3) for _ in range(4))
        else:
            commands.extend(VectorPixelCommand(i, 16383 - 2 * i, 3) for i in range(4))
        command_bytes = b"".join(bytes(cmd) for cmd in commands)
        obi_code = code << 2
        expected = (b"\xff\xff\x12\x34" + obi_code.to_bytes(2, "big") * 4
                    if mode == OutputMode.SixteenBit else b"\xff\xff\x12\x34" + bytes([obi_code >> 8] * 4))

        async def bench(ctx):
            sent = 0
            received = bytearray()
            observed_adc_window = False
            x_codes, y_codes = set(), set()
            for tick in range(2500):
                ctx.set(tx.r_rdy, sent < len(command_bytes) and tick % 5 != 0)
                ctx.set(tx.r_data, command_bytes[sent] if sent < len(command_bytes) else 0)
                ctx.set(rx.w_rdy, tick % 11 >= 5)
                data = platform.ports["data"]
                control = platform.ports["control"]
                oe = control.adc_oe
                if expected_dac is not None:
                    if ctx.get(control.dac_x_le_clk.o):
                        x_codes.add(ctx.get(data.o))
                    if ctx.get(control.dac_y_le_clk.o):
                        y_codes.add(ctx.get(data.o))
                adc_owns_bus = ctx.get(oe.o) == 0
                if adc_owns_bus:
                    observed_adc_window = True
                    self.assertEqual(ctx.get(data.oe), 0)
                # Poison outside the actual active-low physical OE window.
                ctx.set(data.i, code if adc_owns_bus else code ^ 0x3fff)
                if ctx.get(tx.r_rdy) and ctx.get(tx.r_en):
                    sent += 1
                if ctx.get(rx.w_rdy) and ctx.get(rx.w_en):
                    received.append(ctx.get(rx.w_data))
                await ctx.tick()
            self.assertTrue(observed_adc_window)
            self.assertEqual(sent, len(command_bytes))
            self.assertEqual(bytes(received), expected)
            if expected_dac is not None:
                self.assertEqual((x_codes, y_codes), expected_dac)

        sim.add_testbench(bench)
        sim.run()
