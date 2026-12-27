
from ..support.bitstruct import *


__all__ = [
    "DR_IDCODE",
]


DR_IDCODE = bitstruct("DR_IDCODE", 32, [
    ("present",  1),
    ("mfg_id",  11),
    ("part_id", 16),
    ("version",  4),
])
