package io.github.marianovale.unitv.box

import dadb.AdbShellPacket
import dadb.AdbShellStream
import io.github.marianovale.unitv.remote.MonkeyLink
import java.io.IOException
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

// Talks to an Injector started over adb: commands go to its stdin and each
// answer is one line on its stdout. A reader thread collects the answers,
// because adb streams have no read timeout of their own.
class InjectorLink(private val stream: AdbShellStream) : MonkeyLink {
    private val answers = LinkedBlockingQueue<String>()
    @Volatile private var timeoutMs = 0L
    @Volatile private var errors = ""

    init {
        thread(name = "injector-reader", isDaemon = true) {
            val pending = StringBuilder()
            try {
                while (true) {
                    when (val packet = stream.read()) {
                        is AdbShellPacket.StdOut -> {
                            pending.append(String(packet.payload))
                            while (true) {
                                val end = pending.indexOf("\n")
                                if (end < 0) break
                                val line = pending.substring(0, end).trim()
                                pending.delete(0, end + 1)
                                if (line.isNotEmpty()) answers.put(line)
                            }
                        }
                        is AdbShellPacket.StdError ->
                            errors = (errors + String(packet.payload)).takeLast(400)
                        is AdbShellPacket.Exit -> break
                    }
                }
            } catch (_: Exception) {
            }
            answers.put(ENDED)
        }
    }

    // Waits for the injector's JVM to start.
    fun awaitReady(ms: Int) {
        timeoutMs = ms.toLong()
        val line = answer()
        if (line != "READY") throw IOException("injector: $line")
    }

    override fun send(command: String) {
        stream.write("$command\n")
        val line = answer()
        if (!line.startsWith("OK")) throw IOException("injector: $line")
    }

    override fun setReadTimeout(ms: Int) {
        timeoutMs = ms.toLong()
    }

    // Closing stdin's stream ends the injector: it exits on end of input.
    override fun close() {
        stream.close()
    }

    private fun answer(): String {
        val line = answers.poll(timeoutMs, TimeUnit.MILLISECONDS)
        if (line == null) {
            close()
            throw IOException("injector did not answer in ${timeoutMs / 1000} s")
        }
        if (line == ENDED) {
            val reason = errors.trim().lines().lastOrNull { it.isNotBlank() }?.trim().orEmpty()
            throw IOException("injector ended${if (reason.isEmpty()) "" else ": ${reason.take(200)}"}")
        }
        return line
    }

    private companion object {
        const val ENDED = "\u0000ended"
    }
}
