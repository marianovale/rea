package io.github.marianovale.unitv.box

import dadb.AdbKeyPair
import dadb.AdbShellPacket
import dadb.Dadb
import dadb.InstallResult
import io.github.marianovale.unitv.injector.Injector
import io.github.marianovale.unitv.remote.KeyLink
import io.github.marianovale.unitv.remote.Shell
import io.github.marianovale.unitv.remote.ShellProcess
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.File
import java.io.IOException
import java.net.ConnectException
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.concurrent.thread

// The box's own adbd, reached over its loopback address. An app cannot inject
// keys into other apps, but adb's `shell` user can, so the app connects to
// network adb on the same box exactly like the computer used to. The first
// connection shows "Allow USB debugging?" on the TV.
class LocalAdb(private val keyDir: File, private val port: Int = 5555) : Shell {
    enum class State { CONNECTING, WAITING_FOR_APPROVAL, NO_NETWORK_ADB, READY, FAILED }

    @Volatile var state = State.CONNECTING
        private set

    @Volatile var detail = ""
        private set

    private val lock = Any()
    @Volatile private var dadb: Dadb? = null
    private var connector: Thread? = null

    override val connected: Boolean get() = dadb != null

    // Connects in the background and keeps retrying, because the handshake
    // blocks until someone answers the prompt on the TV.
    fun connect() {
        synchronized(lock) {
            if (connector?.isAlive == true || dadb != null) return
            connector = thread(name = "adb-connect", isDaemon = true) { connectLoop() }
        }
    }

    fun close() {
        synchronized(lock) {
            connector?.interrupt()
            connector = null
            runCatching { dadb?.close() }
            dadb = null
        }
    }

    override fun reconnect(): String {
        close()
        state = State.CONNECTING
        connect()
        return "reconnecting to adb on the box"
    }

    override fun run(command: String): String {
        // Decoded only once complete: a packet can end in the middle of an
        // accented letter.
        val output = ByteArrayOutputStream()
        val errors = ByteArrayOutputStream()
        val exitCode = try {
            ready().openShell(command).use { stream ->
                var exit: AdbShellPacket.Exit? = null
                while (exit == null) {
                    when (val packet = stream.read()) {
                        is AdbShellPacket.StdOut -> output.write(packet.payload)
                        is AdbShellPacket.StdError -> errors.write(packet.payload)
                        is AdbShellPacket.Exit -> exit = packet
                    }
                }
                exit.payload[0].toInt()
            }
        } catch (error: IOException) {
            lost(error)
            throw error
        }
        if (exitCode != 0) {
            val message = errors.toString().ifBlank { output.toString() }.trim()
            throw IOException(message.ifEmpty { "exit code $exitCode" })
        }
        return output.toString()
    }

    override fun start(command: String): ShellProcess {
        val stream = try {
            ready().openShell(command)
        } catch (error: IOException) {
            lost(error)
            throw error
        }
        val process = object : ShellProcess {
            @Volatile override var exited = false
            private val printed = StringBuilder()

            override val output: String
                get() = synchronized(printed) { printed.toString() }

            fun append(bytes: ByteArray) = synchronized(printed) {
                printed.append(String(bytes))
                if (printed.length > 4_000) printed.delete(0, printed.length - 2_000)
            }

            override fun close() {
                runCatching { stream.close() }
            }
        }
        // Keep reading so the command never blocks on a full pipe, and keep
        // the end of what it prints for error messages.
        thread(name = "adb-shell", isDaemon = true) {
            try {
                while (true) {
                    when (val packet = stream.read()) {
                        is AdbShellPacket.Exit -> break
                        else -> process.append(packet.payload)
                    }
                }
            } catch (_: Exception) {
            } finally {
                process.exited = true
            }
        }
        return process
    }

    // Starts the key injector that ships in this app's APK, and waits for it.
    fun startInjector(apkPath: String): KeyLink {
        val stream = try {
            ready().openShell("export CLASSPATH='$apkPath'; exec app_process / ${Injector::class.java.name}")
        } catch (error: IOException) {
            lost(error)
            throw error
        }
        val link = InjectorLink(stream)
        try {
            link.awaitReady(INJECTOR_START_MS)
        } catch (error: IOException) {
            runCatching { link.close() }
            throw error
        }
        return link
    }

    // Installs an app, or updates it. When it is this one, Android stops it once
    // it is swapped, so this may not return.
    fun install(apk: File) {
        val result = try {
            ready().install(apk, "-r")
        } catch (error: IOException) {
            lost(error)
            throw error
        }
        if (result is InstallResult.Failure) throw IOException(result.reason.trim())
    }

    // Whether adb asks for permission before it obeys a stranger. No setting of
    // the box tells it for sure, so this greets adb without a key and hangs up at
    // its answer, before the TV has anything to show.
    fun asksPermission(): Boolean = Socket().use { socket ->
        socket.connect(InetSocketAddress("127.0.0.1", port), 3_000)
        socket.soTimeout = 3_000
        val greeting = "host::\u0000".toByteArray()
        val message = ByteBuffer.allocate(24 + greeting.size).order(ByteOrder.LITTLE_ENDIAN)
        message.putInt(CONNECT).putInt(0x01000000).putInt(4096)
        message.putInt(greeting.size).putInt(greeting.sumOf { it.toInt() }).putInt(CONNECT.inv()).put(greeting)
        socket.getOutputStream().write(message.array())
        val answer = ByteArray(4).also { DataInputStream(socket.getInputStream()).readFully(it) }
        when (val command = String(answer)) {
            "CNXN" -> false
            "AUTH", "STLS" -> true
            else -> throw IOException("adb answered $command")
        }
    }

    private fun ready(): Dadb {
        dadb?.let { return it }
        throw IOException(
            when (state) {
                State.WAITING_FOR_APPROVAL -> "unauthorized: allow USB debugging in the prompt on the TV"
                State.NO_NETWORK_ADB -> "network adb is off on the box (port $port refused)"
                else -> "adb on the box is not connected yet${if (detail.isNotEmpty()) ": $detail" else ""}"
            },
        )
    }

    // A failed call may mean the session dropped (adbd restarted, debugging
    // turned off), so it is reopened in the background; the call still fails
    // so the phone shows why.
    private fun lost(error: IOException) {
        synchronized(lock) {
            val current = dadb ?: return
            runCatching { current.close() }
            dadb = null
            state = State.CONNECTING
            detail = error.message ?: ""
        }
        connect()
    }

    private fun connectLoop() {
        var delayMs = 2_000L
        while (!Thread.currentThread().isInterrupted) {
            state = State.CONNECTING
            val approval = thread(isDaemon = true) {
                // A handshake still open after a few seconds is waiting for
                // someone to answer the prompt on the TV.
                try {
                    Thread.sleep(3_000)
                    if (state == State.CONNECTING) state = State.WAITING_FOR_APPROVAL
                } catch (_: InterruptedException) {
                }
            }
            try {
                val connection = Dadb.create("127.0.0.1", port, keyPair(), connectTimeout = 3_000)
                connection.supportsFeature("shell_v2") // forces the handshake
                approval.interrupt()
                synchronized(lock) {
                    if (Thread.currentThread().isInterrupted) {
                        connection.close()
                        return
                    }
                    dadb = connection
                    connector = null
                    state = State.READY
                    detail = ""
                }
                return
            } catch (error: Exception) {
                approval.interrupt()
                val refused = generateSequence<Throwable>(error) { it.cause }.any { it is ConnectException }
                state = if (refused) State.NO_NETWORK_ADB else State.FAILED
                detail = error.message ?: error.javaClass.simpleName
            }
            try {
                Thread.sleep(delayMs)
            } catch (_: InterruptedException) {
                return
            }
            // A rejected prompt should not pop up again every two seconds.
            delayMs = minOf(delayMs * 2, 30_000L)
        }
    }

    // The key pair is this app's identity to adbd; keeping it means the
    // "always allow" answer on the TV survives restarts.
    private fun keyPair(): AdbKeyPair {
        val privateKey = File(keyDir, "adbkey")
        val publicKey = File(keyDir, "adbkey.pub")
        if (!privateKey.exists() || !publicKey.exists()) AdbKeyPair.generate(privateKey, publicKey)
        return AdbKeyPair.read(privateKey, publicKey)
    }

    private companion object {
        // Starting a JVM is slow on a box that is short of memory.
        const val INJECTOR_START_MS = 45_000

        // "CNXN" in adb's protocol.
        const val CONNECT = 0x4e584e43
    }
}
