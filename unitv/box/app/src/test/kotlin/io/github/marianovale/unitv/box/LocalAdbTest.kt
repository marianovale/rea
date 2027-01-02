package io.github.marianovale.unitv.box

import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.io.path.createTempDirectory
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

// Runs LocalAdb and InjectorLink against a stand-in for the box's adbd, over
// a real socket and the real adb protocol.
class LocalAdbTest {
    private val keys: File = createTempDirectory("unitv-adb").toFile()
    private var adbd: FakeAdbd? = null
    private var adb: LocalAdb? = null

    @AfterTest
    fun stop() {
        adb?.close()
        adbd?.close()
        keys.deleteRecursively()
    }

    private fun connect(onCommand: FakeCommand.(String) -> Unit): LocalAdb {
        val server = FakeAdbd(onCommand).also { adbd = it }
        val local = LocalAdb(keys, server.port).also { adb = it }
        assertEquals(false, local.connected)
        local.connect()
        waitFor { local.connected }
        assertEquals(LocalAdb.State.READY, local.state)
        return local
    }

    private fun waitFor(condition: () -> Boolean) {
        val deadline = System.nanoTime() + 10_000_000_000
        while (!condition()) {
            assertTrue(System.nanoTime() < deadline, "timed out")
            Thread.sleep(10)
        }
    }

    @Test
    fun runsCommandsAndReportsFailures() {
        val local = connect { command ->
            if (command == "uname -n") {
                out("localhost\n")
                exit(0)
            } else {
                err("sh: $command: not found\n")
                exit(127)
            }
        }
        assertEquals("localhost\n", local.run("uname -n"))
        val error = assertFailsWith<IOException> { local.run("nope") }
        assertEquals("sh: nope: not found", error.message)
        assertEquals("localhost\n", local.run("uname -n"), "a failing command keeps the session")
    }

    @Test
    fun tellsWhetherAdbAsksAStrangerForPermission() {
        val open = FakeAdbd { error("no command") }.also { adbd = it }
        assertEquals(false, LocalAdb(keys, open.port).asksPermission())

        fun answering(answer: String) = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
            thread(isDaemon = true) {
                server.accept().use {
                    it.getInputStream().readNBytes(24 + 7)
                    it.getOutputStream().write(answer.toByteArray() + ByteArray(20))
                }
            }
            LocalAdb(keys, server.localPort).asksPermission()
        }
        assertEquals(true, answering("AUTH"))
        assertFailsWith<IOException> { answering("HTTP") }
        assertEquals(emptyList(), keys.list()?.toList(), "it needs no key")
    }

    @Test
    fun pressesKeysThroughTheInjectorInTheApk() {
        val commands = CopyOnWriteArrayList<String>()
        val pressed = CopyOnWriteArrayList<String?>()
        val local = connect { command ->
            commands += command
            // What Android prints around the answers, split at odd places.
            err("WARNING: linker: unsupported flags\n")
            out("app_process: some notice\nREA")
            out("DY\n")
            while (true) {
                val line = readLine().also { pressed += it } ?: break
                when {
                    "NOPE" in line -> out("ERROR SecurityException: not allowed\n")
                    line == "gamepads" -> "OK sem botões\n".toByteArray().forEach { out(byteArrayOf(it)) }
                    else -> out("OK\n")
                }
            }
            exit(0)
        }

        val link = local.startInjector("/data/app/unitv-x==/base.apk")
        link.setReadTimeout(5_000)
        link.send("press KEYCODE_HOME")
        val error = assertFailsWith<IOException> { link.send("press NOPE") }
        assertEquals("injector: SecurityException: not allowed", error.message)
        assertEquals("", link.send("type oi"))
        assertEquals("sem botões", link.send("gamepads"))
        link.close()

        waitFor { pressed.size == 5 }
        assertEquals(listOf("press KEYCODE_HOME", "press NOPE", "type oi", "gamepads", null), pressed.toList())
        assertEquals(
            listOf(
                "export CLASSPATH='/data/app/unitv-x==/base.apk'; " +
                    "exec app_process / io.github.marianovale.unitv.injector.Injector",
            ),
            commands.toList(),
        )
    }

    @Test
    fun saysWhyTheInjectorDidNotStart() {
        val local = connect { command ->
            if ("broken" in command) err("Error: could not find class\n")
            exit(134)
        }
        val broken = assertFailsWith<IOException> { local.startInjector("/broken.apk") }
        assertEquals("injector ended with code 134: Error: could not find class", broken.message)
        val silent = assertFailsWith<IOException> { local.startInjector("/x.apk") }
        assertEquals("injector ended with code 134", silent.message)
    }

    @Test
    fun givesUpOnAnInjectorThatStopsAnswering() {
        val local = connect {
            out("READY\n")
            while (readLine() != null) Unit
        }
        val link = local.startInjector("/x.apk")
        link.setReadTimeout(200)
        val error = assertFailsWith<IOException> { link.send("press KEYCODE_HOME") }
        assertTrue("did not answer" in error.message.orEmpty(), error.message)
        assertNull(runCatching { link.close() }.exceptionOrNull())
    }
}

// One command running on the stand-in, with adb's shell protocol around it.
private class FakeCommand(private val write: (id: Int, data: ByteArray) -> Unit) {
    val stdin = LinkedBlockingQueue<String>()
    private val pending = StringBuilder()

    fun out(text: String) = out(text.toByteArray())

    fun out(bytes: ByteArray) = write(1, bytes)

    fun err(text: String) = write(2, text.toByteArray())

    fun exit(code: Int) = write(3, byteArrayOf(code.toByte()))

    // The next line the client sent, or null once it closed the stream.
    fun readLine(): String? {
        while ('\n' !in pending) {
            val more = stdin.poll(10, TimeUnit.SECONDS) ?: error("no input")
            if (more == CLOSED) return null
            pending.append(more)
        }
        val line = pending.substring(0, pending.indexOf("\n"))
        pending.delete(0, line.length + 1)
        return line
    }

    companion object {
        const val CLOSED = "\u0000closed"
    }
}

// Speaks enough of adb's protocol for one client: it accepts any key and runs
// each `shell,v2,raw:` stream through [onCommand].
private class FakeAdbd(private val onCommand: FakeCommand.(String) -> Unit) : AutoCloseable {
    private val server = ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))
    private val streams = ConcurrentHashMap<Int, FakeCommand>()
    private var client: Socket? = null

    val port: Int get() = server.localPort

    init {
        thread(name = "fake-adbd", isDaemon = true) {
            try {
                serve(server.accept().also { client = it })
            } catch (_: IOException) {
                // The test closed one side.
            }
        }
    }

    override fun close() {
        server.close()
        client?.close()
    }

    private fun serve(socket: Socket) {
        val input = DataInputStream(socket.getInputStream())
        while (true) {
            val header = ByteArray(24).also {
                try {
                    input.readFully(it)
                } catch (_: EOFException) {
                    return
                }
            }
            val fields = ByteBuffer.wrap(header).order(ByteOrder.LITTLE_ENDIAN)
            val command = fields.int
            val theirs = fields.int
            val ours = fields.int
            val payload = ByteArray(fields.int).also { input.readFully(it) }
            when (command) {
                CNXN -> send(socket, CNXN, 0x01000001, 1 shl 20, "device::features=shell_v2,cmd\u0000".toByteArray())
                OPEN -> open(socket, theirs, String(payload).trimEnd('\u0000'))
                WRTE -> {
                    // Shell packets: id, little-endian length, data.
                    streams[ours]?.stdin?.put(String(payload, 5, payload.size - 5))
                    send(socket, OKAY, ours, theirs)
                }
                CLSE -> streams.remove(ours)?.stdin?.put(FakeCommand.CLOSED)
            }
        }
    }

    private fun open(socket: Socket, theirs: Int, service: String) {
        val ours = theirs + 1_000
        val stream = FakeCommand { id, data ->
            val packet = ByteBuffer.allocate(5 + data.size).order(ByteOrder.LITTLE_ENDIAN)
            packet.put(id.toByte()).putInt(data.size).put(data)
            runCatching { send(socket, WRTE, ours, theirs, packet.array()) }
        }
        streams[ours] = stream
        send(socket, OKAY, ours, theirs)
        thread(name = "fake-command", isDaemon = true) {
            stream.onCommand(service.removePrefix("shell,v2,raw:"))
            runCatching { send(socket, CLSE, ours, theirs) }
        }
    }

    private fun send(socket: Socket, command: Int, arg0: Int, arg1: Int, payload: ByteArray = ByteArray(0)) {
        val header = ByteBuffer.allocate(24).order(ByteOrder.LITTLE_ENDIAN)
        header.putInt(command).putInt(arg0).putInt(arg1).putInt(payload.size)
        header.putInt(payload.sumOf { it.toInt() and 0xff }).putInt(command.inv())
        val message = ByteArrayOutputStream().apply {
            write(header.array())
            write(payload)
        }
        synchronized(this) { socket.getOutputStream().write(message.toByteArray()) }
    }

    private companion object {
        const val CNXN = 0x4e584e43
        const val OPEN = 0x4e45504f
        const val OKAY = 0x59414b4f
        const val CLSE = 0x45534c43
        const val WRTE = 0x45545257
    }
}
