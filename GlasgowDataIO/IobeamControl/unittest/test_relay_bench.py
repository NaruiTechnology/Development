import unittest

from amaranth.lib import io
from amaranth.sim import Simulator

from GlasgowDataIO.IobeamControl.relayBench import RelayPulse


class RelayBenchTest(unittest.TestCase):
    def test_pair_times_out_and_can_be_cancelled(self):
        port = io.SimulationPort("o", 2)
        dut = RelayPulse(port, 4)
        sim = Simulator(dut)
        sim.add_clock(1 / 48e6)

        async def bench(ctx):
            self.assertEqual(ctx.get(port.o), 0)
            ctx.set(dut.trigger, 1)
            for expected in (3, 3, 3, 3, 0, 0, 0):
                await ctx.tick()
                self.assertEqual(ctx.get(port.o), expected)
            for trigger, expected in ((0, 0), (1, 3), (0, 0)):
                ctx.set(dut.trigger, trigger)
                await ctx.tick()
                self.assertEqual(ctx.get(port.o), expected)

        sim.add_testbench(bench)
        sim.run()
