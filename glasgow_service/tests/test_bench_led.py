from types import SimpleNamespace
import pytest
from amaranth.lib import io
from amaranth.sim import Simulator
from glasgow_service import bench_led as led


@pytest.mark.parametrize("production", [False, True])
@pytest.mark.parametrize("takeover", [False, True])
def test_isolated_session(tmp_path, monkeypatch, production, takeover):
    monkeypatch.setattr(led, "ARM", tmp_path / "arm")
    pins = {"scan_enable": "A0,A1"}
    action = {"simulation": {"enabled": True}, "beam": {"ion": {"pinout": pins}}}
    svc = SimpleNamespace(_config=SimpleNamespace(IsProduction=production),
                          _action_defaults=action, _allow_external_takeover=takeover)
    assert led.armed(svc) is None
    led.ARM.write_text("stale C3-test 1 4")
    assert led.armed(svc) is None
    led.ARM.write_text(led.BOOT.read_text().strip() + " C3-test 1 4")
    assert led.armed(svc) == ("C3-test", 1, 4)
    pins["scan_enable"] = "A4"
    assert led.armed(svc) is None
    pins["scan_enable"] = "A0,A1"
    action["simulation"]["enabled"] = False
    assert led.armed(svc) is None


def test_ion_selection():
    assert led.ion_selected({"enableIbeam": True, "enableEbeam": False})
    assert not led.ion_selected({"enableIbeam": False, "enableEbeam": True})
    assert not led.ion_selected({"enableIbeam": True, "enableEbeam": True})
    assert not led.ion_selected({})
    assert not led.ion_selected({"enableIbeam": "false"})


def test_single_pulse_timeout_and_release():
    port = io.SimulationPort("io", 2)
    dut = led.Indicators(port, cycles=3)
    sim = Simulator(dut)
    sim.add_clock(1 / 48e6)

    async def check(ctx):
        for trigger, expected in [(0, 0), (1, 3), (1, 3), (1, 3), (1, 0),
                                  (1, 0), (0, 0), (1, 3), (0, 0)]:
            ctx.set(dut.trigger, trigger)
            await ctx.tick()
            assert ctx.get(port.o) == expected
            assert ctx.get(port.oe) == 3
    sim.add_testbench(check)
    sim.run()


def test_persistent_fixture(tmp_path, monkeypatch):
    monkeypatch.setattr(led, "ARM", tmp_path / "arm")
    monkeypatch.setattr(led, "USB", tmp_path)
    monkeypatch.setattr(led, "BOOT", tmp_path / "boot")
    port = tmp_path / "1-2"
    port.mkdir()
    action = {"simulation": {"enabled": True},
              "beam": {"ion": {"pinout": {"scan_enable": "A0,A1"}}}}
    svc = SimpleNamespace(_config=SimpleNamespace(IsProduction=False),
                          _action_defaults=action, _allow_external_takeover=True)
    led.ARM.write_text("persistent C3-test 1-2")
    assert led.armed(svc) is None
    (port / "serial").write_text("C3-test\n")
    (port / "busnum").write_text("1")
    (port / "devnum").write_text("3")
    led.BOOT.write_text("first")
    assert led.armed(svc) == ("C3-test", 1, 3)
    led.BOOT.write_text("second")
    (port / "devnum").write_text("7")
    assert led.armed(svc) == ("C3-test", 1, 7)
    svc._allow_external_takeover = False
    assert led.armed(svc) == ("C3-test", 1, 7)
    svc._allow_external_takeover = True
    (port / "serial").write_text("C3-other")
    assert led.armed(svc) is None
    (port / "serial").write_text("C3-test")
    port.rename(tmp_path / "1-3")
    assert led.armed(svc) is None
    led.ARM.write_text("persistent C3-test ../1-3")
    assert led.armed(svc) is None


def test_auto_port_after_reboot(tmp_path, monkeypatch):
    monkeypatch.setattr(led, "ARM", tmp_path / "arm")
    monkeypatch.setattr(led, "USB", tmp_path)
    action = {"simulation": {"enabled": True},
              "beam": {"ion": {"pinout": {"scan_enable": "A0,A1"}}}}
    svc = SimpleNamespace(_config=SimpleNamespace(IsProduction=False),
                          _action_defaults=action, _allow_external_takeover=True)
    serial = "C3-20251207T145552Z"
    led.ARM.write_text(f"persistent {serial} auto")
    assert led.armed(svc) is None

    def attach(port, bus, address):
        path = tmp_path / port
        path.mkdir()
        for key, value in dict(idVendor="20b7", idProduct="9db1", serial=serial,
                               busnum=bus, devnum=address).items():
            (path / key).write_text(str(value))
        return path

    old = attach("1-2", 1, 4)
    assert led.armed(svc) == (serial, 1, 4)
    (old / "serial").write_text("C3-other")
    assert led.armed(svc) is None
    new = attach("2-3.1", 2, 8)
    assert led.armed(svc) == (serial, 2, 8)
    (old / "serial").write_text(serial)
    assert led.armed(svc) is None
    (old / "idProduct").write_text("0001")
    assert led.armed(svc) == (serial, 2, 8)
    (new / "devnum").unlink()
    assert led.armed(svc) is None
