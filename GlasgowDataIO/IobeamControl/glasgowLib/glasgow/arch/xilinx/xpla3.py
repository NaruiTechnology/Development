
from ...support.bits import *
from ...support.bitstruct import *

__all__ = [
    "MFG_PHILIPS", "MFG_XILINX",
    "IR_EXTEST", "IR_IDCODE", "IR_SAMPLE", "IR_INTEST", "IR_STRTEST", 
    "IR_HIGHZ", "IR_CLAMP", "IR_ISP_WRITE", "IR_ISP_EOTF", "IR_ISP_ENABLE",
    "IR_ISP_ERASE", "IR_ISP_PROGRAM", "IR_ISP_VERIFY", "IR_ISP_INIT",
    "IR_ISP_READ", "IR_ISP_DISABLE", "IR_TEST_MODE", "IR_BYPASS",
    "DR_MISR",
    "FB_BITS", "MC_BITS_IOB", "MC_BITS_BURIED",
]

MFG_PHILIPS = 0x15
MFG_XILINX  = 0x49

IR_EXTEST      = bits("00000")
IR_IDCODE      = bits("00001")
IR_SAMPLE      = bits("00010")
IR_INTEST      = bits("00011")
IR_STRTEST     = bits("00100")
IR_HIGHZ       = bits("00101")
IR_CLAMP       = bits("00110")
IR_ISP_WRITE   = bits("00111")
IR_ISP_EOTF    = bits("01000")
IR_ISP_ENABLE  = bits("01001")
IR_ISP_ERASE   = bits("01010")
IR_ISP_PROGRAM = bits("01011")
IR_ISP_VERIFY  = bits("01100")
IR_ISP_INIT    = bits("01101")
IR_ISP_READ    = bits("01110")
IR_ISP_DISABLE = bits("10000")
IR_TEST_MODE   = bits("10001")
IR_BYPASS      = bits("11111")


def DR_MISR(columns, rows):
    row_bits = (rows - 1).bit_length()
    return bitstruct("DR_MISR", row_bits + 1 + columns, [
        ("data",  columns),
        ("plane",       1),
        ("row",  row_bits),
    ])


FB_BITS = [
        (2, 0, 0),
        (2, 0, 1),
        (2, 0, 2),
        (2, 0, 3),
        (0, 0, 0),
        (0, 0, 1),
        (0, 0, 2),
        (0, 0, 3),
        (1, 0, 0),
        (1, 0, 1),
        (1, 0, 2),
        (1, 0, 3),
]

MC_BITS_IOB = [
        (0, 1, 4),
        (0, 1, 0),
        (0, 1, 1),
        (0, 1, 2),
        (0, 1, 3),
        (0, 0, 0),
        (0, 0, 1),
        (0, 0, 2),
        (0, 0, 3),
        (1, 1, 3),
        (1, 1, 4),
        (1, 1, 0),
        (1, 1, 1),
        (1, 1, 2),
        (1, 0, 0),
        (1, 0, 1),
        (1, 0, 3),
        (1, 0, 2),
        (2, 1, 0),
        (2, 1, 1),
        (2, 1, 2),
        (2, 0, 0),
        (2, 0, 1),
        (2, 0, 2),
        (2, 1, 3),
        (2, 1, 4),
        (2, 0, 3),
]

MC_BITS_BURIED = [
        (0, 1, 0),
        (0, 1, 1),
        (0, 1, 2),
        (0, 1, 3),
        (1, 1, 3),
        (1, 1, 4),
        (1, 1, 0),
        (1, 1, 1),
        (1, 1, 2),
        (1, 0, 0),
        (1, 0, 1),
        (1, 0, 3),
        (2, 1, 0),
        (2, 1, 1),
        (2, 1, 2),
        (2, 0, 0),
        (2, 0, 1),
        (2, 0, 2),
        (2, 1, 3),
        (2, 1, 4),
        (2, 0, 3),
]
