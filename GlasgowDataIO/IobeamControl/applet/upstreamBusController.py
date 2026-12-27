"""OBI bus controller from commit 0f6e62c829dadbde17a8f9b8d27e1ab839c5ba2f.

Source: software/obi/applet/open_beam_interface/modules/bus_controller.py
Upstream license: 0BSD OR Apache-2.0.
The FSM sequence is unchanged; the skid FIFO reserves two extra slots for
in-flight samples under backpressure. Imports and the host stream layout
are adapted: this application keeps raw/right-aligned samples in a 16-bit
container (including full16 simulation), and does not expose unused adc_ovf.
Do not add diagnostic timing states here; busController.py owns that extension.
"""
from amaranth import *
from amaranth.lib import data, stream, wiring
from amaranth.lib.wiring import In, Out, flipped
from GlasgowDataIO.IobeamControl.commands.structs import Transforms
from . import SuperDACStream, BusSignature, BlankRequest
from .skidBuffer import SkidBuffer

class UpstreamBusController(wiring.Component):
    dac_stream: In(stream.Signature(SuperDACStream))

    adc_stream: Out(stream.Signature(data.StructLayout({
        "adc_code": 16,
        "last":     1,
    })))

    bus: Out(BusSignature)
    inline_blank: Out(BlankRequest)

    def __init__(self, *, adc_half_period: int, adc_latency: int, transforms: Transforms = Transforms(False,False,False)):
        assert (adc_half_period * 2) >= 6, "ADC period must be large enough for FSM latency"
        self.adc_half_period = adc_half_period
        self.adc_latency     = adc_latency
        self.transforms = transforms

        super().__init__()

        self.dac_x_code_transformed = Signal.like(self.dac_stream.payload.dac_x_code)
        self.dac_y_code_transformed = Signal.like(self.dac_stream.payload.dac_y_code)

    def elaborate(self, platform):
        m = Module()

        adc_cycles = Signal(range(self.adc_half_period))
        with m.If(adc_cycles == self.adc_half_period - 1):
            m.d.sync += adc_cycles.eq(0)
            m.d.sync += self.bus.adc_clk.eq(~self.bus.adc_clk)
        with m.Else():
            m.d.sync += adc_cycles.eq(adc_cycles + 1)
        m.d.comb += self.bus.dac_clk.eq(self.bus.adc_clk)


        accept_sample = Signal(self.adc_latency)
        last_sample = Signal(self.adc_latency)

        m.submodules.skid_buffer = skid_buffer = \
            SkidBuffer(self.adc_stream.payload.shape(), depth=self.adc_latency + 2)
        wiring.connect(m, flipped(self.adc_stream), skid_buffer.o)

        adc_stream_data = Signal.like(self.adc_stream.payload)
        m.d.comb += [
            adc_stream_data.last.eq(last_sample[self.adc_latency-1]),
            skid_buffer.i.payload.eq(adc_stream_data),
        ]

        dac_stream_data = Signal.like(self.dac_stream.payload)
        
        x = Signal.like(self.dac_x_code_transformed)
        y = Signal.like(self.dac_y_code_transformed)

        m.d.comb += adc_stream_data.adc_code.eq(self.bus.data_i)

        stalled = Signal()

        with m.FSM():
            with m.State("ADC_Wait"):
                with m.If(self.bus.adc_clk & (adc_cycles == 0)):
                    m.d.comb += self.bus.adc_le_clk.eq(1)
                    m.d.comb += self.bus.adc_oe.eq(1)
                    m.next = "ADC_Read"

            with m.State("ADC_Read"):
                m.d.comb += self.bus.adc_oe.eq(1)
                m.d.comb += skid_buffer.i.valid.eq(accept_sample[self.adc_latency-1])
                with m.If(self.dac_stream.valid & skid_buffer.i.ready):
                    m.d.comb += self.dac_stream.ready.eq(1)
                    m.d.sync += dac_stream_data.eq(self.dac_stream.payload)
                    if self.transforms.rotate90:
                        m.d.comb += x.eq(self.dac_stream.payload.dac_y_code)
                        m.d.comb += y.eq(self.dac_stream.payload.dac_x_code)
                    else:
                        m.d.comb += x.eq(self.dac_stream.payload.dac_x_code)
                        m.d.comb += y.eq(self.dac_stream.payload.dac_y_code)
                    
                    if self.transforms.xflip:
                        m.d.sync += self.dac_x_code_transformed.eq(16383-x)
                    else:
                        m.d.sync += self.dac_x_code_transformed.eq(x)

                    if self.transforms.yflip:
                        m.d.sync += self.dac_y_code_transformed.eq(16383-y)
                    else:
                        m.d.sync += self.dac_y_code_transformed.eq(y)

                    m.d.comb += self.inline_blank.eq(self.dac_stream.payload.blank)
                    m.d.sync += accept_sample.eq(Cat(1, accept_sample))
                    m.d.sync += last_sample.eq(Cat(self.dac_stream.payload.last, last_sample))
                with m.Else():
                    m.d.sync += accept_sample.eq(Cat(0, accept_sample))
                    m.d.sync += last_sample.eq(Cat(0, last_sample))
                m.next = "X_DAC_Write"

            with m.State("X_DAC_Write"):
                m.d.comb += [
                    self.bus.data_o.eq(self.dac_x_code_transformed),
                    self.bus.data_oe.eq(1),
                ]
                m.next = "X_DAC_Write_2"

            with m.State("X_DAC_Write_2"):
                m.d.comb += [
                    self.bus.data_o.eq(self.dac_x_code_transformed),
                    self.bus.data_oe.eq(1),
                    self.bus.dac_x_le_clk.eq(1),
                ]
                m.next = "Y_DAC_Write"

            with m.State("Y_DAC_Write"):
                m.d.comb += [
                    self.bus.data_o.eq(self.dac_y_code_transformed),
                    self.bus.data_oe.eq(1),
                ]
                m.next = "Y_DAC_Write_2"

            with m.State("Y_DAC_Write_2"):
                m.d.comb += [
                    self.bus.data_o.eq(self.dac_y_code_transformed),
                    self.bus.data_oe.eq(1),
                    self.bus.dac_y_le_clk.eq(1),
                ]
                m.next = "ADC_Wait"

        return m
