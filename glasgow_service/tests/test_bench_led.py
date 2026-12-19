from types import SimpleNamespace
from amaranth.lib import io
from amaranth.sim import Simulator
from glasgow_service import bench_led as led


def test_isolated_session(tmp_path, monkeypatch):
    monkeypatch.setattr(led, "ARM", tmp_path / "arm")
    pins = {"scan_enable": "A0,A1"}
    action = {"simulation": {"enabled": True}, "beam": {"ion": {"pinout": pins}}}
    svc = SimpleNamespace(_config=SimpleNamespace(IsProduction=False),
                          _action_defaults=action, _allow_external_takeover=True)
    assert led.armed(svc) is None
    led.ARM.write_text("stale C3-test 1 4")
    assert led.armed(svc) is None
    led.ARM.write_text(led.BOOT.read_text().strip() + " C3-test 1 4")
    assert led.armed(svc) == ("C3-test", 1, 4)
    svc._config.IsProduction = True
    assert led.armed(svc) is None
    svc._config.IsProduction = False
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
