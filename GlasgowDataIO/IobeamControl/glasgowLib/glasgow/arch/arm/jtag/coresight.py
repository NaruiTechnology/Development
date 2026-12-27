
from enum import IntEnum

from ...support.bits import *
from ...support.bitstruct import *


__all__ = [
    "IR_ABORT", "IR_DPACC", "IR_APACC", "IR_IDCODE", "IR_BYPASS",
    "DR_xPACC_capture", "DR_xPACC_update", "DR_xPACC_ACK", "DR_ABORT",
]



IR_ABORT    = bits("1000")
IR_DPACC    = bits("1010")
IR_APACC    = bits("1011")
IR_IDCODE   = bits("1110")
IR_BYPASS   = bits("1111")



DR_xPACC_capture = bitstruct("DR_xPACC", 35, [
    ("ACK",         3),
    ("ReadResult", 32),
])

DR_xPACC_update = bitstruct("DR_xPACC", 35, [
    ("RnW",         1),
    ("A",           2),
    ("DATAIN",     32),
])


class DR_xPACC_ACK(IntEnum):
    OK_FAULT = 0b010
    WAIT     = 0b001



DR_ABORT = bitstruct("DR_ABORT", 35, [
    ("RnW",         1),
    ("A",           2),
    ("ABORT",      32),
])
