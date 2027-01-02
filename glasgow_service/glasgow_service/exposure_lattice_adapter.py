"""Bridge between the API models (models.py) and the dependency-free lattice generator."""
from __future__ import annotations

from .exposure_lattice import Ellipse, Frame, Polygon, Rect, build_lattice


def shape_from_request(shape):
    kind = shape.kind
    if kind == "rect":
        x0, x1 = sorted((shape.x0, shape.x1))
        y0, y1 = sorted((shape.y0, shape.y1))
        return Rect(x0, x1, y0, y1)
    if kind == "ellipse":
        if (shape.inner_rx > 0) != (shape.inner_ry > 0):
            raise ValueError("ring needs both inner_rx and inner_ry")
        if shape.inner_rx >= shape.rx or shape.inner_ry >= shape.ry:
            raise ValueError("ring inner radii must be smaller than the outer radii")
        return Ellipse(shape.cx, shape.cy, shape.rx, shape.ry, shape.inner_rx, shape.inner_ry)
    if kind == "frame":
        return Frame(Polygon(tuple(map(tuple, shape.outer))), Polygon(tuple(map(tuple, shape.inner))))
    return Polygon(tuple((float(x), float(y)) for x, y in shape.points))


def _profile_blanking(req):
    """Map a nominal spot to the nearest actual raster sample before drift translation."""
    import base64
    from bisect import bisect_left
    from .roi_scaling import dac_step

    mask = req.profile_gray_mask
    roi, size = mask.roi, mask.resolution
    gray = base64.b64decode(mask.pixels, validate=True)
    low, high = req.gray_level_range
    skip = req.gray_level_skipped

    def indices(start, end):
        # Capture steps are UQ8.8. Midpoint ties go to the earlier pixel.
        step = dac_step(start, end, size)
        positions = [int(start) + ((i * step) >> 8) for i in range(size)]
        midpoints = [(a + b) // 2 for a, b in zip(positions, positions[1:])]
        return [bisect_left(midpoints, code) for code in range(int(start), int(end) + 1)]

    xs = indices(roi.x_start, roi.x_end)
    ys = indices(roi.y_start, roi.y_end)
    left, top = int(roi.x_start), int(roi.y_start)

    def blank(x, y):
        value = gray[ys[y - top] * size + xs[x - left]]
        return (low <= value <= high) == skip

    return blank


def lattice_stream(req):
    """(points_factory, pass_pixels) for a pattern=lattice request. The factory returns a fresh lazy iterator."""
    from .exposure_lattice import lattice_points, total_points
    spec = req.lattice
    shape = shape_from_request(spec.shape)
    lattice = build_lattice(shape, spec.pitch_x, spec.pitch_y, spec.axis)
    end = spec.cell_end if spec.cell_end is not None else lattice.nx * lattice.ny
    count = (end - spec.cell_start) * spec.passes if spec.cell_start or spec.cell_end is not None else total_points(shape, lattice, spec.passes)
    masked = _profile_blanking(req) if req.profile_gray_mask is not None else None

    def points():
        stream = lattice_points(shape, lattice, spec.dwell, spec.passes, spec.cell_start, spec.cell_end, spec.tile_dwell)
        dx, dy = spec.dac_offset
        if not (dx or dy or masked):
            yield from stream
            return
        for x, y, dwell, blank, pass_index in stream:
            # Preserve sample count/order and any blanks from the pattern.
            if masked and masked(x, y):
                blank = True
            yield x + dx, y + dy, dwell, blank, pass_index

    return points, max(1, count)
