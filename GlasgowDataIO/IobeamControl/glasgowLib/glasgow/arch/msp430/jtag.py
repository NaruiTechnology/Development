
from ...support.bits import *
from ...support.bitstruct import *


__all__ = [
    "IR_ADDR_16BIT", "IR_ADDR_CAPTURE", "IR_DATA_TO_ADDR", "IR_DATA_16BIT", "IR_DATA_QUICK",
    "IR_BYPASS", "IR_CNTRL_SIG_16BIT", "IR_CNTRL_SIG_CAPTURE", "IR_CNTRL_SIG_RELEASE",
    "IR_DATA_PSA", "IR_SHIFT_OUT_PSA", "IR_PREPARE_BLOW", "IR_EX_BLOW", "IR_JMB_EXCHANGE",
    "DR_CNTRL_SIG_124", "DR_CNTRL_SIG_56",
]



IR_ADDR_16BIT           = bits(0x83, 8)
IR_ADDR_CAPTURE         = bits(0x84, 8)
IR_DATA_TO_ADDR         = bits(0x85, 8)
IR_DATA_16BIT           = bits(0x41, 8)
IR_DATA_QUICK           = bits(0x43, 8)
IR_BYPASS               = bits(0xFF, 8)
IR_CNTRL_SIG_16BIT      = bits(0x13, 8)
IR_CNTRL_SIG_CAPTURE    = bits(0x14, 8)
IR_CNTRL_SIG_RELEASE    = bits(0x15, 8)
IR_DATA_PSA             = bits(0x44, 8)
IR_SHIFT_OUT_PSA        = bits(0x46, 8)
IR_PREPARE_BLOW         = bits(0x22, 8)
IR_EX_BLOW              = bits(0x24, 8)
IR_JMB_EXCHANGE         = bits(0x61, 8)



DR_CNTRL_SIG_124 = bitstruct("DR_CNTRL_SIG_124", 16, [
    ("R_W",             1),
    (None,              2),
    ("HALT_JTAG",       1),
    ("BYTE",            1),
    (None,              2),
    ("INSTR_LOAD",      1),
    (None,              1),
    ("TCE",             1),
    ("TCE1",            1),
    ("POR",             1),
    ("RELEASE_LBYTE",   1),
    ("TAGFUNCSAT",      1),
    ("SWITCH",          1),
    (None,              1),
])

DR_CNTRL_SIG_56 = bitstruct("DR_CNTRL_SIG_56", 16, [
    ("R_W",             1),
    (None,              2),
    ("WAIT",            1),
    ("BYTE",            1),
    (None,              2),
    ("INSTR_LOAD",      1),
    ("CPUSUSP",         1),
    ("TCE",             1),
    ("TCE1",            1),
    ("POR",             1),
    ("RELEASE_LBYTE",   2),
    ("INSTR_SEQ_NO",    2),
])
