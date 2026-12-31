"""Translate explicit instrument configuration to the vendored Glasgow API."""
import logging
import math

from .glasgowLib.glasgow.abstract import GlasgowPin
from .glasgowLib.glasgow.applet import PinArgument
from .commands.structs import Transforms
from .smhDeflection import generator_dac_limits, validate_smh_config, validate_voltage_envelope


BEAM_PORTS = tuple(f"{beam}_{role}" for beam in ("ebeam", "ibeam")
                   for role in ("scan_enable", "blank_enable", "blank"))


DEFAULT_STALL_BLANK_MS = 100
logger = logging.getLogger(__name__)


def is_production_config(config):
    """Read root IsProduction from either config objects or raw JSON mappings."""
    root_values = config if isinstance(config, dict) else getattr(config, "__dict__", {})
    return bool(getattr(config, "IsProduction", root_values.get("IsProduction", True)))


def external_takeover_config(config):
    """Use the explicit root switch, falling back for older configs."""
    root_values = config if isinstance(config, dict) else getattr(config, "__dict__", {})
    if "allowExternalTakeover" in root_values:
        value = root_values["allowExternalTakeover"]
        if not isinstance(value, bool):
            raise ValueError("allowExternalTakeover must be a boolean")
        return value
    return not is_production_config(config)


def smh_scan_dac_limits(config, action, beam_pins=(), warning_sink=None):
    """Resolve SMH DAC bounds; warn rather than gate physical scan takeover."""
    if "smhDeflection" not in action:
        return None
    settings = action["smhDeflection"]
    validate_smh_config(settings, beam_pins)
    has_physical_io = is_production_config(config) or bool(action.get("pins"))
    required = has_physical_io and external_takeover_config(config)

    def calibration_warning(message):
        logger.warning("SMH calibration warning: %s", message)
        if warning_sink is not None:
            warning_sink(f"SMH calibration: {message}")

    try:
        limits = generator_dac_limits(settings)
    except ValueError as error:
        if not required:
            raise
        limits = None
        calibration_warning(f"{error}; continuing without DAC clamps")

    if required and limits is None and "generatorDacRanges" not in settings:
        calibration_warning("generatorDacRanges is unset; continuing without DAC clamps")

    try:
        validate_voltage_envelope(settings, limits, required=False)
    except ValueError as error:
        if not required:
            raise
        calibration_warning(f"{error}; scan and milling are allowed")
    else:
        if required and "voltageEnvelope" not in settings:
            calibration_warning("voltageEnvelope is unset; scan and milling are allowed")
    return limits


def configure_scan_args(config, action, args):
    """Resolve pin roles, transforms and timing once, before building hardware.

    Read beam pin roles, transforms and timing from JSON actionData. CLI pin
    lists remain supported. Modern A/B pins are translated to indices relative
    to port_spec for the legacy multiplexer and configurable-pull API.
    """
    instrument = action

    modern = {}
    for beam, local in (("electron", "ebeam"), ("ion", "ibeam")):
        pinout = instrument.get("beam", {}).get(beam, {}).get("pinout", {})
        unknown = set(pinout) - {"scan_enable", "blank_enable", "blank"}
        if unknown:
            raise ValueError(f"unknown {beam} pin roles: {sorted(unknown)}")
        for role, spec in pinout.items():
            if not isinstance(spec, str):
                raise ValueError(f"{beam}.{role}: use explicit A/B pin strings, e.g. A2#,A3")
            modern[f"{local}_{role}"] = list(GlasgowPin.parse(spec))

    claimed_ports = {str(pin.port) for pins in modern.values() for pin in pins}
    is_production = is_production_config(config)
    if is_production and action.get("pins"):
        claimed_ports.update(("A", "B"))
    port_spec = "".join(sorted(claimed_ports))
    seen = set()
    for name, pins in modern.items():
        if not 1 <= len(pins) <= 2:
            raise ValueError(f"{name} requires one or two pins")
        for pin in pins:
            key = (pin.port, pin.number)
            if not 0 <= pin.number <= 7 or key in seen:
                raise ValueError(f"invalid or duplicate beam pin: {pin}")
            seen.add(key)
        setattr(args, name, [PinArgument(port_spec.index(str(p.port)) * 8 + p.number,
                                        invert=p.invert) for p in pins])
    smh = action.get("smhDeflection")
    args.allow_external_takeover = external_takeover_config(config)
    hold_ibeam_blank_enable = instrument.get("enableIbeam", True)
    if not isinstance(hold_ibeam_blank_enable, bool):
        raise ValueError("enableIbeam must be a boolean")
    args.hold_ibeam_blank_enable = hold_ibeam_blank_enable
    args.generator_dac_limits = smh_scan_dac_limits(
        config, action, (f"{port}{number}" for port, number in seen))
    if modern:
        args.port_spec = port_spec
    else:
        args.port_spec = getattr(args, "port_spec", "")
    for name in BEAM_PORTS:
        if not hasattr(args, name):
            setattr(args, name, None)

    transforms = instrument.get("transforms", {})
    for name in ("xflip", "yflip", "rotate90"):
        value = transforms.get(name, getattr(args, name, False))
        if not isinstance(value, bool):
            raise ValueError(f"{name} must be boolean")
        setattr(args, name, value)
    args.transforms = Transforms(args.xflip, args.yflip, args.rotate90)
    delay = float(instrument.get("timings", {}).get(
        "ext_switch_delay_ms", getattr(args, "ext_switch_delay", 0)))
    if not math.isfinite(delay) or not 0 <= delay * 48000 < 2**24:
        raise ValueError("external switch delay must fit the 24-bit 48 MHz counter")
    args.ext_switch_delay_cycles = round(delay * 48000)
    args.beam_pull_low = []
    args.beam_pull_high = []
    for name in BEAM_PORTS:
        pulls = args.beam_pull_low if smh is not None and name.endswith("_enable") \
            else args.beam_pull_high
        pulls.extend(getattr(args, name) or [])
    safety = instrument.get("safety", {})
    if safety is None:
        safety = {}
    if not isinstance(safety, dict):
        raise ValueError("safety must be an object")
    released = safety.get("blank_when_released", True)
    if not isinstance(released, bool):
        raise ValueError("safety.blank_when_released must be boolean")
    args.blank_when_released = released
    stall_ms = safety.get("stall_blank_ms", DEFAULT_STALL_BLANK_MS)
    if isinstance(stall_ms, bool) or not isinstance(stall_ms, (int, float)) \
            or not math.isfinite(stall_ms) or not 0 <= stall_ms <= 10_000:
        raise ValueError("safety.stall_blank_ms must be between 0 (off) and 10000")
    args.stall_blank_cycles = round(stall_ms * 48000)
    voltage = float(action.get("voltage", getattr(args, "voltage", 3.3)))
    if not math.isfinite(voltage) or not 1.8 <= voltage <= 5.0:
        raise ValueError("Glasgow I/O voltage must be between 1.8 and 5.0 V")
    args.voltage = voltage if args.port_spec else None
    return args
