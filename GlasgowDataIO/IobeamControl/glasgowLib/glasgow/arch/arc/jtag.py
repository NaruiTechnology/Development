
from ...support.bits import *
from ...support.bitstruct import *


__all__ = [
    "IR_RESET_TEST", "IR_STATUS", "IR_TXN_COMMAND", "IR_ADDRESS", "IR_DATA", "IR_IDCODE",
    "DR_STATUS",
    "DR_TXN_COMMAND_WRITE_MEMORY", "DR_TXN_COMMAND_WRITE_CORE", "DR_TXN_COMMAND_WRITE_AUX",
    "DR_TXN_COMMAND_READ_MEMORY", "DR_TXN_COMMAND_READ_CORE", "DR_TXN_COMMAND_READ_AUX",
    "DR_ADDRESS",
    "DR_DATA",
]



IR_RESET_TEST   = bits("0010")
IR_STATUS       = bits("1000")
IR_TXN_COMMAND  = bits("1001")
IR_ADDRESS      = bits("1010")
IR_DATA         = bits("1011")
IR_IDCODE       = bits("1100")
IR_BYPASS       = bits("1111")


DR_STATUS = bitstruct("DR_STATUS", 4, [
    ("ST",      1),
    ("FL",      1),
    ("RD",      1),
    ("PC_SEL",  1),
])

DR_TXN_COMMAND_WRITE_MEMORY = bits("0000")
DR_TXN_COMMAND_WRITE_CORE   = bits("0001")
DR_TXN_COMMAND_WRITE_AUX    = bits("0010")
DR_TXN_COMMAND_READ_MEMORY  = bits("0100")
DR_TXN_COMMAND_READ_CORE    = bits("0101")
DR_TXN_COMMAND_READ_AUX     = bits("0110")

DR_ADDRESS = bitstruct("DR_ADDRESS", 32, [
    ("Address", 32),
])

DR_DATA = bitstruct("DR_DATA", 32, [
    ("Data",    32),
])
