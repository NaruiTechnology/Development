

import logging
import argparse

from ....arch.jtag import *
from ....arch.arc import *
from ....database.arc import *
from ...interface.jtag_probe import JTAGProbeApplet
from ... import *


class ARCDebugError(GlasgowAppletError):
    pass


class ARCDebugInterface:
    def __init__(self, interface, logger):
        self.lower   = interface
        self._logger = logger
        self._level  = logging.DEBUG if self._logger.name == __name__ else logging.DEBUG

    def _log(self, message, *args):
        self._logger.log(self._level, "ARC: " + message, *args)

    async def identify(self):
        await self.lower.test_reset()
        idcode_bits = await self.lower.read_dr(32)
        idcode = DR_IDCODE.from_bits(idcode_bits)
        self._log("read IDCODE mfg_id=%03x arc_type=%02x arc_number=%03x",
                  idcode.mfg_id, idcode.part_id & 0b111111, idcode.part_id >> 6)
        device = devices[idcode.mfg_id, idcode.part_id & 0b111111]
        return idcode, device

    async def _wait_txn(self):
        await self.lower.write_ir(IR_STATUS)
        status = DR_STATUS()
        while not status.RD:
            status_bits = await self.lower.read_dr(4)
            status = DR_STATUS.from_bits(status_bits)
            self._log("status %s", status.bits_repr())
            if status.FL:
                raise ARCDebugError("transaction failed: %s" % status.bits_repr())

    async def read(self, address, space):
        if space == "memory":
            dr_txn_command = DR_TXN_COMMAND_READ_MEMORY
        elif space == "core":
            dr_txn_command = DR_TXN_COMMAND_READ_CORE
        elif space == "aux":
            dr_txn_command = DR_TXN_COMMAND_READ_AUX
        else:
            assert False

        self._log("read %s address=%08x", space, address)
        dr_address = DR_ADDRESS(Address=address)
        await self.lower.write_ir(IR_ADDRESS)
        await self.lower.write_dr(dr_address.to_bits())
        await self.lower.write_ir(IR_TXN_COMMAND)
        await self.lower.write_dr(dr_txn_command)
        await self.lower.run_test_idle(1)
        await self._wait_txn()
        await self.lower.write_ir(IR_DATA)
        dr_data_bits = await self.lower.read_dr(32)
        dr_data = DR_DATA.from_bits(dr_data_bits)
        self._log("read data=%08x", dr_data.Data)
        return dr_data.Data

    async def write(self, address, data, space):
        if space == "memory":
            dr_txn_command = DR_TXN_COMMAND_WRITE_MEMORY
        elif space == "core":
            dr_txn_command = DR_TXN_COMMAND_WRITE_CORE
        elif space == "aux":
            dr_txn_command = DR_TXN_COMMAND_WRITE_AUX
        else:
            assert False

        self._log("write %s address=%08x data=%08x", space, address, data)
        dr_address = DR_ADDRESS(Address=address)
        await self.lower.write_ir(IR_ADDRESS)
        await self.lower.write_dr(dr_address.to_bits())
        await self.lower.write_ir(IR_DATA)
        dr_data = DR_DATA(Data=data)
        await self.lower.write_dr(dr_data.to_bits())
        await self.lower.write_ir(IR_TXN_COMMAND)
        await self.lower.write_dr(dr_txn_command)
        await self.lower.run_test_idle(1)
        await self._wait_txn()

    async def is_halted(self):
        status32 = AUX_STATUS32.from_int(await self.read(AUX_STATUS32_addr, space="aux"))
        return status32.H

    async def force_halt(self, read_modify_write=True):
        debug = AUX_DEBUG.from_int((await self.read(AUX_DEBUG_addr, space="aux")) if read_modify_write else 0)
        debug.FH = 1
        await self.write(AUX_DEBUG_addr, debug.to_int(), space="aux")
        debug.FH = 0
        await self.write(AUX_DEBUG_addr, debug.to_int(), space="aux")

    async def set_halted(self, halted):
        current_halted = await self.is_halted()
        if bool(current_halted) == bool(halted):
            self._log(f"The ARC was requested to set halted={halted}, but it was already like that")
            return
        if halted:
            await self.force_halt()
            if await self.is_halted():
                self._log(f"The ARC was halted successfully")
            else:
                raise ARCDebugError("Halting the ARC failed!")
        else:
            status32 = AUX_STATUS32.from_int(await self.read(AUX_STATUS32_addr, space="aux"))
            status32.H = 0
            await self.write(AUX_STATUS32_addr, status32.to_int(), space="aux")
            if not await self.is_halted():
                self._log(f"The ARC was unhalted successfully")
            else:
                raise ARCDebugError("Un halting the ARC failed!")

class DebugARCApplet(JTAGProbeApplet):
    logger = logging.getLogger(__name__)
    help = "debug ARC processors via JTAG"
    description = """
    Debug ARC processors via the JTAG interface.

    The list of supported devices is:
{devices}

    There is currently no debug server implemented. This applet only allows manipulating Memory,
    Core and Aux spaces via a Python REPL.
    """.format(
        devices="\n".join(map(lambda x: f"        * {x.name}", devices.values()))
    )

    @classmethod
    def add_run_arguments(cls, parser, access):
        super().add_run_arguments(parser, access)
        super().add_run_tap_arguments(parser)

    async def run(self, device, args):
        tap_iface = await self.run_tap(DebugARCApplet, device, args)
        return ARCDebugInterface(tap_iface, self.logger)

    @classmethod
    def add_interact_arguments(cls, parser):
        pass

    async def interact(self, device, args, arc_iface):
        idcode, device = await arc_iface.identify()
        if device is None:
            raise GlasgowAppletError("cannot operate on unknown device with IDCODE=%08x"
                                     % idcode.to_int())
        self.logger.info("IDCODE=%08x device=%s rev=%d",
                         idcode.to_int(), device.name, idcode.version)
