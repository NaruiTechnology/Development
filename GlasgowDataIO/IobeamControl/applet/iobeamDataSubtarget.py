"""
IobeamControl/applet/iobeamDataSubtarget.py
===========================================

The top-level Amaranth Elaboratable that ties everything together:

    parser  -> executor  -> serializer  -> in_fifo (USB host)
    out_fifo (USB host) -> parser
    executor.bus  <->  data pins         (when pin_config provides them)
    executor.bus  <->  control pins      (when pin_config provides them)
    executor.bus  <->  PipelinedLoopbackAdapter  (when loopback=True)
                            ^
                            |  loopback_value
                       FakeAdcSimulator  <- BusController latched DAC coords

What changed (vs. the previous version)
---------------------------------------
1. Resources come from `pin_config`. Physical scans validate the complete
   upstream OBI bus mapping before building; simulation may omit resources.
2. New `sim_image` / `sim_image_resolution` constructor params. When
   loopback=True AND sim_image is provided, FakeAdcSimulator drives the
   loopback adapter instead of the historical "DAC-loopback" debug path
   (which only echoed the X coordinate or the dwell time as a synthetic
   pixel and produced visually meaningless gradients).
3. Bus strobes are routed to physical pins ONLY for those names that
   appear in iobeam_resources. Strobes that aren't pinned still toggle
   internally - that's what FakeAdcSimulator and PipelinedLoopbackAdapter
   need them to do.
"""

from amaranth import *
from amaranth.build import *
from amaranth.lib import io, wiring
from amaranth.lib.wiring import flipped
from amaranth.hdl import Elaboratable, Module

from GlasgowDataIO.IobeamControl.commands.structs import (
    CmdType, BeamType, Transforms,
)
from GlasgowDataIO.IobeamControl.applet.commandParser    import CommandParser
from GlasgowDataIO.IobeamControl.applet.commandExecutor  import CommandExecutor
from GlasgowDataIO.IobeamControl.applet.imageSerializer  import ImageSerializer
from GlasgowDataIO.IobeamControl.applet.pipelinedLoopbackAdapter \
    import PipelinedLoopbackAdapter
from GlasgowDataIO.IobeamControl.applet.fakeAdcSimulator import FakeAdcSimulator
from GlasgowDataIO.IobeamControl.applet import (
    build_iobeam_resources, validate_obi_pin_config,
)


_BUS_STROBES = (
    "adc_clk",
    "adc_le_clk",
    "adc_oe",
    "dac_clk",
    "dac_x_le_clk",
    "dac_y_le_clk",
)


_ZERO_FILL = ("__iobeam_zero_fill_sentinel__",)


IN_FLUSH_IDLE_CYCLES = 1024


class IobeamDataSubtarget(Elaboratable):
    def __init__(self, *, ports, out_fifo, in_fifo, led=None, control=None,
                 data=None,
                 ext_switch_delay=0, transforms: Transforms = None,
                 allow_external_takeover=True,
                 benchmark_counters=None, loopback=False, out_only=False,
                 adc_half_period=3, adc_settle_cycles=1,
                 adc_latch_cycles=1,
                 bus_turnaround_cycles=0, dac_data_setup_cycles=1,
                 dac_latch_cycles=1,
                 generator_dac_limits=None,
                 pin_config=None,
                 sim_image=None,
                 sim_image_resolution=64,
                 **kwargs):
        super().__init__()
        self._addr_reset = kwargs.get("_addr_reset", None)
        self.bus_ownership_status = kwargs.get("bus_ownership_status", None)
        self.bus_ownership_clear = kwargs.get("bus_ownership_clear", None)
        self.power_good_status = kwargs.get("power_good_status", None)
        self.ports               = ports
        self.out_fifo            = out_fifo
        self.in_fifo             = in_fifo
        self.led                 = led
        self.control             = control
        self.data                = data
        self.ext_switch_delay    = ext_switch_delay
        self.allow_external_takeover = allow_external_takeover
        self.hold_ibeam_blank_enable = bool(kwargs.get("hold_ibeam_blank_enable", False))
        self.blank_when_released = bool(kwargs.get("blank_when_released", True))
        self.stall_blank_cycles  = int(kwargs.get("stall_blank_cycles", 0) or 0)
        self.transforms          = transforms
        self.loopback            = loopback
        self.out_only            = out_only
        self.adc_half_period     = adc_half_period
        self.adc_settle_cycles   = adc_settle_cycles
        self.adc_latch_cycles    = adc_latch_cycles
        self.bus_turnaround_cycles = bus_turnaround_cycles
        self.dac_data_setup_cycles = dac_data_setup_cycles
        self.dac_latch_cycles = dac_latch_cycles
        self.generator_dac_limits = generator_dac_limits
        self.pin_config          = pin_config or {}
        self.sim_image           = sim_image
        self.sim_image_resolution= sim_image_resolution

        if benchmark_counters is not None:
            self.benchmark = True
            (self.out_stall_events,
             self.out_stall_cycles,
             self.stall_count_reset) = benchmark_counters
        else:
            self.benchmark = False

    def elaborate(self, platform):
        m = Module()

        run_enable = Signal()
        if self._addr_reset is not None:
            m.d.comb += run_enable.eq(self._addr_reset)
        else:
            m.d.sync += run_enable.eq(1)

        m.submodules.parser     = parser     = CommandParser()
        m.submodules.executor   = executor   = CommandExecutor(
            out_only=self.out_only,
            adc_half_period=self.adc_half_period,
            adc_settle_cycles=self.adc_settle_cycles,
            adc_latch_cycles=self.adc_latch_cycles,
            bus_turnaround_cycles=self.bus_turnaround_cycles,
            dac_data_setup_cycles=self.dac_data_setup_cycles,
            dac_latch_cycles=self.dac_latch_cycles,
            generator_dac_limits=self.generator_dac_limits,
            ext_switch_delay=self.ext_switch_delay,
            transforms=self.transforms)
        m.submodules.serializer = serializer = ImageSerializer()

        wiring.connect(m, parser.cmd_stream, executor.cmd_stream)
        wiring.connect(m, executor.img_stream, serializer.img_stream)

        if self.bus_ownership_status is not None:
            ownership_now = Cat(
                executor.bus.adc_oe & ~executor.bus.data_oe,
                ~executor.bus.adc_oe & executor.bus.data_oe,
                executor.bus.adc_oe & executor.bus.data_oe,
                ~executor.bus.adc_oe & ~executor.bus.data_oe,
                Const(0, 4),
            )
            with m.If(self.bus_ownership_clear):
                m.d.sync += self.bus_ownership_status.eq(0)
            with m.Else():
                m.d.sync += self.bus_ownership_status.eq(
                    self.bus_ownership_status | ownership_now)

        m.d.comb += serializer.output_mode.eq(executor.output_mode)

        m.d.comb += [
            parser.usb_stream.payload.eq(self.out_fifo.r_data),
            parser.usb_stream.valid.eq(self.out_fifo.r_rdy),
            self.out_fifo.r_en.eq(parser.usb_stream.ready),
        ]

        m.d.comb += [
            self.in_fifo.w_data.eq(serializer.usb_stream.payload),
            self.in_fifo.w_en.eq(serializer.usb_stream.valid & run_enable),
            serializer.usb_stream.ready.eq(self.in_fifo.w_rdy & run_enable),
        ]

        if hasattr(self.in_fifo, "flush"):
            idle = Signal(range(IN_FLUSH_IDLE_CYCLES + 1))
            with m.If(self.in_fifo.w_en & self.in_fifo.w_rdy):
                m.d.sync += idle.eq(0)
            with m.Elif(idle != IN_FLUSH_IDLE_CYCLES):
                m.d.sync += idle.eq(idle + 1)
            m.d.comb += self.in_fifo.flush.eq(
                executor.flush | (idle == IN_FLUSH_IDLE_CYCLES))

        if not self.loopback:
            validate_obi_pin_config(self.pin_config)
        resources = build_iobeam_resources(self.pin_config)
        if resources and platform is not None:
            platform.add_resources(resources)

        def _has_resource(name):
            for r in resources:
                if r.name == name:
                    return True
            return False

        if platform is not None:
            self.led = platform.request("led", dir="-")
        else:
            self.led = io.SimulationPort("o", 1)

        m.submodules.led_buffer = led = io.Buffer("o", self.led)
        m.d.comb += led.o.eq(~serializer.usb_stream.ready)

        present_strobes = set()
        if platform is not None and _has_resource("control"):
            ctrl_res = next(r for r in resources if r.name == "control")
            ctrl_dirs = {sub.name: "-" for sub in ctrl_res.ios}
            self.control = platform.request("control", dir=ctrl_dirs)
            for sub in ctrl_res.ios:
                if hasattr(self.control, sub.name):
                    present_strobes.add(sub.name)
                    if sub.name in _BUS_STROBES:
                        buffer = io.Buffer("o", getattr(self.control, sub.name))
                        m.submodules[f"control_{sub.name}_buffer"] = buffer
                        m.d.comb += buffer.o.eq(getattr(executor.bus, sub.name))
                    elif sub.name == "power_good":
                        buffer = io.Buffer("i", self.control.power_good)
                        m.submodules.power_good_buffer = buffer
                        if self.power_good_status is not None:
                            from amaranth.lib.cdc import FFSynchronizer
                            pg = Signal()
                            m.submodules.power_good_sync = FFSynchronizer(buffer.i, pg)
                            m.d.comb += self.power_good_status.eq(Cat(pg, Const(1, 1)))

        data_buf = None
        if platform is not None and _has_resource("data"):
            self.data = platform.request("data", dir="-")
            m.submodules.data_buffer = data_buf = io.Buffer("io", self.data)
            m.d.comb += [
                data_buf.o.eq(executor.bus.data_o),
                data_buf.oe.eq(executor.bus.data_oe),
            ]

        if self.loopback:
            m.submodules.loopback_adapter = loopback_adapter = \
                PipelinedLoopbackAdapter(executor.adc_latency)
            wiring.connect(m, executor.bus, flipped(loopback_adapter.bus))

            if self.sim_image is _ZERO_FILL:
                m.d.comb += loopback_adapter.loopback_stream.eq(0)
            elif self.sim_image is not None:
                m.submodules.fake_adc = fake_adc = FakeAdcSimulator(
                    image_data=self.sim_image,
                    image_resolution=self.sim_image_resolution,
                )
                m.d.comb += [
                    fake_adc.dac_x_code.eq(executor.dac_x_code_transformed),
                    fake_adc.dac_y_code.eq(executor.dac_y_code_transformed),
                    loopback_adapter.loopback_stream.eq(fake_adc.loopback_value),
                ]
            else:
                loopback_dwell_time = Signal()
                m.d.sync += loopback_dwell_time.eq(
                    executor.cmd_stream.payload.type == CmdType.RasterPixel)
                with m.If(loopback_dwell_time):
                    m.d.comb += loopback_adapter.loopback_stream.eq(
                        executor.supersampler.dac_stream.payload.dwell_time)
                with m.Else():
                    m.d.comb += loopback_adapter.loopback_stream.eq(
                        executor.supersampler.super_dac_stream.payload.dac_x_code)
        elif data_buf is not None:
            m.d.comb += executor.bus.data_i.eq(Cat(data_buf.i, Const(0, 2)))
        else:
            m.d.comb += executor.bus.data_i.eq(0)

        def connect_pins(pin_name, signal):
            if hasattr(self.ports, pin_name):
                if self.ports[pin_name] is not None:
                    if not hasattr(m.submodules, f"{pin_name}_buffer"):
                        m.submodules[f"{pin_name}_buffer"] = \
                            io.Buffer("o", self.ports[pin_name])
                    pins = m.submodules[f"{pin_name}_buffer"].o
                    for pin in pins:
                        m.d.comb += pin.eq(Value.cast(signal)[0])

        external_enable = executor.ext_ctrl_enable if self.allow_external_takeover else 0
        connect_pins("ebeam_scan_enable",  int(self.allow_external_takeover))
        connect_pins("ibeam_scan_enable",  external_enable)
        connect_pins("ebeam_blank_enable", external_enable)
        connect_pins("ibeam_blank_enable", external_enable | int(self.hold_ibeam_blank_enable))

        stall_blank = Signal()
        if self.stall_blank_cycles > 0:
            stall_count = Signal(range(self.stall_blank_cycles + 1))
            holding = executor.ext_ctrl_enable[0] & executor.ext_ctrl_enabled[0]
            with m.If(~holding | executor.pixel_submitted):
                m.d.sync += [stall_count.eq(0), stall_blank.eq(0)]
            with m.Elif(stall_count == self.stall_blank_cycles):
                m.d.sync += stall_blank.eq(1)
            with m.Else():
                m.d.sync += stall_count.eq(stall_count + 1)
        self.stall_blank = stall_blank

        released_blank = int(self.blank_when_released)

        force_blank = Signal()
        if self.blank_when_released:
            m.d.comb += force_blank.eq(stall_blank | executor.ext_switching
                                       | ~executor.ext_ctrl_enable[0])
        else:
            m.d.comb += force_blank.eq(stall_blank)

        with m.If(executor.ext_ctrl_enabled == 0):
            connect_pins("ebeam_blank", released_blank)
            connect_pins("ibeam_blank", released_blank)
        with m.Elif(executor.beam_type == BeamType.NoBeam):
            connect_pins("ebeam_blank", 1)
            connect_pins("ibeam_blank", 1)
        with m.Elif(executor.beam_type == BeamType.Electron):
            connect_pins("ebeam_blank", executor.blank_enable | force_blank)
            connect_pins("ibeam_blank", 1)
        with m.Elif(executor.beam_type == BeamType.Ion):
            connect_pins("ibeam_blank", executor.blank_enable | force_blank)
            connect_pins("ebeam_blank", 1)

        if self.benchmark:
            m.d.comb += self.out_stall_cycles.eq(
                executor.supersampler.stall_cycles)
            m.d.comb += executor.supersampler.stall_count_reset.eq(
                self.stall_count_reset)
            out_stall_event = Signal()
            begin_write     = Signal()
            with m.If(self.stall_count_reset):
                m.d.sync += self.out_stall_events.eq(0)
                m.d.sync += out_stall_event.eq(0)
                m.d.sync += begin_write.eq(0)
            with m.Else():
                with m.If(self.out_fifo.r_rdy):
                    m.d.sync += begin_write.eq(1)
                with m.If(begin_write):
                    with m.If(~self.out_fifo.r_rdy):
                        with m.If(~out_stall_event):
                            m.d.sync += out_stall_event.eq(1)
                            with m.If(~(self.out_stall_events >= 65536)):
                                m.d.sync += self.out_stall_events.eq(
                                    self.out_stall_events + 1)
                    with m.Else():
                        m.d.sync += out_stall_event.eq(0)

        return m
