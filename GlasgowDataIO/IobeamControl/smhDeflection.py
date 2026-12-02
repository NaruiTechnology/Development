"""Calculate and qualify SMH electrode voltages."""

import argparse
import json
import math
from pathlib import Path
import re


CORRECTION_ROLES = {"clock", "data", "select", "update"}
GENERATOR_LIMIT_VOLTS = 200
SMH_RAIL_VOLTS = 150


def generator_dac_limits(settings):
    """Read inclusive code ranges measured at the SMH separator inputs."""
    if "generatorDacRanges" not in settings:
        return None
    ranges = settings["generatorDacRanges"]
    if not isinstance(ranges, dict) or set(ranges) != {"x", "y"}:
        raise ValueError("generatorDacRanges requires x and y code ranges")
    for axis in ("x", "y"):
        bounds = ranges[axis]
        if (not isinstance(bounds, (list, tuple)) or len(bounds) != 2
                or any(type(code) is not int for code in bounds)
                or not 0 <= bounds[0] < bounds[1] <= 0x3fff):
            raise ValueError(f"generatorDacRanges.{axis} requires two increasing 14-bit codes")
    return tuple(tuple(ranges[axis]) for axis in ("x", "y"))


def _finite_number(value):
    try:
        return type(value) in (int, float) and math.isfinite(value)
    except OverflowError:
        return False


def validate_voltage_envelope(settings, code_limits, *, required=False):
    """Check the worst simultaneous X/Y, positioning and stigmation settings."""
    if "voltageEnvelope" not in settings:
        if required:
            raise ValueError("physical SMH takeover requires calibrated smhDeflection.voltageEnvelope")
        return None
    envelope = settings["voltageEnvelope"]
    if not isinstance(envelope, dict):
        raise ValueError("smhDeflection.voltageEnvelope must be an object")
    if code_limits is None:
        raise ValueError("smhDeflection.voltageEnvelope requires generatorDacRanges")

    axes = envelope.get("generatorVoltsAtDacLimits")
    if not isinstance(axes, dict) or set(axes) != {"x", "y"}:
        raise ValueError("voltageEnvelope.generatorVoltsAtDacLimits requires x and y")
    for axis, endpoints in axes.items():
        if (not isinstance(endpoints, (tuple, list)) or len(endpoints) != 2
                or not all(_finite_number(v) and abs(v) <= GENERATOR_LIMIT_VOLTS for v in endpoints)
                or endpoints[0] == endpoints[1]):
            raise ValueError(
                f"voltageEnvelope.generatorVoltsAtDacLimits.{axis} requires two distinct "
                f"voltages within ±{GENERATOR_LIMIT_VOLTS} V in DAC code order")

    offsets = envelope.get("offsetLimitsVolts")
    if (not isinstance(offsets, dict) or set(offsets) != {"vox", "voy", "va", "vb"}
            or not all(_finite_number(v) and 0 <= v < SMH_RAIL_VOLTS for v in offsets.values())):
        raise ValueError("voltageEnvelope.offsetLimitsVolts requires nonnegative vox, voy, va "
                         f"and vb magnitudes below {SMH_RAIL_VOLTS} V")

    for key in ("masterPlateLimitVolts", "slavePlateLimitVolts"):
        limit = envelope.get(key)
        if not _finite_number(limit) or not 0 < limit < SMH_RAIL_VOLTS:
            raise ValueError(f"voltageEnvelope.{key} must be positive and below the "
                             f"{SMH_RAIL_VOLTS} V rail magnitude")
    k = envelope.get("slaveScale")
    if not _finite_number(k) or k == 0:
        raise ValueError("voltageEnvelope.slaveScale requires a finite nonzero signed scale")

    a = settings["mixCoefficient"]
    x = max(map(abs, axes["x"])) + offsets["vox"]
    y = max(map(abs, axes["y"])) + offsets["voy"]
    correction = max(offsets["va"], offsets["vb"])
    master = max(x + a * y, a * x + y) + correction
    for deflector, peak in (("master", master), ("slave", abs(k) * master)):
        limit = envelope[f"{deflector}PlateLimitVolts"]
        if peak > limit:
            raise ValueError(f"SMH {deflector} worst-case electrode voltage {peak:.3f} V "
                             f"exceeds its qualified {limit:g} V limit")
    return envelope


def validate_smh_config(settings, beam_pins=()):
    if not isinstance(settings, dict):
        raise ValueError("smhDeflection must be an object")
    coefficient = settings.get("mixCoefficient")
    if (isinstance(coefficient, bool) or not isinstance(coefficient, (int, float))
            or not 0 < coefficient < 1):
        raise ValueError("smhDeflection.mixCoefficient must be between 0 and 1")
    plan = settings.get("correctionDacPinPlan", {})
    if not isinstance(plan, dict) or (plan and set(plan) != CORRECTION_ROLES):
        raise ValueError("correctionDacPinPlan requires clock, data, select and update")
    allocated = set(beam_pins)
    for role, pin in plan.items():
        if not isinstance(pin, str) or not re.fullmatch(r"[AB][0-7]", pin):
            raise ValueError(f"correctionDacPinPlan.{role} requires a single A/B pin")
        if pin in allocated:
            raise ValueError(f"correctionDacPinPlan.{role} reuses pin {pin}")
        allocated.add(pin)
    return coefficient


def electrode_targets(vx, vy, *, vox=0, voy=0, va=0, vb=0, coefficient=0.414,
                      slave_scale=None):
    """Return opposite-pair components and plate voltages in electrode order 1–8."""
    if not 0 < coefficient < 1:
        raise ValueError("coefficient must be between 0 and 1")
    values = (vx, vy, vox, voy, va, vb)
    if not all(map(math.isfinite, values)) or (
        slave_scale is not None and not math.isfinite(slave_scale)
    ):
        raise ValueError("voltage inputs and slave scale must be finite")
    if max(abs(vx), abs(vy)) > GENERATOR_LIMIT_VOLTS:
        raise ValueError(f"Vx and Vy must be within ±{GENERATOR_LIMIT_VOLTS} V")
    x, y = vx + vox, vy + voy
    ax, ay = coefficient * x, coefficient * y
    halves = (-x + ay, -ax + y, ax + y, x + ay)
    averages = (va, vb, -va, -vb)
    master = tuple(m + h for m, h in zip(averages, halves)) + tuple(
        m - h for m, h in zip(averages, halves)
    )
    targets = {"master_volts": master, "pair_half_difference_volts": halves,
               "pair_average_volts": averages}
    if slave_scale is not None:
        targets["slave_volts"] = tuple(slave_scale * voltage for voltage in master)
    if not all(math.isfinite(value) for vector in targets.values() for value in vector):
        raise ValueError("calculated electrode targets exceed the numeric range")
    return targets


def compare_electrodes(targets, measured, tolerance):
    """Compare a measured electrode vector against one deflector's targets."""
    if len(targets) != 8 or len(measured) != 8 or not all(map(math.isfinite, measured)):
        raise ValueError("expected eight finite measured plate voltages in electrode order")
    if tolerance is None or not math.isfinite(tolerance) or tolerance < 0:
        raise ValueError("measurement comparison requires a nonnegative tolerance in volts")
    errors = [actual - target for target, actual in zip(targets, measured)]
    max_error = max(map(abs, errors))
    if not math.isfinite(max_error):
        raise ValueError("measurement errors exceed the numeric range")
    opposite = list(zip(errors[:4], errors[4:]))
    return {
        "electrode_error_volts": errors,
        "pair_half_difference_error_volts": [a / 2 - b / 2 for a, b in opposite],
        "pair_average_error_volts": [a / 2 + b / 2 for a, b in opposite],
        "max_absolute_error_volts": max_error,
        "within_tolerance": max_error <= tolerance,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path, help="Path to streamData.json")
    parser.add_argument("--vx", type=float, required=True)
    parser.add_argument("--vy", type=float, required=True)
    for name in ("vox", "voy", "va", "vb"):
        parser.add_argument(f"--{name}", type=float, default=0)
    parser.add_argument("--slave-scale", type=float, help="Measured signed scale k")
    parser.add_argument("--measured-master", nargs=8, type=float, metavar="V")
    parser.add_argument("--measured-slave", nargs=8, type=float, metavar="V")
    parser.add_argument("--tolerance", type=float, help="Allowed absolute error per plate in volts")
    args = parser.parse_args()
    try:
        config = json.loads(args.config.read_text(encoding="utf-8"))
        action = next(entry["streamData"]["actionData"] for entry in config["Actions"]
                      if "streamData" in entry)
        settings = action["smhDeflection"]
        coefficient = validate_smh_config(settings)
        envelope = validate_voltage_envelope(settings, generator_dac_limits(settings))
        slave_scale = args.slave_scale
        if envelope is not None:
            if slave_scale is not None and slave_scale != envelope["slaveScale"]:
                raise ValueError("--slave-scale disagrees with the qualified voltageEnvelope.slaveScale")
            slave_scale = envelope["slaveScale"]
            for axis, voltage in (("x", args.vx), ("y", args.vy)):
                low, high = sorted(envelope["generatorVoltsAtDacLimits"][axis])
                if not low <= voltage <= high:
                    raise ValueError(f"V{axis} is outside its qualified generator range "
                                     f"[{low:g}, {high:g}] V")
            for name, limit in envelope["offsetLimitsVolts"].items():
                if not abs(getattr(args, name)) <= limit:
                    raise ValueError(f"{name} is outside its qualified ±{limit:g} V budget")
        targets = electrode_targets(args.vx, args.vy, vox=args.vox, voy=args.voy,
                                    va=args.va, vb=args.vb, coefficient=coefficient,
                                    slave_scale=slave_scale)
        for deflector in ("master", "slave"):
            voltage = targets.get(f"{deflector}_volts")
            if voltage is None:
                continue
            limit = (envelope[f"{deflector}PlateLimitVolts"]
                     if envelope is not None else SMH_RAIL_VOLTS)
            peak = max(map(abs, voltage))
            if peak > limit:
                raise ValueError(f"SMH {deflector} target {peak:.3f} V exceeds "
                                 f"the {limit:g} V {'qualified limit' if envelope else 'rail magnitude'}")
        comparisons = {}
        for deflector, measured in (("master", args.measured_master), ("slave", args.measured_slave)):
            if measured is not None:
                if deflector == "slave" and slave_scale is None:
                    raise ValueError("--measured-slave requires a configured scale or --slave-scale")
                comparisons[deflector] = compare_electrodes(
                    targets[f"{deflector}_volts"], measured, args.tolerance)
        if comparisons:
            targets["measurements"] = comparisons
        elif args.tolerance is not None:
            raise ValueError("--tolerance requires measured plate voltages")
    except (OSError, ValueError, TypeError, KeyError, StopIteration) as error:
        parser.error(f"invalid SMH inputs or configuration ({error or 'missing streamData action'})")
    print(json.dumps(targets, indent=2, allow_nan=False))
    return int(any(not result["within_tolerance"] for result in comparisons.values()))


if __name__ == "__main__":
    raise SystemExit(main())
