package io.github.marianovale.unitv.injector

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.experimental.inv

// The cable between the box and a pad.
interface PadPort {
    fun write(message: ByteArray)

    // The pad's next message, or null when it has nothing to say for now.
    fun read(): ByteArray?
}

// Talks to an Xbox One or Series pad over USB. Every message, in both
// directions, is a command, its options, a sequence number, the length of the
// rest, and the rest. The messages are the ones that Linux's xpad driver and
// Moonlight use.
class XboxPad(private val port: PadPort, private val product: Int) {
    private var sequence = 0
    private var startedAt = 0L
    private var guide = false
    private var input = ByteArray(INPUT_SIZE)

    // For "Diagnóstico": how many times the pad told its buttons, and the start
    // of the first message of each kind.
    @Volatile var inputs = 0
        private set
    private val heard = LinkedHashMap<Byte, String>()
    val messages: String get() = synchronized(heard) { heard.values.joinToString(", ") }

    // A pad says nothing about its buttons, and blinks, until it is started.
    fun start() {
        send(POWER_ON)
        if (product in USED_WITH_BLUETOOTH) send(LEAVE_BLUETOOTH)
        send(LIGHT_ON)
        send(AUTHENTICATION_DONE)
        startedAt = System.nanoTime()
    }

    // Waits for the pad's next message. Returns the state of the buttons as a
    // VirtualPad report when the message changes it.
    fun next(): ByteArray? {
        val message = port.read() ?: return null
        if (message.size < HEADER_SIZE) return null
        note(message)
        if (message[1].has(WANTS_ANSWER) && !message[1].has(IN_PIECES)) acknowledge(message)
        when (message[0]) {
            // It has just been switched on, or did not hear the first time.
            ANNOUNCE -> if (System.nanoTime() - startedAt > RESTART_NS) start()
            GUIDE -> if (message.size > HEADER_SIZE) {
                guide = message[4].has(0x01)
                return report()
            }
            INPUT -> if (message.size >= INPUT_SIZE) {
                input = message
                inputs++
                return report()
            }
        }
        return null
    }

    private fun send(message: ByteArray) {
        // Zero is not a valid sequence number.
        sequence = sequence % 255 + 1
        port.write(message.copyOf().also { it[2] = sequence.toByte() })
    }

    // Without this, the pad repeats the message and stops sending others like it.
    private fun acknowledge(message: ByteArray) {
        port.write(byteArrayOf(0x01, 0x20, message[2], 9, 0, message[0], 0x20, message[3], 0, 0, 0, 0, 0))
    }

    private fun note(message: ByteArray) {
        synchronized(heard) {
            if (heard.size < 6) heard.getOrPut(message[0]) { message.take(8).joinToString("") { "%02x".format(it) } }
        }
    }

    private fun report(): ByteArray {
        val first = input[4]
        val second = input[5]
        val buttons = listOf(
            first.has(0x10), // A
            first.has(0x20), // B
            first.has(0x40), // X
            first.has(0x80), // Y
            second.has(0x10), // LB
            second.has(0x20), // RB
            first.has(0x08), // View
            first.has(0x04), // Menu
            guide,
            second.has(0x40), // left stick
            second.has(0x80), // right stick
        )
        val x = (if (second.has(0x08)) 1 else 0) - (if (second.has(0x04)) 1 else 0)
        val y = (if (second.has(0x02)) 1 else 0) - (if (second.has(0x01)) 1 else 0)
        val axes = ByteBuffer.wrap(input).order(ByteOrder.LITTLE_ENDIAN)
        return VirtualPad.report(
            buttons,
            x,
            y,
            // On this pad up is positive; everywhere else, down is.
            leftX = axes.getShort(10),
            leftY = axes.getShort(12).inv(),
            rightX = axes.getShort(14),
            rightY = axes.getShort(16).inv(),
            leftTrigger = axes.getShort(6),
            rightTrigger = axes.getShort(8),
        )
    }

    private fun Byte.has(bits: Int) = toInt() and bits != 0

    private companion object {
        const val HEADER_SIZE = 4
        const val INPUT_SIZE = 18
        const val RESTART_NS = 1_000_000_000L

        // Options of a message.
        const val WANTS_ANSWER = 0x10
        const val IN_PIECES = 0x80

        // Commands from the pad.
        const val ANNOUNCE: Byte = 0x02
        const val GUIDE: Byte = 0x07
        const val INPUT: Byte = 0x20

        val POWER_ON = byteArrayOf(0x05, 0x20, 0, 0x01, 0x00)
        val LIGHT_ON = byteArrayOf(0x0a, 0x20, 0, 0x03, 0x00, 0x01, 0x14)
        val AUTHENTICATION_DONE = byteArrayOf(0x06, 0x20, 0, 0x02, 0x01, 0x00)

        // A pad last used over Bluetooth ignores POWER_ON alone.
        val LEAVE_BLUETOOTH = byteArrayOf(0x05, 0x20, 0, 0x0f, 0x06)
        val USED_WITH_BLUETOOTH = setOf(0x02ea, 0x02fe, 0x0b00, 0x0b05, 0x0b12, 0x0b13)
    }
}
