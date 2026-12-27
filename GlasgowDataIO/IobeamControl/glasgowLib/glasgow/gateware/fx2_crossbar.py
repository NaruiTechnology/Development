
from amaranth import *
from amaranth.lib import wiring, stream, io
from amaranth.lib.wiring import In, Out, connect, flipped

from .stream import SkidBuffer


__all__ = ["FX2Crossbar"]


_PACKET_SIZE = 512


class _INFIFO(wiring.Component):
    """
    A FIFO with a sideband flag indicating whether the FIFO has enough data to read from it yet.
    This FIFO may be used for packetizing the data read from the FIFO when there is no particular
    framing available to optimize the packet boundaries.
    """

    w: In(stream.Signature(8))
    r: Out(stream.Signature(8))
    flush: In(1)

    queued:   Out(range(_PACKET_SIZE + 1))
    complete: Out(1)
    pending:  Out(1)
    flushed:  In(1)

    def elaborate(self, platform):
        m = Module()

        connect(m, flipped(self.r), flipped(self.w))

        pending = Signal()
        with m.If(self.flushed):
            m.d.sync += self.queued.eq(0)
            with m.If(self.queued < _PACKET_SIZE):
                m.d.sync += pending.eq(0)
        with m.Elif(self.r.valid & self.r.ready):
            m.d.sync += [
                self.queued.eq(self.queued + 1),
                pending.eq(1)
            ]

        m.d.comb += [
            self.complete.eq(self.queued >= _PACKET_SIZE),
            self.pending.eq(pending & self.flush),
        ]

        return m


class _OUTFIFO(wiring.Component):
    """
    A FIFO with a skid buffer in front of it. This FIFO may be fed from a pipeline that
    reacts to the ``w.ready`` flag with a latency up to the skid buffer depth, and writes
    will not be lost.

    Note that the ``w`` interface does not conform to the usual stream invariants as a result.
    """

    w: In(stream.Signature(8))
    r: Out(stream.Signature(8))

    def __init__(self, skid_depth):
        self._skid_depth = skid_depth

        super().__init__()

    def elaborate(self, platform):
        m = Module()

        m.submodules.skid = skid = SkidBuffer(shape=8, depth=self._skid_depth)
        connect(m, skid.i, flipped(self.w))
        connect(m, flipped(self.r), skid.o)

        return m


class _FX2Bus(wiring.Component):
    flag: Out(4)
    addr: In(2)
    data: In(io.Buffer.Signature("io", 8))
    sloe: In(1)
    slrd: In(1)
    slwr: In(1)
    pend: In(1)

    addr_p: Out(2)
    slrd_p: Out(1)

    nrdy_i: In(4)
    nrdy_o: Out(4)

    def __init__(self, pads):
        self.pads = pads

        super().__init__()

    def elaborate(self, platform):
        m = Module()

        m.submodules.fifoadr = fifoadr = io.FFBuffer("o", self.pads.fifoadr)
        m.submodules.sloe    = sloe    = io.FFBuffer("o", self.pads.sloe)
        m.submodules.slrd    = slrd    = io.FFBuffer("o", self.pads.slrd)
        m.submodules.slwr    = slwr    = io.FFBuffer("o", self.pads.slwr)
        m.submodules.pktend  = pktend  = io.FFBuffer("o", self.pads.pktend)
        m.submodules.fd      = fd      = io.DDRBuffer("io", self.pads.fd)
        m.submodules.flag    = flag    = io.DDRBuffer("i", self.pads.flag)
        m.d.comb += [
            fifoadr.o.eq(self.addr),
            sloe.o.eq(~self.sloe),
            slrd.o.eq(~self.slrd),
            slwr.o.eq(~self.slwr),
            pktend.o.eq(~self.pend),
            self.data.i.eq(fd.i[1]),
            fd.o[0].eq(self.data.o),
            fd.o[1].eq(self.data.o),
            fd.oe.eq(self.data.oe),
            self.flag.eq(flag.i[1]),
        ]

        addr_r = Signal.like(self.addr)
        slrd_r = Signal.like(self.slrd)
        nrdy_r = Signal.like(self.flag)
        m.d.sync += [
            addr_r.eq(self.addr),
            self.addr_p.eq(addr_r),
            slrd_r.eq(self.slrd),
            self.slrd_p.eq(slrd_r),
            nrdy_r.eq(self.nrdy_i),
            self.nrdy_o.eq(nrdy_r | self.nrdy_i),
        ]

        return m


class FX2Crossbar(wiring.Component):
    """FX2 bus to FIFO crossbar.

    The crossbar addresses four FX2 endpoints: two ``OUT`` followed by two ``IN``, in this order.
    On the FPGA side, it provides one stream per endpoint, instantiating only a minimal amount of
    logic necessary to coordinate the transfers. The FIFOs must be instantiated externally to
    the crossbar.
    """

    in_eps: Out(wiring.Signature({
        "data":  In(stream.Signature(8)),
        "flush": In(1),
        "reset": In(1, init=1),
    })).array(2)
    out_eps: Out(wiring.Signature({
        "data":  Out(stream.Signature(8)),
        "reset": In(1, init=1),
    })).array(2)

    def __init__(self, pads):
        self._pads = pads

        super().__init__()

    def elaborate(self, platform):
        m = Module()

        m.submodules.bus = bus = _FX2Bus(self._pads)

        in_fifos = Array([_INFIFO() for _ in self. in_eps])
        for idx, (in_fifo, in_ep) in enumerate(zip(in_fifos, self.in_eps)):
            m.submodules[ f"in_fifo_{idx}"] = ResetInserter(in_ep.reset)(in_fifo)
            connect(m, in_fifo.w, flipped(in_ep.data))
            m.d.comb += in_fifo.flush.eq(in_ep.flush)

        out_fifos = Array([_OUTFIFO(skid_depth=3) for _ in self.out_eps])
        for idx, (out_fifo, out_ep) in enumerate(zip(out_fifos, self.out_eps)):
            m.submodules[f"out_fifo_{idx}"] = ResetInserter(out_ep.reset)(out_fifo)
            connect(m, out_fifo.r, flipped(out_ep.data))

        rdy = Signal(4)
        m.d.comb += [
            rdy.eq(Cat([fifo.w.ready                for fifo in out_fifos] +
                       [fifo.r.valid | fifo.pending for fifo in  in_fifos]) &
                   bus.flag &
                   ~bus.nrdy_o),
        ]

        sel_flag     = bus.flag.bit_select(bus.addr, 1)
        sel_in_fifo  =  in_fifos[bus.addr  [0]]
        sel_out_fifo = out_fifos[bus.addr_p[0]]
        m.d.comb += [
            bus.data.o.eq(sel_in_fifo.r.payload),
            sel_out_fifo.w.payload.eq(bus.data.i),
        ]

        with m.If(bus.addr[1]):
            m.d.comb += [
                sel_in_fifo.r.ready.eq(bus.slwr),
                sel_in_fifo.flushed.eq(bus.pend),
                bus.nrdy_i.eq(Cat(C(0b00, 2), (bus.slwr | bus.pend) << bus.addr[0])),
            ]
        with m.Else():
            m.d.comb += [
                sel_out_fifo.w.valid.eq(bus.slrd_p & sel_flag),
            ]

        with m.FSM() as fsm:
            with m.State("SWITCH"):
                m.d.sync += [
                    bus.sloe.eq(0),
                    bus.data.oe.eq(0),
                ]
                cases = {}
                with m.Switch(Cat(rdy, bus.addr)):
                    for addr_v in range(2**len(bus.addr)):
                        for rdy_v in range(2**len(rdy)):
                            for offset in range(2**len(bus.addr)):
                                addr_n = (addr_v + offset) % 2**len(bus.addr)
                                if rdy_v & (1 << addr_n):
                                    break
                            else:
                                addr_n = (addr_v + 1) % 2**len(bus.addr)
                            with m.Case(rdy_v|(addr_v<<len(rdy))):
                                m.d.sync += bus.addr.eq(addr_n)
                with m.If(rdy):
                    m.next = "DRIVE"

            with m.State("DRIVE"):
                with m.If(bus.addr[1]):
                    m.d.sync += bus.data.oe.eq(1)
                with m.Else():
                    m.d.sync += bus.sloe.eq(1)
                m.next = "SETUP"

            with m.State("SETUP"):
                with m.If(bus.addr[1]):
                    m.next = "IN-XFER"
                with m.Else():
                    m.next = "OUT-XFER"

            with m.State("IN-XFER"):
                with m.If(~sel_in_fifo.complete & sel_in_fifo.r.valid):
                    m.d.comb += bus.slwr.eq(1)
                with m.Elif(sel_in_fifo.complete | sel_in_fifo.pending):
                    m.d.comb += bus.pend.eq(1)
                    m.next = "SWITCH"
                with m.Else():
                    m.next = "SWITCH"

            with m.State("OUT-XFER"):
                with m.If(sel_flag & sel_out_fifo.w.ready):
                    m.d.comb += bus.slrd.eq(1)
                with m.Else():
                    m.next = "SWITCH"

        return m
