package io.github.marianovale.unitv.injector

import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder

// A game controller that exists only in software: Linux creates it from what is
// written to /dev/uhid, which adb's `shell` user may do, and every app sees it
// as a real one. It says it is an Xbox 360 pad, because Android 10 knows where
// each button and stick of that one is, and does not know the newer pads.
class VirtualPad(device: File = File("/dev/uhid")) : AutoCloseable {
    // Linux also sends events back, about who is using the pad. It drops them
    // when nobody reads them.
    private val uhid = RandomAccessFile(device, "rw")

    init {
        // struct uhid_create2_req
        write(
            event(CREATE, 276 + DESCRIPTOR.size) {
                position(position() + 128 + 64 + 64)
                putShort(DESCRIPTOR.size.toShort())
                putShort(BUS_USB)
                putInt(0x045e)
                putInt(0x028e)
                putInt(0) // version
                putInt(0) // country
                put(DESCRIPTOR)
            }.also { NAME.copyInto(it, 4) },
        )
    }

    fun send(report: ByteArray) {
        // struct uhid_input2_req
        write(event(INPUT, 2 + report.size) { putShort(report.size.toShort()).put(report) })
    }

    // The pad is gone as soon as the file is closed.
    override fun close() = uhid.close()

    // Each write is one event.
    private fun write(event: ByteArray) {
        try {
            uhid.write(event)
        } catch (error: Throwable) {
            uhid.close()
            throw error
        }
    }

    companion object {
        private const val CREATE = 11
        private const val INPUT = 12
        private const val BUS_USB: Short = 3

        // The name Linux gives the real one.
        private val NAME = "Microsoft X-Box 360 pad".toByteArray()

        private fun event(type: Int, size: Int, fill: ByteBuffer.() -> Unit): ByteArray =
            ByteBuffer.allocate(4 + size).order(ByteOrder.LITTLE_ENDIAN).putInt(type).apply(fill).array()

        // The state of the whole pad, laid out as DESCRIPTOR says. [buttons] are
        // A, B, X, Y, LB, RB, View, Menu, Xbox, left stick and right stick; [x]
        // and [y] are the D-pad, from -1 to 1; right and down are positive. The
        // triggers go from 0 to 1023.
        fun report(
            buttons: List<Boolean>,
            x: Int,
            y: Int,
            leftX: Short,
            leftY: Short,
            rightX: Short,
            rightY: Short,
            leftTrigger: Short,
            rightTrigger: Short,
        ): ByteArray = ByteBuffer.allocate(15).order(ByteOrder.LITTLE_ENDIAN)
            .putShort(buttons.foldRightIndexed(0) { i, on, bits -> if (on) bits or (1 shl i) else bits }.toShort())
            .put(DPAD[(y + 1) * 3 + x + 1])
            .putShort(leftX).putShort(leftY).putShort(rightX).putShort(rightY)
            .putShort(leftTrigger).putShort(rightTrigger)
            .array()

        // Eight directions clockwise from up; 8 is none.
        private val DPAD = byteArrayOf(7, 0, 1, 6, 8, 2, 5, 4, 3)

        // What each bit of a report is, in the language of USB HID. Linux numbers
        // the buttons of a game pad in a fixed order, with gaps for ones that this
        // pad does not have.
        private val DESCRIPTOR = bytes(
            """
            05 01 09 05 a1 01
              05 09 09 01 09 02 09 04 09 05 09 07 09 08 09 0b 09 0c 09 0d 09 0e 09 0f
              15 00 25 01 75 01 95 0b 81 02
              95 05 81 03
              05 01 09 39 15 00 25 07 35 00 46 3b 01 65 14 75 04 95 01 81 42
              65 00 45 00 81 03
              09 30 09 31 09 33 09 34 16 00 80 26 ff 7f 75 10 95 04 81 02
              09 32 09 35 15 00 26 ff 03 95 02 81 02
            c0
            """,
        )

        private fun bytes(hex: String) =
            hex.split(' ', '\n').filter { it.isNotEmpty() }.map { it.toInt(16).toByte() }.toByteArray()
    }
}
