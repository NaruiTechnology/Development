
import enum

from ....support.bits import *
from ....support.bitstruct import *


__all__ = [
    "DP_DPIDR_addr", "DP_DPIDR",
    "DP_ABORT_addr", "DP_ABORT",
    "DP_CTRL_STAT_addr", "DP_CTRL_STAT", "DP_TRNMODE",
    "DP_SELECT_addr", "DP_SELECT",
    "DP_RESEND_addr",
    "DP_RDBUFF_addr",
    "DP_TARGETSEL_addr", "DP_TARGETSEL",
    "DP_DLCR_addr", "DP_DLCR",
    "DP_TARGETID_addr", "DP_TARGETID",
    "DP_DLPIDR_addr", "DP_DLPIDR",
    "DP_EVENTSTAT_addr", "DP_EVENTSTAT",
]



DP_DPIDR_addr = 0x00

DP_DPIDR = bitstruct("DP_DPIDR", 32, [
    (None,              1),
    ("DESIGNER",       11),
    ("VERSION",         4),
    ("MIN",             1),
    (None,              3),
    ("PARTNO",          8),
    ("REVISION",        4),
])



DP_ABORT_addr = 0x00

DP_ABORT = bitstruct("DP_ABORT", 32, [
    ("DAPABORT",        1),
    ("STKCMPCLR",       1),
    ("STKERRCLR",       1),
    ("WDERRCLR",        1),
    ("ORUNERRCLR",      1),
    (None,             27),
])



DP_CTRL_STAT_addr = 0x04

DP_CTRL_STAT = bitstruct("DP_CTRL_STAT", 32, [
    ("ORUNDETECT",      1),
    ("STICKYORUN",      1),
    ("TRNMODE",         2),
    ("STICKYCMP",       1),
    ("STICKYERR",       1),
    ("READOK",          1),
    ("WDATAERR",        1),
    ("MASKLANE",        4),
    ("TRNCNT",         12),
    (None,              2),
    ("CDBGRSTREQ",      1),
    ("CDBGRSTACK",      1),
    ("CDBGPWRUPREQ",    1),
    ("CDBGPWRUPACK",    1),
    ("CSYSPWRUPREQ",    1),
    ("CSYSPWRUPACK",    1),
])

class DP_TRNMODE(enum.IntEnum):
    NORMAL          = 0b00
    PUSHED_VERIFY   = 0b01
    PUSHED_COMPARE  = 0b10



DP_SELECT_addr = 0x08

DP_SELECT = bitstruct("DP_SELECT", 32, [
    ("DPBANKSEL",       4),
    ("APBANKSEL",       4),
    (None,             16),
    ("APSEL",           8),
])



DP_RESEND_addr = 0x08



DP_RDBUFF_addr = 0x0C



DP_TARGETSEL_addr = 0x0C

DP_TARGETSEL = bitstruct("DP_TARGETSEL", 32, [
    ("present",         1),
    ("TDESIGNER",      11),
    ("TPARTNO",        16),
    ("TINSTANCE",       4),
])



DP_DLCR_addr = 0x14

DP_DLCR = bitstruct("DP_DLCR", 32, [
    (None,              8),
    ("TURNROUND",       2),
    (None,             22),
])



DP_TARGETID_addr = 0x24

DP_TARGETID = bitstruct("DP_TARGETID", 32, [
    ("present",         1),
    ("TDESIGNER",      11),
    ("TPARTNO",        16),
    ("TREVISION",       4),
])



DP_DLPIDR_addr = 0x34

DP_DLPIDR = bitstruct("DP_DLPIDR", 32, [
    ("PROTVSN",         4),
    (None,             24),
    ("TINSTANCE",       4),
])



DP_EVENTSTAT_addr = 0x44

DP_EVENTSTAT = bitstruct("DP_EVENTSTAT", 32, [
    ("EA",              1),
    (None,             31),
])
