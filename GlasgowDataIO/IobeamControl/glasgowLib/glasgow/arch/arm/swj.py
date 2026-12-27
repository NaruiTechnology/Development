
from glasgow.support.bits import bits


__all__ = ["SWJ_line_reset_seq", "SWJ_jtag_to_swd_switch_seq"]


SWJ_line_reset_seq = bits(0x3ffffffffffff, 52)

SWJ_jtag_to_swd_switch_seq = bits(0x3ffffffffffff, 50) + bits(0xe79e, 16)
