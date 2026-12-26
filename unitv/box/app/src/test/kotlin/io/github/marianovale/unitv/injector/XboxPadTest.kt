package io.github.marianovale.unitv.injector

import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull

private const val SERIES_X = 0x0b12

private fun bytes(hex: String) = hex.split(' ').map { it.toInt(16).toByte() }.toByteArray()

private fun hex(bytes: ByteArray) = bytes.joinToString(" ") { "%02x".format(it) }

private class FakePort(vararg messages: String) : PadPort {
    private val messages = ArrayDeque(messages.toList())
    val written = mutableListOf<String>()

    override fun write(message: ByteArray) {
        written += hex(message)
    }

    override fun read() = messages.removeFirstOrNull()?.let(::bytes)
}

class XboxPadTest {
    // What a pad sends with nothing pressed, then with each change made to it.
    private fun input(
        buttons: String = "00 00",
        triggers: String = "00 00 00 00",
        left: String = "00 00 00 00",
        right: String = "00 00 00 00",
    ) = "20 00 07 0e $buttons $triggers $left $right"

    private fun report(vararg messages: String): ByteBuffer {
        val pad = XboxPad(FakePort(*messages), SERIES_X)
        val reports = messages.map { pad.next() }
        return ByteBuffer.wrap(assertNotNull(reports.last())).order(ByteOrder.LITTLE_ENDIAN)
    }

    @Test
    fun startsEachPadAsItNeeds() {
        val port = FakePort()
        XboxPad(port, SERIES_X).start()
        assertEquals(
            listOf("05 20 01 01 00", "05 20 02 0f 06", "0a 20 03 03 00 01 14", "06 20 04 02 01 00"),
            port.written,
        )

        val first = FakePort()
        XboxPad(first, 0x02dd).start()
        assertEquals(listOf("05 20 01 01 00", "0a 20 02 03 00 01 14", "06 20 03 02 01 00"), first.written)
    }

    @Test
    fun tellsButtonsApart() {
        // In the order VirtualPad.report documents.
        val buttons = listOf("10 00", "20 00", "40 00", "80 00", "00 10", "00 20", "08 00", "04 00", null, "00 40", "00 80")
        buttons.forEachIndexed { index, pressed ->
            if (pressed != null) assertEquals(1 shl index, report(input(pressed)).getShort(0).toInt(), "button $index")
        }
        assertEquals(0b10000000001, report(input("10 80")).getShort(0).toInt())
        assertEquals(0, report(input("10 80"), input()).getShort(0).toInt())
    }

    @Test
    fun turnsTheDpadClockwiseFromUp() {
        val directions = listOf("01", "09", "08", "0a", "02", "06", "04", "05", "00")
        assertEquals((0..8).toList(), directions.map { report(input("00 $it")).get(2).toInt() })
    }

    @Test
    fun readsSticksAndTriggers() {
        val moved = report(input(triggers = "ff 03 02 01", left = "00 80 ff 7f", right = "34 12 00 80"))
        val axes = List(6) { moved.getShort(3 + 2 * it).toInt() }
        // Up is negative for Android, and positive for the pad.
        assertEquals(listOf(-32768, -32768, 0x1234, 32767, 1023, 258), axes)
    }

    @Test
    fun answersTheXboxButtonAndKeepsTheOthers() {
        val port = FakePort(input("10 00"), "07 30 05 02 01 5b", input("10 00"), "07 30 06 02 00 5b")
        val pad = XboxPad(port, SERIES_X)
        val pressed = List(4) { ByteBuffer.wrap(pad.next()!!).order(ByteOrder.LITTLE_ENDIAN).getShort(0).toInt() }
        assertEquals(listOf(1, 0b100000001, 0b100000001, 1), pressed)
        assertEquals(
            listOf("01 20 05 09 00 07 20 02 00 00 00 00 00", "01 20 06 09 00 07 20 02 00 00 00 00 00"),
            port.written,
        )
    }

    @Test
    fun startsAPadThatAnnouncesItself() {
        val announce = "02 20 01 1c 7e ed 81"
        val port = FakePort(announce, announce, "03 20 02 04 80 00 00 00", "20", input())
        val pad = XboxPad(port, SERIES_X)
        repeat(4) { assertNull(pad.next()) }
        // Once: a second announcement right after may be an answer to the start.
        assertEquals(1, port.written.count { it.startsWith("05 20") && it.endsWith("01 00") })
        assertEquals(0, pad.inputs)
        assertNotNull(pad.next())
        assertNull(pad.next())
        assertEquals(1, pad.inputs)
        assertEquals("0220011c7eed81, 0320020480000000, 2000070e00000000", pad.messages)
    }
}

class VirtualPadTest {
    @Test
    fun writesWhatLinuxExpects() {
        val device = File.createTempFile("uhid", null)
        try {
            VirtualPad(device).use { it.send(bytes("01 02 03")) }
            val events = ByteBuffer.wrap(device.readBytes()).order(ByteOrder.LITTLE_ENDIAN)
            assertEquals(11, events.getInt(0))
            assertEquals("Microsoft X-Box 360 pad", String(device.readBytes(), 4, 128).trimEnd('\u0000'))
            val size = events.getShort(260).toInt()
            assertEquals(listOf(0x045e, 0x028e), listOf(events.getInt(264), events.getInt(268)))
            val input = ByteArray(events.limit() - 280 - size).also { events.position(280 + size).get(it) }
            assertContentEquals(bytes("0c 00 00 00 03 00 01 02 03"), input)
        } finally {
            device.delete()
        }
    }

    // The report has to be as long as its description says, or Linux ignores it.
    @Test
    fun describesTheWholeReport() {
        val device = File.createTempFile("uhid", null)
        try {
            VirtualPad(device).close()
            val events = device.readBytes()
            var at = 280
            var size = 0
            var count = 0
            var bits = 0
            while (at < events.size) {
                val prefix = events[at].toInt() and 0xff
                val value = events.getOrElse(at + 1) { 0 }.toInt() and 0xff
                when (prefix and 0xfc) {
                    0x74 -> size = value
                    0x94 -> count = value
                    0x80 -> bits += size * count
                }
                at += 1 + (prefix and 3)
            }
            val report = VirtualPad.report(List(11) { false }, 0, 0, 0, 0, 0, 0, 0, 0)
            assertEquals(report.size * 8, bits)
        } finally {
            device.delete()
        }
    }
}
