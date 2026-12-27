"""ROI DAC pitch and zoom: the arithmetic the scan chunks and the UI both rely on."""
from glasgow_service.roi_scaling import dac_pitch_codes, dac_step, roi_span, roi_zoom


def test_full_range_512_matches_firmware_step():
    assert dac_step(0, 16383, 512) == 32 * 256
    assert dac_pitch_codes(0, 16383, 512) == 32.0


def test_span_is_inclusive_and_order_independent():
    assert roi_span(10, 19) == 10
    assert roi_span(19, 10) == 10


def test_step_truncates_to_one_256th_of_a_code():
    assert dac_step(0, 999, 512) == 500
    assert dac_step(0, 999, 300) == 853
    assert dac_pitch_codes(0, 999, 300) == 853 / 256


def test_step_never_zero():
    assert dac_step(5, 5, 4096) == 1


def test_zoom_full_frame_is_one():
    assert roi_zoom(None) == 1.0
    assert roi_zoom((0, 16383, 0, 16383)) == 1.0


def test_zoom_grows_as_roi_shrinks():
    assert roi_zoom((0, 8191, 0, 8191)) == 2.0
    assert roi_zoom((0, 4095, 0, 4095)) == 4.0
    assert roi_zoom((0, 1023, 0, 1023)) == 16.0


def test_zoom_is_limited_by_the_longer_roi_side():
    assert roi_zoom((0, 16383, 0, 4095)) == 1.0
    assert roi_zoom((0, 8191, 0, 2047)) == 2.0
