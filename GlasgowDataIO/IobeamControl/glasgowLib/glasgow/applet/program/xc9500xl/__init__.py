

import struct
import logging
import argparse
import math
import re
from enum import Enum, auto

from ....arch.jtag import *
from ....arch.xilinx.xc9500xl import *
from ....support.bits import *
from ....support.logging import *
from ....database.xilinx.xc9500xl import *
from ...interface.jtag_probe import JTAGProbeApplet
from ....protocol.jesd3 import *
from ... import *


class XC9500XLBitstream:
    def __init__(self, device):
        self.device = device
        self.fbs = [
            [
                bytearray(0 for _ in range(BS_COLS))
                for _ in range(BS_ROWS)
            ]
            for _ in range(device.fbs)
        ]

    @classmethod
    def from_fuses(cls, fuses, device):
        self = cls(device)
        total_bits = BS_ROWS * device.fbs * (9 * 8 + 6 * 6)
        if len(fuses) != total_bits:
            raise GlasgowAppletError(
                "JED file does not have the right fuse count (expected %d, got %d)"
                % (total_bits, len(fuses)))
        pos = 0
        for row in range(BS_ROWS):
            for col in range(BS_COLS):
                for fb in range(device.fbs):
                    sz = 8 if col < 9 else 6
                    byte = int(fuses[pos:pos+sz])
                    pos += sz
                    self.fbs[fb][row][col] = byte
        assert pos == total_bits
        return self

    def to_fuses(self):
        fuses = bitarray()
        for row in range(BS_ROWS):
            for col in range(BS_COLS):
                for fb in range(self.device.fbs):
                    sz = 8 if col < 9 else 6
                    fuses += bits(self.fbs[fb][row][col], sz)
        return fuses

    def clear_prot_done(self):
        """Clears the read/write protection and DONE bits from the bitstream."""
        for pbit in [READ_PROT_BIT, WRITE_PROT_BIT]:
            (row, col, bit) = pbit
            for fb in range(self.device.fbs):
                self.fbs[fb][row][col] &= ~(1 << bit)
        if self.device.kind == "xv":
            (fb, row, col, bit) = DONE_BIT
            self.fbs[fb][row][col] &= ~(1 << bit)

    def get_word(self, row, col):
        word = 0
        for fb in range(self.device.fbs):
            word |= self.fbs[fb][row][col] << (fb * 8)
        return word

    def put_word(self, row, col, word):
        for fb in range(self.device.fbs):
            self.fbs[fb][row][col] = (word >> (fb * 8)) & 0xff

    def verify(self, other):
        assert self.device is other.device
        for fb in range(self.device.fbs):
            for row in range(BS_ROWS):
                for col in range(BS_COLS):
                    if self.fbs[fb][row][col] != other.fbs[fb][row][col]:
                        raise GlasgowAppletError(f"bitstream verification failed at FB={fb} row={row} col={col}")


class BlankCheckResult(Enum):
    BLANK = auto()
    PROGRAMMED = auto()
    WRITE_PROTECTED = auto()


class XC9500XLError(GlasgowAppletError):
    pass


class XC9500XLInterface:
    def __init__(self, interface, logger, frequency):
        self.lower   = interface
        self._logger = logger
        self._level  = logging.DEBUG if self._logger.name == __name__ else logging.DEBUG
        self._frequency = frequency

    def _log(self, message, *args):
        self._logger.log(self._level, "XC9500XL: " + message, *args)

    async def identify(self):
        await self.lower.test_reset()
        idcode_bits = await self.lower.read_dr(32)
        idcode = DR_IDCODE.from_bits(idcode_bits)
        self._log("read idcode mfg-id=%03x part-id=%04x",
                  idcode.mfg_id, idcode.part_id)
        device = devices_by_idcode[idcode.mfg_id, idcode.part_id]
        if device is None:
            xc95xx_iface = None
        else:
            xc95xx_iface = XC95xxXLInterface(self.lower, self._logger, self._frequency, device)
        return idcode, device, xc95xx_iface

    async def read_usercode(self):
        await self.lower.write_ir(IR_USERCODE)
        usercode_bits = await self.lower.read_dr(32)
        self._log("read usercode <%s>", dump_bin(usercode_bits))
        return bytes(usercode_bits)[::-1]


class XC95xxXLInterface:
    def __init__(self, interface, logger, frequency, device):
        self.lower   = interface
        self._logger = logger
        self._level  = logging.DEBUG if self._logger.name == __name__ else logging.DEBUG
        self._frequency = frequency
        self.device  = device
        self.DR_ISDATA = DR_ISDATA(device.fbs)
        self.DR_ISCONFIGURATION = DR_ISCONFIGURATION(device.fbs)

    def _time_us(self, time):
        return math.ceil(time * self._frequency / 1_000_000)

    def _log(self, message, *args):
        self._logger.log(self._level, "XC95xxXL: " + message, *args)

    async def programming_enable(self):
        self._log("programming enable")
        await self.lower.write_ir(IR_ISPEN)
        await self.lower.run_test_idle(1)

    async def programming_disable(self):
        self._log("programming disable")
        await self.lower.write_ir(IR_ISPEX)
        await self.lower.run_test_idle(self._time_us(WAIT_ISPEX))
        await self.lower.write_ir(IR_BYPASS)
        await self.lower.run_test_idle(1)

    async def blank_check(self):
        self._log("blank check")
        await self.lower.write_ir(IR_FBLANK)
        isaddr = DR_ISADDRESS(control=CTRL_START, address=0)
        await self.lower.write_dr(isaddr.to_bits())

        await self.lower.run_test_idle(self._time_us(WAIT_BLANK_CHECK))

        isaddr = DR_ISADDRESS(control=CTRL_OK, address=0)
        isaddr_bits = await self.lower.exchange_dr(isaddr.to_bits())
        isaddr = DR_ISADDRESS.from_bits(isaddr_bits)
        if isaddr.control == CTRL_OK:
            return BlankCheckResult.BLANK
        elif isaddr.control == CTRL_START:
            return BlankCheckResult.PROGRAMMED
        elif isaddr.control == CTRL_WPROT:
            return BlankCheckResult.WRITE_PROTECTED
        else:
            raise XC9500XLError(f"blank check failed {isaddr.bits_repr()}")

    async def _dr_isconfiguration(self, control, address, data=0):
        isconf = self.DR_ISCONFIGURATION(control=control, address=address, data=data)
        isconf_bits = await self.lower.exchange_dr(isconf.to_bits())
        isconf = self.DR_ISCONFIGURATION.from_bits(isconf_bits)
        return isconf

    async def _dr_isdata(self, control, data=0):
        isdata = self.DR_ISDATA(control=control, data=data)
        isdata_bits = await self.lower.exchange_dr(isdata.to_bits())
        isdata = self.DR_ISDATA.from_bits(isdata_bits)
        return isdata

    async def read(self, fast=True):
        self._log("device read")
        bs = XC9500XLBitstream(self.device)
        status_bits = await self.lower.exchange_ir(IR_FVFY)
        status = IR_STATUS.from_bits(status_bits)
        if status.read_protect:
            raise XC9500XLError("read failed: device is read protected")

        if fast:
            await self._dr_isconfiguration(CTRL_START, 0)
            await self.lower.write_ir(IR_FVFYI)
            for row in range(BS_ROWS):
                for col in range(BS_COLS):
                    await self.lower.run_test_idle(1)
                    last = row == BS_ROWS - 1 and col == BS_COLS - 1
                    res = await self._dr_isdata(CTRL_OK if last else CTRL_START)
                    if res.control != CTRL_OK:
                        raise XC9500XLError(f"fast read failed {res.bits_repr()} at ({row}, {col})")
                    bs.put_word(row, col, res.data)
        else:
            prev_row = prev_col = None
            for row in range(BS_ROWS):
                for col in range(BS_COLS):
                    res = await self._dr_isconfiguration(CTRL_START, bs_address(row, col))
                    if prev_row is not None:
                        if res.control != CTRL_OK:
                            raise XC9500XLError(f"read failed {res.bits_repr()} at ({prev_row}, {prev_col})")
                        bs.put_word(prev_row, prev_col, res.data)
                    await self.lower.run_test_idle(1)
                    prev_row = row
                    prev_col = col
            res = await self._dr_isconfiguration(CTRL_OK, 0)
            if res.control != CTRL_OK:
                raise XC9500XLError(f"read failed {res.bits_repr()} at ({prev_row}, {prev_col})")
            bs.put_word(prev_row, prev_col, res.data)

        return bs

    async def bulk_erase(self):
        self._log("bulk erase")
        await self.lower.write_ir(IR_FBULK)
        isaddr = DR_ISADDRESS(control=CTRL_START, address=0)
        await self.lower.write_dr(isaddr.to_bits())

        await self.lower.run_test_idle(self._time_us(WAIT_ERASE))

        isaddr = DR_ISADDRESS(control=CTRL_OK, address=0)
        isaddr_bits = await self.lower.exchange_dr(isaddr.to_bits())
        isaddr = DR_ISADDRESS.from_bits(isaddr_bits)
        if isaddr.control == CTRL_WPROT:
            raise XC9500XLError("bulk erase failed: device is write protected")
        if isaddr.control != CTRL_OK:
            raise XC9500XLError(f"bulk erase failed {isaddr.bits_repr()}")

    async def override_erase(self):
        self._log("override erase")
        await self.lower.write_ir(IR_FERASE)
        isaddr = DR_ISADDRESS(control=CTRL_START, address=ADDR_OVERRIDE_MAGIC)
        await self.lower.write_dr(isaddr.to_bits())

    async def program(self, bs, fast=True):
        self._log("program device")
        if fast:
            await self.lower.write_ir(IR_FPGM)
            prev_row = None
            for row in range(BS_ROWS):
                for col in range(BS_COLS):
                    word = bs.get_word(row, col)
                    if row == 0 and col == 0:
                        await self._dr_isconfiguration(
                            CTRL_START if col == BS_COLS - 1 else CTRL_OK,
                            address=bs_address(row, col),
                            data=word)
                        await self.lower.write_ir(IR_FPGMI)
                    else:
                        res = await self._dr_isdata(
                            CTRL_START if col == BS_COLS - 1 else CTRL_OK,
                            data=word)
                        if col == 0 and prev_row is not None:
                            if res.control == CTRL_WPROT:
                                raise XC9500XLError("fast programming failed: device is write protected")
                            elif res.control != CTRL_OK:
                                raise XC9500XLError(f"fast programming failed {res.bits_repr()} at row {prev_row}")
                await self.lower.run_test_idle(self._time_us(WAIT_PROGRAM))
                prev_row = row

            res = await self._dr_isdata(CTRL_OK)
            if res.control == CTRL_WPROT:
                raise XC9500XLError("fast programming failed: device is write protected")
            elif res.control != CTRL_OK:
                raise XC9500XLError(f"fast programming failed {res.bits_repr()} at row {prev_row}")
        else:
            await self.lower.write_ir(IR_FPGM)
            prev_row = None
            for row in range(BS_ROWS):
                for col in range(BS_COLS):
                    word = bs.get_word(row, col)
                    res = await self._dr_isconfiguration(
                        CTRL_START if col == BS_COLS - 1 else CTRL_OK,
                        address=bs_address(row, col),
                        data=word)
                    if col == 0 and prev_row is not None:
                        if res.control == CTRL_WPROT:
                            raise XC9500XLError("programming failed: device is write protected")
                        elif res.control != CTRL_OK:
                            raise XC9500XLError(f"programming failed {res.bits_repr()} at row {prev_row}")
                await self.lower.run_test_idle(self._time_us(WAIT_PROGRAM))
                prev_row = row

            res = await self._dr_isconfiguration(CTRL_OK, 0)
            if res.control == CTRL_WPROT:
                raise XC9500XLError("programming failed: device is write protected")
            elif res.control != CTRL_OK:
                raise XC9500XLError(f"programming failed {res.bits_repr()} at row {prev_row}")

    async def program_prot_done(self, bs, fast=True, read_protect=False, write_protect=False):
        if not read_protect and not write_protect and self.device.kind != "xv":
            return

        self._log("program protection and DONE bits")
        assert READ_PROT_BIT[0] == WRITE_PROT_BIT[0] == DONE_BIT[1]
        row = READ_PROT_BIT[0]
        await self.lower.write_ir(IR_FPGM)
        for col in range(BS_COLS):
            word = bs.get_word(row, col)
            if col == READ_PROT_BIT[1] and read_protect:
                for fb in range(self.device.fbs):
                    word |= 1 << (READ_PROT_BIT[2] + 8 * fb)
            if col == WRITE_PROT_BIT[1] and write_protect:
                for fb in range(self.device.fbs):
                    word |= 1 << (WRITE_PROT_BIT[2] + 8 * fb)
            if col == DONE_BIT[2] and self.device.kind == "xv":
                word |= 1 << (DONE_BIT[3] + 8 * DONE_BIT[0])

            if col == 0 or not fast:
                await self._dr_isconfiguration(
                    CTRL_START if col == BS_COLS - 1 else CTRL_OK,
                    address=bs_address(row, col),
                    data=word)
                if fast:
                    await self.lower.write_ir(IR_FPGMI)
            else:
                await self._dr_isdata(
                    CTRL_START if col == BS_COLS - 1 else CTRL_OK,
                    data=word)

        await self.lower.run_test_idle(self._time_us(WAIT_PROGRAM))

        if fast:
            res = await self._dr_isdata(CTRL_OK)
        else:
            res = await self._dr_isconfiguration(CTRL_OK, 0)
        if res.control != CTRL_OK:
            raise XC9500XLError(f"programming protection and DONE bits failed {isaddr.bits_repr()}")


class ProgramXC9500XLApplet(JTAGProbeApplet):
    logger = logging.getLogger(__name__)
    help = "program Xilinx XC9500XL and XC9500XV CPLDs via JTAG"
    description = """
    Program, verify, and read out Xilinx XC9500XL and XC9500XV series CPLD bitstreams via the JTAG interface.

    It is recommended to use TCK frequency between 100 and 250 kHz for programming.

    Some CPLDs in the wild have been observed to return failures during programming, possibly
    because they are taken from the rejects bin or recycled, see [1]. The "program word failed"
    messages during programming do not necessarily mean a failed device; if the bitstream verifies
    afterwards, it is likely to operate correctly.

    [1]: http://tech.mattmillman.com/making-use-of-recycled-xilinx-xc9500-cplds/

    Supported devices are:
{devices}
    """.format(
        devices="\n".join(f"        * {device.name}" for device in devices)
    )

    @classmethod
    def add_run_arguments(cls, parser, access):
        super().add_run_arguments(parser, access)
        super().add_run_tap_arguments(parser)

    async def run(self, device, args):
        tap_iface = await self.run_tap(ProgramXC9500XLApplet, device, args)
        return XC9500XLInterface(tap_iface, self.logger, args.frequency * 1000)

    @classmethod
    def add_interact_arguments(cls, parser):
        parser.add_argument(
            "--slow", default=False, action="store_true",
            help="use slower but potentially more robust algorithms, where applicable")

        p_operation = parser.add_subparsers(dest="operation", metavar="OPERATION")

        p_read = p_operation.add_parser(
            "read", help="read bitstream from the device and save it to a .jed file")
        p_read.add_argument(
            "jed_file", metavar="JED-FILE", type=argparse.FileType("wb"),
            help="JED file to write")

        p_program = p_operation.add_parser(
            "program", help="read bitstream from a .jed file and program it to the device")
        p_program.add_argument(
            "jed_file", metavar="JED-FILE", type=argparse.FileType("rb"),
            help="JED file to read")
        p_program.add_argument(
            "--override", default=False, action="store_true",
            help="override write-protection")
        p_program.add_argument(
            "--erase", default=False, action="store_true",
            help="erase before programming, if necessary")
        p_program.add_argument(
            "--verify", default=False, action="store_true",
            help="verify after programming")
        p_program.add_argument(
            "--write-protect", default=False, action="store_true",
            help="enable write protection")
        p_program.add_argument(
            "--read-protect", default=False, action="store_true",
            help="enable read protection")

        p_verify = p_operation.add_parser(
            "verify", help="read bitstream from a .jed file and verify it against the device")
        p_verify.add_argument(
            "jed_file", metavar="JED-FILE", type=argparse.FileType("rb"),
            help="JED file to read")

        p_erase = p_operation.add_parser(
            "erase", help="erase bitstream from the device")
        p_erase.add_argument(
            "--override", default=False, action="store_true",
            help="override write-protection")

    async def interact(self, device, args, xc9500_iface):
        idcode, xc9500_device, xc95xx_iface = await xc9500_iface.identify()
        if xc9500_device is None:
            raise GlasgowAppletError("cannot operate on unknown device with IDCODE=%#10x"
                                     % idcode.to_int())

        self.logger.info("found %s rev=%d",
                         xc9500_device.name, idcode.version)

        usercode = await xc9500_iface.read_usercode()
        self.logger.info("USERCODE=%s (%s)",
                         usercode.hex(),
                         re.sub(rb"[^\x20-\x7e]", b"?", usercode).decode("ascii"))

        try:
            if args.operation == "read":
                await xc95xx_iface.programming_enable()
                bs = await xc95xx_iface.read(fast=not args.slow)
                bs.clear_prot_done()
                fuses = bs.to_fuses()
                emitter = JESD3Emitter(fuses, quirk_no_design_spec=True)
                emitter.add_comment(b"DEVICE %s" % xc9500_device.name.encode())
                args.jed_file.write(emitter.emit())

            if args.operation in ("program", "verify"):
                try:
                    parser = JESD3Parser(args.jed_file.read(), quirk_no_design_spec=True)
                    parser.parse()
                except JESD3ParsingError as e:
                    raise GlasgowAppletError(str(e))

                bs = XC9500XLBitstream.from_fuses(parser.fuse, xc9500_device)

            if args.operation == "program":
                await xc95xx_iface.programming_enable()

                blank = await xc95xx_iface.blank_check()

                if args.erase:
                    if args.override:
                        await xc95xx_iface.override_erase()
                    elif blank == BlankCheckResult.WRITE_PROTECTED:
                        raise GlasgowAppletError("device is write-protected")
                    await xc95xx_iface.bulk_erase()
                    await xc95xx_iface.programming_disable()
                    await xc95xx_iface.programming_enable()
                elif blank != BlankCheckResult.BLANK:
                    raise GlasgowAppletError("device is not blank")

                await xc95xx_iface.program(bs, fast=not args.slow)

                if args.verify:
                    dev_bs = await xc95xx_iface.read(fast=not args.slow)
                    bs.verify(dev_bs)

                await xc95xx_iface.program_prot_done(bs, fast=not args.slow,
                                                     read_protect=args.read_protect,
                                                     write_protect=args.write_protect)

            if args.operation == "verify":
                await xc95xx_iface.programming_enable()
                dev_bs = await xc95xx_iface.read(fast=not args.slow)
                dev_bs.clear_prot_done()
                bs.verify(dev_bs)

            if args.operation == "erase":
                await xc95xx_iface.programming_enable()
                if args.override:
                    await xc95xx_iface.override_erase()
                await xc95xx_iface.bulk_erase()

        finally:
            await xc95xx_iface.programming_disable()


class ProgramXC9500XLAppletTool(GlasgowAppletTool, applet=ProgramXC9500XLApplet):
    help = "manipulate Xilinx XC9500XL and XC9500XV CPLD bitstreams"
    description = """
    See `run program-xc9500xl --help` for details.
    """

    @classmethod
    def add_arguments(cls, parser):
        def idcode(arg):
            if arg.upper() in devices_by_name:
                return devices_by_name[arg.upper()]
            try:
                idcode = DR_IDCODE.from_int(int(arg, 16))
            except ValueError:
                raise argparse.ArgumentTypeError("unknown device")

            device = devices_by_idcode[idcode.mfg_id, idcode.part_id]
            if device is None:
                raise argparse.ArgumentTypeError("unknown IDCODE")
            return device

        parser.add_argument(
            "-d", "--device", metavar="DEVICE", type=idcode, required=True,
            help="select device with given name or JTAG IDCODE")

        p_operation = parser.add_subparsers(dest="operation", metavar="OPERATION")

        p_read_usercode = p_operation.add_parser(
            "read-usercode", help="read USERCODE from a .jed file")
        p_read_usercode.add_argument(
            "jed_file", metavar="JED-FILE", type=argparse.FileType("rb"),
            help="bitstream file to read")

    async def run(self, args):
        if args.operation == "read-usercode":
            try:
                parser = JESD3Parser(args.jed_file.read(), quirk_no_design_spec=True)
                parser.parse()
            except JESD3ParsingError as e:
                raise GlasgowAppletError(str(e))

            bs = XC9500XLBitstream.from_fuses(parser.fuse, args.device)

            usercode = 0
            for i, (fb, row, col, bit) in enumerate(USERCODE_BITS):
                data = bs.fbs[fb][row][col] >> bit & 1
                usercode |= data << i

            usercode = struct.pack(">L", usercode)
            self.logger.info("USERCODE=%s (%s)",
                             usercode.hex(),
                             re.sub(rb"[^\x20-\x7e]", b"?", usercode).decode("ascii"))
