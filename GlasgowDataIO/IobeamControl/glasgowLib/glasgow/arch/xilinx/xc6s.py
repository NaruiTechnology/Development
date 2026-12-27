

from ...support.bits import *
from ...support.bitstruct import *


__all__ = [
    "IR_INTEST", "IR_EXTEST", "IR_SAMPLE", "IR_HIGHZ", "IR_BYPASS", "IR_IDCODE",
    "IR_USERCODE", "IR_USER1", "IR_USER2", "IR_USER3", "IR_USER4",
    "IR_CFG_OUT", "IR_CFG_IN",  "IR_JPROGRAM", "IR_JSTART", "IR_JSHUTDOWN",
    "IR_ISC_ENABLE", "IR_ISC_DISABLE", "IR_ISC_PROGRAM", "IR_ISC_READ", "IR_ISC_NOOP",
    "IR_ISC_DNA",
    "IR_CAPTURE"
]



IR_EXTEST       = bits("001111")
IR_SAMPLE       = bits("000001")
IR_USER1        = bits("000010")
IR_USER2        = bits("000011")
IR_USER3        = bits("011010")
IR_USER4        = bits("011011")
IR_CFG_OUT      = bits("000100")
IR_CFG_IN       = bits("000101")
IR_INTEST       = bits("000111")
IR_USERCODE     = bits("001000")
IR_IDCODE       = bits("001001")
IR_HIGHZ        = bits("001010")
IR_JPROGRAM     = bits("001011")
IR_JSTART       = bits("001100")
IR_JSHUTDOWN    = bits("001101")
IR_ISC_ENABLE   = bits("010000")
IR_ISC_PROGRAM  = bits("010001")
IR_ISC_NOOP     = bits("010100")
IR_ISC_READ     = bits("010101")
IR_ISC_DISABLE  = bits("010110")
IR_ISC_DNA      = bits("110000")
IR_BYPASS       = bits("111111")



IR_CAPTURE = bitstruct("IR_CAPTURE", 6, [
    (None,          2),
    ("ISC_DONE",    1),
    ("ISC_ENABLED", 1),
    ("INIT_B",      1),
    ("DONE",        1),
])
