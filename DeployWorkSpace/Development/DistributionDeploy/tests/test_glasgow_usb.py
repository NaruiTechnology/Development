import asyncio
import json
from pathlib import Path
import sys
from unittest.mock import Mock

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from configureGlasgowUsb import configure
from workstates.setupGlasgow_state import setupGlasgow_state

DEFAULT_SERIAL = "C3-20250101T123456Z"


def usb_settings(path):
    try:
        actions = json.loads(path.read_text(encoding="utf-8")).get("Actions", [])
    except FileNotFoundError:
        actions = []
    return next((action["setupGlasgow"].get("actionData") or {}
                 for action in actions if "setupGlasgow" in action), {})


def resolve_serial(settings):
    return (settings.get("usbSerial") or "").strip() or DEFAULT_SERIAL


USB = usb_settings(ROOT / "Json" / "DistributionDeploy.json")
SERIAL = resolve_serial(USB)
VENDOR = (USB.get("idVendor") or "20b7").lower()
PRODUCT = (USB.get("idProduct") or "9db1").lower()
INFO = 'VMState="poweroff"\nxhci="on"\n'


@pytest.mark.parametrize("value", [None, "", "  ", " C3-20260101T010203Z "])
def test_optional_serial(tmp_path, value):
    path = tmp_path / "DistributionDeploy.json"
    assert resolve_serial(usb_settings(path)) == DEFAULT_SERIAL
    data = {} if value is None else {"usbSerial": value}
    path.write_text(json.dumps({"Actions": [{"setupGlasgow": {"actionData": data}}]}))
    expected = DEFAULT_SERIAL if value in (None, "", "  ") else "C3-20260101T010203Z"
    assert resolve_serial(usb_settings(path)) == expected


def test_host_add_and_update():
    run = Mock(return_value=INFO)
    name = configure("My VM", SERIAL, run)
    args = run.call_args.args
    assert args[:5] == ("usbfilter", "add", "0", "--target", "My VM")
    for key, value in (("--serialnumber", SERIAL), ("--vendorid", "20b7"),
                       ("--productid", "9db1"), ("--remote", "no")):
        assert args[args.index(key) + 1] == value
    run.return_value = INFO + f'USBFilterName1="Other"\nUSBFilterName2="{name}"\n'
    configure("My VM", SERIAL, run)
    assert run.call_args.args[:3] == ("usbfilter", "modify", "1")


@pytest.mark.parametrize("vm,serial,info", [
    ("global", SERIAL, INFO), ("VM", "*", INFO), ("VM", SERIAL, INFO.replace("on", "off")),
    ("VM", SERIAL, INFO.replace("poweroff", "running")),
    ("VM", SERIAL, INFO + f'USBFilterName1="Iobeam Glasgow {SERIAL}"\nUSBFilterName2="Iobeam Glasgow {SERIAL}"'),
])
def test_refuse_unsafe_filter(vm, serial, info):
    run = Mock(return_value=info)
    with pytest.raises(ValueError):
        configure(vm, serial, run)
    assert all(call.args[0] == "showvminfo" for call in run.call_args_list)


def test_guest_waits_for_configured_board(tmp_path, monkeypatch):
    state = Mock()
    monkeypatch.setenv("HOME", str(tmp_path))
    arm = tmp_path / ".config/iobeam/isolated-led-c3"
    arm.parent.mkdir(parents=True)
    arm.write_text(f"persistent {SERIAL} auto")
    usb = tmp_path / "usb"
    def device(port, serial):
        root = usb / port
        root.mkdir(parents=True)
        for key, value in (("idVendor", VENDOR), ("idProduct", PRODUCT), ("serial", serial)):
            (root / key).write_text(value)
    def check(wait, required):
        return asyncio.run(setupGlasgow_state._checkUsb(
            state, {"usbWaitSeconds": wait, "usbRequired": required,
                    "usbSerial": USB.get("usbSerial") or ""}, VENDOR, PRODUCT, usb))
    device("1-1", "unrelated")
    assert check(0, False)
    state.warn.assert_called_once()
    assert not check(0, True)
    async def attach(seconds):
        device("1-2", SERIAL)
    monkeypatch.setattr(asyncio, "sleep", attach)
    assert check(1, True)
    device("1-3", SERIAL)
    assert not check(0, True)


def test_install_configures_explicit_led_fixture(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    state = Mock()
    configure = setupGlasgow_state._configureLedFixture
    fixture = tmp_path / ".config/iobeam/isolated-led-c3"
    configure(state, {})
    assert not fixture.exists()
    for serial in ("", "*", "C3-invalid", SERIAL + "\nother"):
        with pytest.raises(ValueError):
            configure(state, {"isolatedLedFixture": True, "usbSerial": serial})
        assert not fixture.exists()
    config = {"isolatedLedFixture": True, "usbSerial": SERIAL}
    configure(state, config)
    assert fixture.read_text() == f"persistent {SERIAL} auto\n"
    assert fixture.stat().st_mode & 0o777 == 0o600
    configure(state, config)
    assert fixture.read_text() == f"persistent {SERIAL} auto\n"
