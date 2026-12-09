"""Translation registration of full-field detector frames outside the milling ROI."""
from __future__ import annotations

import base64
import binascii
from dataclasses import dataclass
from typing import Literal

import numpy as np
from pydantic import BaseModel, Field, FiniteFloat, model_validator

REGISTRATION_RESOLUTIONS = (512, 1024)
# The padded ROI occupies at least 4 µm on both axes. A 2 µm shift can
# therefore span up to half the raster, plus room to fit the peak.
MAX_SEARCH_RADIUS = max(REGISTRATION_RESOLUTIONS) // 2 + 2


def _encoded_length(size: int) -> int:
    return 4 * ((size + 2) // 3)


MATCH_UPPER_PERCENT = 98
MATCH_LOWER_PERCENT = 75
# Require a distinct correlation peak before the snapshot qualifies as a
# reliable registration reference. Qualification compares the frame to itself.
MIN_UNIQUE_PEAK_MARGIN = 0.035


class MillingRegistrationRequest(BaseModel):
    resolution: int = Field(default=REGISTRATION_RESOLUTIONS[0], strict=True)
    reference: str = Field(max_length=_encoded_length(max(REGISTRATION_RESOLUTIONS) ** 2 * 2))
    current: str = Field(max_length=_encoded_length(max(REGISTRATION_RESOLUTIONS) ** 2 * 2))
    mask: str = Field(max_length=_encoded_length(max(REGISTRATION_RESOLUTIONS) ** 2))
    pitch_x: FiniteFloat = Field(gt=0, le=64)
    pitch_y: FiniteFloat = Field(gt=0, le=64)
    radius_x: int = Field(ge=3, le=MAX_SEARCH_RADIUS)
    radius_y: int = Field(ge=3, le=MAX_SEARCH_RADIUS)
    pass_index: int = Field(0, ge=0)
    allowed_axes: tuple[Literal["x", "y"], ...] | None = None

    @model_validator(mode="after")
    def _check_frame_sizes(self) -> MillingRegistrationRequest:
        if self.resolution not in REGISTRATION_RESOLUTIONS:
            raise ValueError("Unsupported registration resolution")
        pixels = self.resolution ** 2
        if len(self.reference) != _encoded_length(pixels * 2) or len(self.current) != _encoded_length(pixels * 2):
            raise ValueError("Detector image length does not match the registration resolution")
        if len(self.mask) != _encoded_length(pixels):
            raise ValueError("Mask length does not match the registration resolution")
        if max(self.radius_x, self.radius_y) > self.resolution // 2 + 2:
            raise ValueError("Search radius exceeds the limit for this registration resolution")
        return self


@dataclass(frozen=True)
class MillingMatch:
    offset: tuple[float, float] | None
    correlation: float | None
    threshold_percent: int | None
    retries: int
    reason: str
    peak_margin: float | None = None
    tracked_axes: tuple[str, ...] = ()


def _decode(encoded: str, resolution: int, dtype: str) -> np.ndarray:
    try:
        raw = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error) as exc:
        raise ValueError("Invalid detector image encoding") from exc
    if len(raw) != resolution ** 2 * np.dtype(dtype).itemsize:
        raise ValueError("Invalid detector image size")
    return np.frombuffer(raw, dtype=dtype).reshape(resolution, resolution)


def _peak_offset(left: float, middle: float, right: float) -> float:
    curvature = left - 2 * middle + right
    return float(np.clip(0.5 * (left - right) / curvature, -0.5, 0.5)) if curvature < 0 else 0.0


def _projected_match(reference: np.ndarray, current: np.ndarray, mask: np.ndarray,
                     radius: int, axis: int, selected_pixels: int) -> tuple[float, float, float] | None:
    counts = mask.sum(axis=axis).astype(np.float64)
    valid = counts > 0
    reference_profile = np.divide((reference * mask).sum(axis=axis), counts,
                                  out=np.zeros_like(counts), where=valid)
    current_profile = np.divide((current * mask).sum(axis=axis), counts,
                                out=np.zeros_like(counts), where=valid)
    scores = np.full(radius * 2 + 1, -1.0)
    for index, shift in enumerate(range(-radius, radius + 1)):
        start, end = max(0, -shift), min(len(counts), len(counts) - shift)
        ref_indices = np.arange(start, end)
        current_indices = ref_indices + shift
        weights = np.minimum(counts[ref_indices], counts[current_indices])
        usable = weights > 0
        if usable.sum() < 5 or weights[usable].sum() < selected_pixels * 0.35:
            continue
        weights = weights[usable]
        left = reference_profile[ref_indices[usable]].copy()
        right = current_profile[current_indices[usable]].copy()
        left -= np.average(left, weights=weights)
        right -= np.average(right, weights=weights)
        denominator = np.sqrt(np.dot(weights, left * left) * np.dot(weights, right * right))
        if denominator > 0:
            scores[index] = np.dot(weights, left * right) / denominator
    peak_index = int(scores.argmax())
    peak = float(scores[peak_index])
    if peak < MATCH_LOWER_PERCENT / 100 or peak_index in (0, len(scores) - 1):
        return None
    competitors = scores.copy()
    neighborhood = max(1, len(counts) // 256)
    competitors[max(0, peak_index - neighborhood):peak_index + neighborhood + 1] = -1
    margin = peak - float(competitors.max())
    if margin < MIN_UNIQUE_PEAK_MARGIN:
        return None
    shift = peak_index - radius
    offset = shift + _peak_offset(scores[peak_index - 1], peak, scores[peak_index + 1])
    return offset, peak, margin


def register_milling_frames(request: MillingRegistrationRequest) -> MillingMatch:
    """Return measured translation and confidence diagnostics for one full-field frame."""
    resolution = request.resolution
    reference = _decode(request.reference, resolution, "<u2").astype(np.float64)
    current = _decode(request.current, resolution, "<u2").astype(np.float64)
    mask = _decode(request.mask, resolution, "u1").astype(bool)
    selected_pixels = int(mask.sum())
    if selected_pixels < max(256, int(resolution ** 2 * 0.002)):
        return MillingMatch(None, None, None, 0, "insufficient_unmasked_area")

    rx, ry = request.radius_x, request.radius_y
    # Six zero-padded cross-correlations provide masked normalized correlation
    # at every integer shift without scaling with the area of each search window.
    edge = resolution * 2
    window = np.ix_(np.arange(-ry, ry + 1) % edge, np.arange(-rx, rx + 1) % edge)
    m = mask.astype(np.float64)
    rm, cm = reference * m, current * m

    def fft(value: np.ndarray) -> np.ndarray:
        return np.fft.rfft2(value, s=(edge, edge), axes=(0, 1))

    def corr(left: np.ndarray, right: np.ndarray) -> np.ndarray:
        spectrum = np.conj(left)
        spectrum *= right
        # Keep only the requested shifts, especially for 1024 px rasters.
        return np.fft.irfft2(spectrum, s=(edge, edge), axes=(0, 1))[window]

    fm = fft(m)
    frm = fft(rm)
    fcm = fft(cm)
    count = np.rint(corr(fm, fm))
    n = np.maximum(count, 1)
    sum_a = corr(frm, fm)
    sum_b = corr(fm, fcm)
    var_a = corr(fft(reference * rm), fm) - sum_a ** 2 / n
    var_b = corr(fm, fft(current * cm)) - sum_b ** 2 / n
    covariance = corr(frm, fcm) - sum_a * sum_b / n
    denominator = np.sqrt(np.maximum(0, var_a) * np.maximum(0, var_b))
    scores = np.full(count.shape, -1.0)
    # Manual reference selections intentionally cover a local image feature,
    # not a fifth of the full field. Keep enough selected pixels in common
    # in common and enforce a small absolute floor against tiny accidental masks.
    min_overlap = max(256, selected_pixels * 0.35)
    valid = (count >= min_overlap) & (denominator > 0)
    np.divide(covariance, denominator, out=scores, where=valid)
    np.clip(scores, -1, 1, out=scores)

    row, col = np.unravel_index(int(scores.argmax()), scores.shape)
    peak = float(scores[row, col])
    if request.allowed_axes in (None, ("x", "y")) and peak >= 0 and row not in (0, 2 * ry) and col not in (0, 2 * rx):
        competitors = scores.copy()
        neighborhood = resolution // 256
        competitors[max(0, row - neighborhood):row + neighborhood + 1,
                    max(0, col - neighborhood):col + neighborhood + 1] = -1
        peak_margin = peak - float(competitors.max())
        if peak_margin >= MIN_UNIQUE_PEAK_MARGIN:
            threshold = next((value for value in range(MATCH_UPPER_PERCENT, MATCH_LOWER_PERCENT - 1, -1)
                              if peak >= value / 100), None)
            if threshold is not None:
                retries = MATCH_UPPER_PERCENT - threshold
                dx = col - rx + _peak_offset(scores[row, col - 1], peak, scores[row, col + 1])
                dy = row - ry + _peak_offset(scores[row - 1, col], peak, scores[row + 1, col])
                return MillingMatch((dx * request.pitch_x, dy * request.pitch_y), peak, threshold, retries,
                                    "matched", peak_margin, ("x", "y"))

    allowed_axes = request.allowed_axes or ("x", "y")
    projected_x = _projected_match(reference, current, mask, rx, 0, selected_pixels) if "x" in allowed_axes else None
    projected_y = _projected_match(reference, current, mask, ry, 1, selected_pixels) if "y" in allowed_axes else None
    if projected_x is not None or projected_y is not None:
        dx = projected_x[0] * request.pitch_x if projected_x else 0.0
        dy = projected_y[0] * request.pitch_y if projected_y else 0.0
        accepted = [item for item in (projected_x, projected_y) if item is not None]
        fallback_peak = min(item[1] for item in accepted)
        threshold = next((value for value in range(MATCH_UPPER_PERCENT, MATCH_LOWER_PERCENT - 1, -1)
                          if fallback_peak >= value / 100), MATCH_LOWER_PERCENT)
        return MillingMatch((dx, dy), fallback_peak, threshold, MATCH_UPPER_PERCENT - threshold,
                            "matched_axis", min(item[2] for item in accepted),
                            tuple(axis for axis, item in (("x", projected_x), ("y", projected_y)) if item is not None))

    reason = "low_texture" if peak < 0 else "ambiguous_peak"
    return MillingMatch(None, peak if peak >= 0 else None, None, 0, reason)
