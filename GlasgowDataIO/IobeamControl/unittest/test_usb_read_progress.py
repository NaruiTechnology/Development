import asyncio
import logging
import unittest

from GlasgowDataIO.IobeamControl.glasgowLib.glasgow.hardware.demultiplexer import DirectDemultiplexerInterface
from GlasgowDataIO.IobeamControl.glasgowLib.glasgow.support.chunked_fifo import ChunkedFIFO
from GlasgowDataIO.IobeamControl.glasgowLib.glasgow.support.task_queue import TaskQueue


class ReadProgressTest(unittest.IsolatedAsyncioTestCase):
    async def test_read_larger_than_buffer_releases_producer(self):
        iface = object.__new__(DirectDemultiplexerInterface)
        iface._in_buffer = ChunkedFIFO()
        iface._in_pushback = asyncio.Condition()
        iface._in_tasks = TaskQueue()
        iface._in_stalls = 0
        iface.logger = logging.getLogger(__name__)
        iface._in_buffer.write(b"12")

        async def produce():
            async with iface._in_pushback:
                await iface._in_pushback.wait_for(lambda: not iface._in_buffer)
                iface._in_buffer.write(b"345")

        iface._in_tasks.submit(produce())
        try:
            result = await asyncio.wait_for(iface.read(4, flush=False), 1)
            self.assertEqual(result, b"1234")
            self.assertEqual(await iface.read(None, flush=False), b"5")
        finally:
            await iface._in_tasks.cancel()
