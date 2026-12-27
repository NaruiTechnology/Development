


import logging
import asyncio
import argparse
import struct
import random
import itertools
import math
from amaranth import *
from amaranth.lib import cdc, io
from amaranth.lib.crc.catalog import CRC16_CCITT_FALSE

from ... import *
from .mfm import *


class ShugartFloppyBus(Elaboratable):
    def __init__(self, ports):
        self.ports = ports

        self.redwc  = Signal()
        self.index  = Signal()
        self.drvs   = Signal(2)
        self.mote   = Signal(2)
        self.dir    = Signal()
        self.step   = Signal()
        self.wdata  = Signal()
        self.wgate  = Signal()
        self.trk00  = Signal()
        self.wpt    = Signal()
        self.rdata  = Signal()
        self.side1  = Signal()
        self.dskchg = Signal()

        self.index_e = Signal()
        self.rdata_e = Signal()

    def elaborate(self, platform):
        m = Module()

        m.submodules.redwc_buffer = redwc_buffer = io.Buffer("o", ~self.ports.redwc)
        m.d.comb += redwc_buffer.o.eq(self.redwc)
        m.submodules.motea_buffer = motea_buffer = io.Buffer("o", ~self.ports.motea)
        m.d.comb += motea_buffer.o.eq(self.mote[0])
        m.submodules.drvsb_buffer = drvsb_buffer = io.Buffer("o", ~self.ports.drvsb)
        m.d.comb += drvsb_buffer.o.eq(self.drvs[1])
        m.submodules.drvsa_buffer = drvsa_buffer = io.Buffer("o", ~self.ports.drvsa)
        m.d.comb += drvsa_buffer.o.eq(self.drvs[0])
        m.submodules.moteb_buffer = moteb_buffer = io.Buffer("o", ~self.ports.moteb)
        m.d.comb += moteb_buffer.o.eq(self.mote[1])
        m.submodules.dir_buffer = dir_buffer = io.Buffer("o", ~self.ports.dir)
        m.d.comb += dir_buffer.o.eq(self.dir)
        m.submodules.step_buffer = step_buffer = io.Buffer("o", ~self.ports.step)
        m.d.comb += step_buffer.o.eq(self.step)
        m.submodules.wdata_buffer = wdata_buffer = io.Buffer("o", ~self.ports.wdata)
        m.d.comb += wdata_buffer.o.eq(self.wdata)
        m.submodules.wgate_buffer = wgate_buffer = io.Buffer("o", ~self.ports.wgate)
        m.d.comb += wgate_buffer.o.eq(self.wgate)
        m.submodules.side1_buffer = side1_buffer = io.Buffer("o", ~self.ports.side1)
        m.d.comb += side1_buffer.o.eq(self.side1)
        m.submodules.index_buffer = index_buffer = io.Buffer("i", ~self.ports.index)
        m.submodules += cdc.FFSynchronizer(index_buffer.i, self.index),
        m.submodules.trk00_buffer = trk00_buffer = io.Buffer("i", ~self.ports.trk00)
        m.submodules += cdc.FFSynchronizer(trk00_buffer.i, self.trk00),
        m.submodules.wpt_buffer = wpt_buffer = io.Buffer("i", ~self.ports.wpt)
        m.submodules += cdc.FFSynchronizer(wpt_buffer.i, self.wpt),
        m.submodules.rdata_buffer = rdata_buffer = io.Buffer("i", ~self.ports.rdata)
        m.submodules += cdc.FFSynchronizer(rdata_buffer.i, self.rdata),
        m.submodules.dskchg_buffer = dskchg_buffer = io.Buffer("i", ~self.ports.dskchg)
        m.submodules += cdc.FFSynchronizer(dskchg_buffer.i, self.dskchg),

        index_r = Signal()
        m.d.sync += index_r.eq(self.index)
        m.d.comb += self.index_e.eq(index_r & ~self.index)

        rdata_r = Signal()
        m.d.sync += rdata_r.eq(self.rdata)
        m.d.comb += self.rdata_e.eq(~rdata_r & self.rdata)

        return m


CMD_SYNC  = 0x00
CMD_START = 0x01
CMD_STOP  = 0x02
CMD_TRK0  = 0x03
CMD_TRK   = 0x04
CMD_MEAS  = 0x05
CMD_READ_RAW = 0x06


class ShugartFloppySubtarget(Elaboratable):
    def __init__(self, ports, out_fifo, in_fifo, sys_freq):
        self.bus = ShugartFloppyBus(ports)
        self.out_fifo = out_fifo
        self.in_fifo = in_fifo
        self.sys_freq = sys_freq

    def elaborate(self, platform):
        m = Module()

        spin_up_cyc  = math.ceil(250e-3 * self.sys_freq)
        setup_cyc    = math.ceil(1e-6   * self.sys_freq)
        trk_step_cyc = math.ceil(7e-6   * self.sys_freq)
        trk_trk_cyc  = math.ceil(6e-3   * self.sys_freq)
        settle_cyc   = math.ceil(15e-3  * self.sys_freq)
        timer        = Signal(range(max(spin_up_cyc, setup_cyc, trk_step_cyc, trk_trk_cyc,
                                      settle_cyc)))
        m.submodules.bus = self.bus

        cmd     = Signal(8)

        cur_trk = Signal(range(80))
        tgt_trk = Signal.like(cur_trk)
        trk_len = Signal(24)

        cur_rot = Signal(range(16))
        tgt_rot = Signal.like(cur_rot)

        with m.FSM() as fsm:
            with m.State("RECV-COMMAND"):
                m.d.comb += self.in_fifo.flush.eq(1)
                with m.If(timer == 0):
                    with m.If(self.out_fifo.r_rdy):
                        m.d.comb += self.out_fifo.r_en.eq(1)
                        m.d.sync += cmd.eq(self.out_fifo.r_data)
                        m.next = "PARSE-COMMAND"
                with m.Else():
                    m.d.sync += timer.eq(timer - 1)

            with m.State("PARSE-COMMAND"):
                with m.Switch(cmd):
                    with m.Case(CMD_SYNC):
                        with m.If(self.in_fifo.w_rdy):
                            m.d.comb += self.in_fifo.w_en.eq(1)
                            m.next = "RECV-COMMAND"
                    with m.Case(CMD_START):
                        m.d.sync += [
                            self.bus.drvs.eq(0b11),
                            self.bus.mote.eq(0b11),
                            timer.eq(spin_up_cyc - 1),
                        ]
                        m.next = "RECV-COMMAND"
                    with m.Case(CMD_STOP):
                        m.d.sync += [
                            self.bus.drvs.eq(0),
                            self.bus.mote.eq(0),
                        ]
                        m.next = "RECV-COMMAND"
                    with m.Case(CMD_TRK0):
                        m.d.sync += [
                            self.bus.dir.eq(0),
                            timer.eq(setup_cyc - 1),
                        ]
                        m.next = "TRACK-STEP"
                    with m.Case(CMD_TRK):
                        with m.If(self.out_fifo.r_rdy):
                            m.d.comb += self.out_fifo.r_en.eq(1)
                            m.d.sync += [
                                tgt_trk.eq(self.out_fifo.r_data[1:]),
                                self.bus.dir.eq(self.out_fifo.r_data[1:] > cur_trk),
                                self.bus.side1.eq(self.out_fifo.r_data[0]),
                                timer.eq(setup_cyc - 1),
                            ]
                            m.next = "TRACK-STEP"
                    with m.Case(CMD_MEAS):
                        with m.If(self.bus.index_e):
                            m.d.sync += trk_len.eq(1)
                            m.next = "MEASURE"
                    with m.Case(CMD_READ_RAW):
                        with m.If(self.out_fifo.r_rdy):
                            m.d.comb += self.out_fifo.r_en.eq(1)
                            m.d.sync += [
                                cur_rot.eq(0),
                                tgt_rot.eq(self.out_fifo.r_data),
                            ]
                            m.next = "READ-RAW-SYNC"

            with m.State("TRACK-STEP"):
                with m.If(timer == 0):
                    with m.If((cmd == CMD_TRK0) & self.bus.trk00):
                        m.d.sync += [
                            cur_trk.eq(0),
                            timer.eq(settle_cyc - 1),
                        ]
                        m.next = "RECV-COMMAND"
                    with m.Elif((cmd == CMD_TRK) & (cur_trk == tgt_trk)):
                        m.d.sync += timer.eq(settle_cyc - 1)
                        m.next = "RECV-COMMAND"
                    with m.Else():
                        m.d.sync += [
                            cur_trk.eq(Mux(self.bus.dir, cur_trk + 1, cur_trk - 1)),
                            self.bus.step.eq(1),
                            timer.eq(trk_step_cyc - 1),
                        ]
                        m.next = "TRACK-HOLD"
                with m.Else():
                    m.d.sync += timer.eq(timer - 1)
            with m.State("TRACK-HOLD"):
                with m.If(timer == 0):
                    m.d.sync += [
                        self.bus.step.eq(0),
                        timer.eq(trk_trk_cyc - 1),
                    ]
                    m.next = "TRACK-STEP"
                with m.Else():
                    m.d.sync += timer.eq(timer - 1)

            with m.State("MEASURE"):
                with m.If(self.bus.index_e):
                    m.next = "MEASURE-SEND-0"
                with m.Else():
                    m.d.sync += trk_len.eq(trk_len + 1)
            for n in range(3):
                with m.State(f"MEASURE-SEND-{n}"):
                    with m.If(self.in_fifo.w_rdy):
                        m.d.comb += [
                            self.in_fifo.w_en.eq(1),
                            self.in_fifo.w_data.eq(trk_len[8 * n:]),
                        ]
                        if n < 2:
                            m.next = f"MEASURE-SEND-{n + 1}"
                        else:
                            m.next = "RECV-COMMAND"

            rdata_cyc = Signal(8)
            rdata_ovf = Signal()

            with m.State("READ-RAW-SYNC"):
                with m.If(self.bus.index_e):
                    m.d.sync += rdata_ovf.eq(0)
                    m.next = "READ-RAW-SEND-DATA"
            with m.State("READ-RAW-SEND-DATA"):
                with m.If(self.bus.index_e):
                    m.d.sync += cur_rot.eq(cur_rot + 1)
                    with m.If(cur_rot == tgt_rot):
                        m.next = "READ-RAW-SEND-TRAILER"
                m.d.sync += rdata_cyc.eq(Mux(self.bus.rdata_e, 0, rdata_cyc + 1))
                with m.If(self.bus.rdata_e | (rdata_cyc == 0xfd)):
                    m.d.comb += [
                        self.in_fifo.w_data.eq(rdata_cyc),
                        self.in_fifo.w_en.eq(1),
                    ]
                    with m.If(~self.in_fifo.w_rdy):
                        m.d.sync += rdata_ovf.eq(1)
                        m.next = "READ-RAW-SEND-TRAILER"
            with m.State("READ-RAW-SEND-TRAILER"):
                with m.If(self.in_fifo.w_rdy):
                    m.d.comb += [
                        self.in_fifo.w_data.eq(0xfe | rdata_ovf),
                        self.in_fifo.w_en.eq(1),
                    ]
                    m.next = "RECV-COMMAND"

        return m


class ShugartFloppyInterface:
    def __init__(self, interface, logger, sys_clk_freq):
        self.lower   = interface
        self._logger = logger
        self._level  = logging.DEBUG if self._logger.name == __name__ else logging.DEBUG
        self._sys_clk_freq = sys_clk_freq

    def _log(self, message, *args):
        self._logger.log(self._level, "Shugart Floppy: " + message, *args)

    async def _sync(self):
        await self.lower.write([CMD_SYNC])
        await self.lower.read(1)

    async def start(self):
        self._log("start")
        await self.lower.write([CMD_START, CMD_TRK0])
        await self._sync()

    async def stop(self):
        self._log("stop")
        await self.lower.write([CMD_STOP])
        await self._sync()

    async def seek_track(self, track):
        self._log("seek track=%d", track)
        await self.lower.write([CMD_TRK, track])
        await self._sync()

    async def measure_track(self):
        await self.lower.write([CMD_MEAS])
        result = await self.lower.read(3)
        cycles = result[0] | (result[1] << 8) | (result[2] << 16)
        self._log("measure track cycles=%d ms=%.3f rpm=%.3f",
                  cycles,
                  cycles / self._sys_clk_freq * 1e3,
                  self._sys_clk_freq / cycles * 60)
        return cycles

    async def read_track_raw(self, redundancy=1):
        self._log("read track raw")
        data  = []
        await self.lower.write([CMD_READ_RAW, redundancy])
        while True:
            packet = await self.lower.read()
            if packet[-1] == 0xff:
                raise GlasgowAppletError("FIFO overflow while reading track")
            elif packet[-1] == 0xfe:
                data.append(packet[:-1])
                return b"".join(data)
            else:
                data.append(packet)


class MemoryFloppyApplet(GlasgowApplet):
    preview = True
    logger = logging.getLogger(__name__)
    help = "read and write disks using IBM/Shugart floppy drives"
    description = """
    Read and write floppy disks using IBM/Shugart floppy drive interface. This is the interface
    used in common IBM/PC 5.25" and 3.5" floppy drives, as well as Amiga, various synthesizers,
    and so on.

    NOTE: Writes are not currently supported.

    The default applet pinout uses a sequential assignment of every pin except REDWC. This allows
    splitting the FDC ribbon cable such that two 20-pin IDC connectors may be crimped onto it
    for easy connection as follows:

    * Conductors 1-7 are unused (cut off the cable);
    * Conductors 8-23 are crimped to connect to pins 3-18 of connector A;
    * Conductors 24-34 are crimped to connect to pins 3-14 of connector B.

    If desired, conductors 2-3 may be crimped to connect to pins 15-16 of connector B to connect
    the REDWC pin as well.
    """
    required_revision = "C0"

    @classmethod
    def add_build_arguments(cls, parser, access):
        super().add_build_arguments(parser, access)

        access.add_pins_argument(parser, "index", default=True)
        access.add_pins_argument(parser, "motea", default=True)
        access.add_pins_argument(parser, "drvsb", default=True)
        access.add_pins_argument(parser, "drvsa", default=True)
        access.add_pins_argument(parser, "moteb", default=True)
        access.add_pins_argument(parser, "dir", default=True)
        access.add_pins_argument(parser, "step", default=True)
        access.add_pins_argument(parser, "wdata", default=True)
        access.add_pins_argument(parser, "wgate", default=True)
        access.add_pins_argument(parser, "trk00", default=True)
        access.add_pins_argument(parser, "wpt", default=True)
        access.add_pins_argument(parser, "rdata", default=True)
        access.add_pins_argument(parser, "side1", default=True)
        access.add_pins_argument(parser, "dskchg", default=True)
        access.add_pins_argument(parser, "redwc", default=True)

    def build(self, target, args):
        self.mux_interface = iface = target.multiplexer.claim_interface(self, args)
        self._sys_clk_freq = target.sys_clk_freq
        iface.add_subtarget(ShugartFloppySubtarget(
            ports=iface.get_port_group(
                index=args.index,
                motea=args.motea,
                drvsb=args.drvsb,
                drvsa=args.drvsa,
                moteb=args.moteb,
                dir=args.dir,
                step=args.step,
                wdata=args.wdata,
                wgate=args.wgate,
                trk00=args.trk00,
                wpt=args.wpt,
                rdata=args.rdata,
                side1=args.side1,
                dskchg=args.dskchg,
                redwc=args.redwc,
            ),
            out_fifo=iface.get_out_fifo(),
            in_fifo=iface.get_in_fifo(auto_flush=False),
            sys_freq=target.sys_clk_freq,
        ))

    @classmethod
    def add_run_arguments(cls, parser, access):
        super().add_run_arguments(parser, access)

        parser.add_argument(
            "--pulls", default=False, action="store_true",
            help="enable internal bus termination")

    async def run(self, device, args):
        pulls = set()
        if args.pulls:
            pulls = {args.index, args.trk00, args.wpt, args.rdata, args.dskchg}
        iface = await device.demultiplexer.claim_interface(self, self.mux_interface, args,
                                                           pull_high=pulls)
        return ShugartFloppyInterface(iface, self.logger, self._sys_clk_freq)

    @classmethod
    def add_interact_arguments(cls, parser):
        p_operation = parser.add_subparsers(dest="operation", metavar="OPERATION", required=True)

        p_read_raw = p_operation.add_parser(
            "read-raw", help="read raw track data")
        p_read_raw.add_argument(
            "-R", "--redundancy", metavar="N", type=int, default=1,
            help="read track N+1 times (i.e. with N redundant copies)")
        p_read_raw.add_argument(
            "file", metavar="RAW-FILE", type=argparse.FileType("wb"),
            help="write raw image to RAW-FILE")
        p_read_raw.add_argument(
            "first", metavar="FIRST", type=int,
            help="read from track FIRST")
        p_read_raw.add_argument(
            "last", metavar="LAST", type=int,
            help="read until track LAST (inclusive; 159 for most 3.5\" disks)")

    async def interact(self, device, args, floppy_iface):
        self.logger.info("starting up the drive")
        await floppy_iface.start()
        await floppy_iface.measure_track()

        try:
            if args.operation == "read-raw":
                for track in range(args.first, args.last + 1):
                    cylinder, head = track >> 1, track & 1
                    self.logger.info("reading C/H %d/%d", cylinder, head)

                    await floppy_iface.seek_track(track)
                    data = await floppy_iface.read_track_raw(redundancy=args.redundancy)
                    args.file.write(struct.pack(">LBB", len(data), cylinder, head))
                    args.file.write(data)
                    args.file.flush()

        finally:
            await floppy_iface.stop()

    @classmethod
    def tests(cls):
        from . import test
        return test.MemoryFloppyAppletTestCase


class MemoryFloppyAppletTool(GlasgowAppletTool, applet=MemoryFloppyApplet):
    help = "manipulate raw disk images captured from IBM/Shugart floppy drives"
    description = """
    Dissect raw disk images (i.e. RDATA samples) and extract MFM-encoded sectors into linear
    disk images.

    Any errors during extraction are logged, the linear image is filled and padded to
    the necessary geometry, and all areas that were not recovered from the raw image are filled
    with the following repeating byte patterns:

    * <FA11> for sectors completely missing from the raw image;
    * <DEAD> for sectors whose header was found but data was corrupted;
    * <BAAD> for sectors that were marked as "deleted" (i.e. bad blocks) in the raw image,
        and no decoding was attempted.

    ("Deleted" sectors are not currently recognized.)
    """

    _timebase = 1e6 / 48e6

    @classmethod
    def add_arguments(cls, parser):
        p_operation = parser.add_subparsers(dest="operation", metavar="OPERATION", required=True)

        cls._add_histogram_arguments(p_operation)
        cls._add_train_arguments(p_operation)
        cls._add_index_arguments(p_operation)
        cls._add_raw2img_arguments(p_operation)

    async def run(self, args):
        if args.operation == "histogram":
            self._run_histogram(args)
        if args.operation == "train":
            self._run_train(args)
        if args.operation == "index":
            self._run_index(args)
        if args.operation == "raw2img":
            self._run_raw2img(args)

    @classmethod
    def _add_histogram_arguments(self, p_operation):
        p_histogram = p_operation.add_parser(
            "histogram", help="plot distribution of transition periods")
        p_histogram.add_argument(
            "file", metavar="RAW-FILE", type=argparse.FileType("rb"),
            help="read raw disk image from RAW-FILE")
        p_histogram.add_argument(
            "cylinders", metavar="CYLINDER", type=int, nargs="*", default=[0, 1, 10, 30, 50, 70],
            help="plot data for each CYLINDER read by one head (deafult: %(default)s)")
        p_histogram.add_argument(
            "--head", metavar="HEAD", type=int, action="append",
            help="consider only head HEAD (one of: %(choices)s, default: all)")
        p_histogram.add_argument(
            "--range", metavar="MAX", type=int, default=10,
            help="consider only edges in [0, MAX] range, in microseconds")

    def _run_histogram(self, args):
        import numpy as np
        import matplotlib.pyplot as plt

        data = []
        labels = []
        for cylinder, head, bytestream in self.iter_tracks(args.file):
            if cylinder not in args.cylinders or args.head is not None and head not in args.head:
                continue
            self.logger.info("processing C/H %d/%d",
                             cylinder, head)

            mfm = SoftwareMFMDecoder(self.logger)
            data.append(np.array(list(mfm.edges(bytestream))) * self._timebase)
            labels.append(f"cylinder {cylinder}, head {head}")

        fig, ax = plt.subplots()
        fig.suptitle("Domain size histogram for {} (heads: {})"
                     .format(args.file.name,
                             ", ".join(str(h) for h in args.head) if args.head else "all"))
        ax.hist(data,
            bins     = [x * self._timebase for x in range(600)],
            label    = labels,
            alpha    = 0.5,
            histtype = "step")
        ax.set_xlabel("domain size (µs)")
        ax.set_ylabel("count")
        ax.set_yscale("log")
        ax.set_xlim(0, args.range)
        ax.grid()
        ax.legend()

        plt.show()

    @classmethod
    def _add_train_arguments(self, p_operation):
        p_train = p_operation.add_parser(
            "train", help="train PLL and collect statistics")
        p_train.add_argument(
            "--ui", metavar="PERIOD", type=float, required=True,
            help="set UI length to PERIOD, in microseconds")
        p_train.add_argument(
            "file", metavar="RAW-FILE", type=argparse.FileType("rb"),
            help="read raw disk image from RAW-FILE")
        p_train.add_argument(
            "track", metavar="TRACK", type=int,
            help="use track number TRACK")
        p_train.add_argument(
            "offset", metavar="OFFSET", type=int, nargs="?",
            help="skip first OFFSET data edges (default: don't skip)")
        p_train.add_argument(
            "limit", metavar="LIMIT", type=int, nargs="?",
            help="only consider first LIMIT data edges (default: consider all)")

    def _run_train(self, args):
        import numpy as np
        import matplotlib.pyplot as plt

        for cylinder, head, bytestream in self.iter_tracks(args.file):
            if (cylinder << 1) | head != args.track:
                continue
            self.logger.info("processing C/H %d/%d",
                             cylinder, head)

            if args.offset is not None or args.limit is not None:
                bytestream = bytestream[args.offset:args.offset + args.limit]
            mfm = SoftwareMFMDecoder(self.logger)

            bits    = list(mfm.bits(bytestream))
            edges   = list(mfm.edges(bytestream))
            domains = list(mfm.domains(bits))
            plldata = list(mfm.lock(bits, debug=True))

            ui_cycles = args.ui / self._timebase

            ui_time = 0
            ui_times, ui_lengths = [], []
            for edge in edges:
                ui_times.append(ui_time * self._timebase)
                ui_lengths.append(edge / ui_cycles)
                ui_time += edge

            fig, (ax1, ax2, ax3) = plt.subplots(3, 1, sharex=True)
            fig.suptitle("PLL debug output for {}, track {}, range {}+{}"
                         .format(args.file.name, args.track, args.offset or 0, len(bytestream)))
            times = np.arange(0, len(bits)) * self._timebase

            ax1.plot(times, np.array([x[1] / ui_cycles for x in plldata]),
                     color="green", label="NCO period", linewidth=1)
            ax1.axhline(y=ui_cycles * self._timebase,
                        color="gray")
            ax1.set_ylim(0)
            ax1.set_ylabel("UI")
            ax1.grid()
            ax1.legend(loc="upper right")

            ax2.plot(times, np.array([x[2] / ui_cycles for x in plldata]),
                     label="phase error", linewidth=1)
            ax2.set_ylim(-0.5, 0.5)
            ax2.set_yticks([-0.5 + 0.2 * x for x in range(6)])
            ax2.set_ylabel("UI")
            ax2.grid()
            ax2.legend(loc="upper right")

            ax3.plot(ui_times, ui_lengths, "+",
                     color="red", label="edge-to-edge time", linewidth=1)
            ax3.set_xlabel("us")
            ax3.set_ylim(1, 6)
            ax3.set_yticks(range(1, 7))
            ax3.set_ylabel("UI")
            ax3.grid()
            ax3.legend(loc="upper right")

            plt.show()

    @classmethod
    def _add_index_arguments(self, p_operation):
        p_index = p_operation.add_parser(
            "index", help="discover and verify raw disk image contents and MFM sectors")
        p_index.add_argument(
            "-n", "--no-decode", action="store_true", default=False,
            help="do not attempt to decode track data, just index tracks (much faster)")
        p_index.add_argument(
            "--ignore-data-crc", action="store_true", default=False,
            help="do not reject sector data with incorrect CRC")
        p_index.add_argument(
            "file", metavar="RAW-FILE", type=argparse.FileType("rb"),
            help="read raw disk image from RAW-FILE")

    def _run_index(self, args):
        for cylinder, head, bytestream in self.iter_tracks(args.file):
            self.logger.info("indexing C/H %d/%d: %d edges captured",
                             cylinder, head, len(bytestream))
            if args.no_decode:
                continue

            mfm        = SoftwareMFMDecoder(self.logger)
            symbstream = mfm.demodulate(mfm.lock(mfm.bits(bytestream)))
            for _ in self.iter_mfm_sectors(symbstream, verbose=True,
                    ignore_data_crc=args.ignore_data_crc):
                pass

    @classmethod
    def _add_raw2img_arguments(self, p_operation):
        p_raw2img = p_operation.add_parser(
            "raw2img", help="extract raw disk images into linear disk images")
        p_raw2img.add_argument(
            "--ignore-data-crc", action="store_true", default=False,
            help="do not reject sector data with incorrect CRC")
        p_raw2img.add_argument(
            "-s", "--sector-size", metavar="BYTES", type=int, default=512,
            help="amount of bytes per sector (~always the default: %(default)s)")
        p_raw2img.add_argument(
            "-t", "--sectors-per-track", metavar="COUNT", type=int, required=True,
            help="amount of sectors per track (9 for DD, 18 for HD, ...)")
        p_raw2img.add_argument(
            "raw_file", metavar="RAW-FILE", type=argparse.FileType("rb"),
            help="read raw disk image from RAW-FILE")
        p_raw2img.add_argument(
            "linear_file", metavar="LINEAR-FILE", type=argparse.FileType("wb"),
            help="write linear disk image to LINEAR-FILE")

    def _run_raw2img(self, args):
        image    = bytearray()
        next_lba = 0
        missing  = 0

        try:
            curr_lba = 0
            for cylinder, head, bytestream in self.iter_tracks(args.raw_file):
                self.logger.info("processing C/H %d/%d", cylinder, head)

                mfm        = SoftwareMFMDecoder(self.logger)
                symbstream = mfm.demodulate(mfm.lock(mfm.bits(bytestream)))

                sectors    = {}
                seen       = set()
                for (cyl, hd, sec), data in self.iter_mfm_sectors(symbstream,
                        ignore_data_crc=args.ignore_data_crc):
                    if sec not in range(1, 1 + args.sectors_per_track):
                        self.logger.error("sector at C/H/S %d/%d/%d overflows track geometry "
                                          "(%d sectors per track)",
                                          cyl, hd, sec, args.sectors_per_track)
                        continue

                    if sec in seen:
                        self.logger.debug("duplicate sector at C/H/S %d/%d/%d",
                                          cyl, hd, sec)
                        continue
                    else:
                        seen.add(sec)

                    lba = ((cyl << 1) + hd) * args.sectors_per_track + (sec - 1)
                    self.logger.info("  mapping C/H/S %d/%d/%d to LBA %d",
                                     cyl, hd, sec, lba)

                    if len(data) != args.sector_size:
                        self.logger.error("sector at LBA %d has size %d (%d expected)",
                                          lba, len(data), args.sector_size)
                    elif lba in sectors:
                        self.logger.error("duplicate sector at LBA %d",
                                          lba)
                    else:
                        sectors[lba] = data

                    if len(seen) == args.sectors_per_track:
                        self.logger.debug("found all sectors on this track")
                        break

                last_lba = curr_lba + args.sectors_per_track
                while curr_lba < last_lba:
                    if curr_lba in sectors:
                        args.linear_file.seek(curr_lba * args.sector_size)
                        args.linear_file.write(sectors[curr_lba])
                    else:
                        missing  += 1
                        args.linear_file.seek(curr_lba * args.sector_size)
                        args.linear_file.write(b"\x00\x00" * (args.sector_size // 2))
                        self.logger.error("sector at LBA %d missing",
                                          curr_lba)
                    curr_lba += 1
        finally:
            self.logger.info("%d/%d sectors missing", missing, last_lba)

    def iter_tracks(self, file):
        while True:
            header = file.read(struct.calcsize(">LBB"))
            if header == b"": break
            size, cylinder, head = struct.unpack(">LBB", header)
            yield cylinder, head, file.read(size)

    crc_mfm = staticmethod(CRC16_CCITT_FALSE(data_width=8).compute)

    def iter_mfm_sectors(self, symbstream, *, verbose=False, ignore_data_crc=False):
        state   = "IDLE"
        count   = 0
        data    = bytearray()
        header  = None
        size    = None
        for offset, (comma, symbol) in enumerate(symbstream):
            self.logger.info("state=%s sym=%s.%02X",
                              state, "K" if comma else "D", symbol)

            if comma and symbol == 0xA1:
                if state == "IDLE":
                    data.clear()
                    count  = 1
                    state  = "SYNC"
                elif state == "SYNC":
                    count += 1
                else:
                    self.logger.error("desync sym-off=%d state=%s sym=K.A1",
                                      offset, state)
                    data.clear()
                    count  = 1
                    state  = "SYNC"

                data.append(symbol)
                continue

            data.append(symbol)
            if state == "IDLE":
                continue
            elif state == "SYNC":
                if count < 3:
                    self.logger.warning("early data sym-off=%d sync-n=%d",
                                        offset, count)
                if symbol == 0xFE:
                    count = 4 + 2
                    state = "FORMAT"
                elif symbol == 0xFB:
                    if header is None:
                        self.logger.warning("spurious sector sym-off=%d",
                                            offset)
                    else:
                        count = size + 2
                        state = "SECTOR"
                else:
                    self.logger.warning("unknown mark sym-off=%d type=%02X",
                                        offset, symbol)
                    state = "IDLE"
                continue

            if state in ("FORMAT", "SECTOR"):
                count -= 1
                if count == 0 and self.crc_mfm(data) != 0:
                    if state == "SECTOR" and ignore_data_crc:
                        fail_crc = False
                    else:
                        fail_crc = True
                    self.logger.log(logging.ERROR if fail_crc else logging.WARN,
                                    "wrong checksum sym-off=%d state=%s type=%02X",
                                    offset, state, data[2])
                    if fail_crc:
                        state = "IDLE"
                        continue

            if count == 0 and state == "FORMAT":
                cyl, hd, sec, no = struct.unpack(">BBBB", data[4:-2])
                size = 1 << (7 + no)

                header = cyl, hd, sec
                self.logger.log(logging.INFO if verbose else logging.DEBUG,
                                "  header cyl=%2d hd=%d sec=%2d size=%d",
                                *header, size)

            if count == 0 and state == "SECTOR":
                yield (header, data[4:-2])

                header = None

            if count == 0:
                state = "IDLE"
