package io.github.marianovale.unitv.box

import dadb.AdbShellPacket
import dadb.AdbShellStream
import io.github.marianovale.unitv.remote.KeyLink
import java.io.IOException
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

// Talks to an Injector started over adb: commands go to its stdin and each
// answer is one line on its stdout. A reader thread collects the answers,
// because adb streams have no read timeout of their own.
class InjectorLink(private val stream: AdbShellStream) : KeyLink {
    private val answers = LinkedBlockingQueue<String>()
    @Volatile private var timeoutMs = 0L

    // The last line that was not an answer, for error messages. Android may
    // print notices of its own, and that is where it says why a program did
    // not start.
    @Volatile private var printed = ""
    @Volatile private var ended = "injector ended"

    init {
        val stdout = Lines { if (it.substringBefore(' ') in ANSWERS) answers.put(it) else printed = it }
        val stderr = Lines { printed = it }
        thread(name = "injector-reader", isDaemon = true) {
            try {
                while (true) {
                    when (val packet = stream.read()) {
                        is AdbShellPacket.StdOut -> stdout.add(packet.payload)
                        is AdbShellPacket.StdError -> stderr.add(packet.payload)
                        is AdbShellPacket.Exit -> {
                            ended += " with code ${packet.payload[0].toInt() and 0xff}"
                            break
                        }
                    }
                }
            } catch (_: Exception) {
                // The stream or the whole adb session was closed.
            }
            answers.put(ENDED)
        }
    }

    // Waits for the injector's JVM to start.
    fun awaitReady(ms: Int) {
        setReadTimeout(ms)
        checkAnswer()
    }

    override fun send(command: String) {
        stream.write("$command\n")
        checkAnswer()
    }

    override fun setReadTimeout(ms: Int) {
        timeoutMs = ms.toLong()
    }

    // The injector exits when its stdin ends.
    override fun close() {
        stream.close()
    }

    private fun checkAnswer() {
        val line = answers.poll(timeoutMs, TimeUnit.MILLISECONDS)
        if (line == null || line == ENDED) {
            runCatching { close() }
            val what = if (line == null) "injector did not answer in ${timeoutMs / 1000} s" else ended
            throw IOException(if (printed.isEmpty()) what else "$what: ${printed.take(200)}")
        }
        if (line.startsWith("ERROR")) throw IOException("injector: ${line.removePrefix("ERROR").trim()}")
    }

    // Puts lines back together from packets that may split them anywhere.
    private class Lines(private val onLine: (String) -> Unit) {
        private val pending = StringBuilder()

        fun add(bytes: ByteArray) {
            pending.append(String(bytes))
            while (true) {
                val end = pending.indexOf("\n")
                if (end < 0) return
                val line = pending.substring(0, end).trim()
                pending.delete(0, end + 1)
                if (line.isNotEmpty()) onLine(line)
            }
        }
    }

    private companion object {
        // What Injector answers with; see there.
        val ANSWERS = setOf("READY", "OK", "ERROR")
        const val ENDED = ""
    }
}
