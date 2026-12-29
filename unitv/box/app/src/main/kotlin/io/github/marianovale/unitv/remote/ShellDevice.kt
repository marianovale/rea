package io.github.marianovale.unitv.remote

import java.io.IOException
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

// What the HTTP API needs from the box.
interface Device {
    fun status(): Map<String, Any?>
    fun apps(): List<String>
    fun key(name: String?)
    fun text(value: String?)
    fun launch(pkg: String?)
    fun reconnect(): String
}

// A shell on the box with the `shell` user's rights, which is what lets
// `input` and `monkey` inject keys into other apps.
interface Shell {
    // Whether commands can run now. Right after a boot, adb is still connecting.
    val connected: Boolean

    // Runs a command and returns its stdout; throws IOException on failure.
    fun run(command: String): String

    // Starts a long-running command; closing the handle stops it.
    fun start(command: String): ShellProcess

    fun reconnect(): String
}

// Text as a single word of a shell command.
fun String.shellQuoted(): String = "'" + replace("'", "'\\''") + "'"

// A long-running command on the box.
interface ShellProcess : AutoCloseable {
    // Whether the command has ended.
    val exited: Boolean

    // The last part of what it printed, for error messages.
    val output: String
}

// A connection to a program that stays running on the box and presses keys: the
// app's own injector or `monkey --port`. Both take monkey's commands, one line
// each, and send() throws IOException unless the answer is "OK".
interface KeyLink : AutoCloseable {
    // Returns what the helper adds to its "OK", usually nothing.
    fun send(command: String): String

    fun setReadTimeout(ms: Int) {}
}

private val LAUNCHER_CATEGORIES = listOf(
    "android.intent.category.LEANBACK_LAUNCHER",
    "android.intent.category.LAUNCHER",
)

const val MONKEY_PORT = 1080

// Drives the box through a shell. Starting `input` for each press costs about
// a second on the UniTV (it is a fresh JVM), so a helper that stays running
// presses the keys: this app's own injector or, if that cannot start, Android's
// `monkey --port`. The helper is started in the background by startFastKeys();
// until it answers, and whenever it fails, keys use `input keyevent`, so a
// press never waits for it to start.
class ShellDevice(
    private val shell: Shell,
    private val clock: () -> Long = System::currentTimeMillis,
    private val pause: (Long) -> Unit = Thread::sleep,
    // Starts the app's own key injector. Null leaves only monkey.
    private val openInjector: (() -> KeyLink)? = null,
    private val connectMonkey: (port: Int, readTimeoutMs: Int) -> KeyLink = MonkeyChannel::connect,
    private val log: (String) -> Unit = {},
) : Device {
    // Input runs one command at a time so presses reach the box in order.
    private val inputLock = Any()
    @Volatile private var fastLink: KeyLink? = null
    @Volatile private var helper = ""
    private var monkeyProcess: ShellProcess? = null

    private var keeper: Thread? = null
    private val wakeKeeper = Semaphore(0)
    @Volatile private var retryMs = FIRST_RETRY_MS

    // For the status screen: whether the fast path is up, why it is not,
    // and how the last press went.
    val fastKeysReady: Boolean get() = fastLink != null

    @Volatile var fastKeysError = ""
        private set

    @Volatile private var injectorError = ""

    @Volatile var lastKey = ""
        private set

    override fun status(): Map<String, Any?> {
        val lines = shell.run(
            "getprop ro.product.manufacturer; getprop ro.product.model; getprop ro.build.version.release",
        ).lines().map { it.trim() }
        return mapOf(
            "manufacturer" to lines.getOrElse(0) { "" },
            "model" to lines.getOrElse(1) { "" },
            "android" to lines.getOrElse(2) { "" },
            "onBox" to true,
        )
    }

    override fun apps(): List<String> {
        val found = sortedSetOf<String>()
        for (category in LAUNCHER_CATEGORIES) {
            try {
                found += parseActivityPackages(
                    shell.run(
                        "cmd package query-activities --brief -a android.intent.action.MAIN -c $category",
                    ),
                )
            } catch (_: IOException) {
                // Older Android lacks `cmd package`; fall back to pm below.
            }
        }
        if (found.isEmpty()) found += parsePackageList(shell.run("pm list packages -3"))
        return found.toList()
    }

    override fun key(name: String?) {
        val code = KEYS[name] ?: throw IllegalArgumentException("unknown key: $name")
        input("key $name", listOf("press $code"), "input keyevent $code")
    }

    override fun text(value: String?) {
        val typed = toMonkeyTypeCommands(value)
        input("text", typed, toInputTextCommand(value))
    }

    override fun launch(pkg: String?) {
        require(isValidPackage(pkg)) { "invalid package" }
        val categories = LAUNCHER_CATEGORIES.joinToString(" ") { "-c $it" }
        val output = synchronized(inputLock) {
            shell.run("monkey -p $pkg $categories 1 2>&1")
        }
        if (Regex("monkey aborted|No activities found", RegexOption.IGNORE_CASE).containsMatchIn(output)) {
            throw IOException("$pkg has no launchable activity")
        }
    }

    override fun reconnect(): String {
        synchronized(inputLock) { closeFastKeys() }
        retryMs = FIRST_RETRY_MS
        return shell.reconnect().also { wakeKeeper.release() }
    }

    // Keeps the fast path open in the background for as long as the app runs.
    fun startFastKeys() {
        synchronized(this) {
            if (keeper?.isAlive == true) return
            keeper = thread(name = "fast-keys", isDaemon = true) {
                try {
                    while (true) wakeKeeper.tryAcquire(keepFastKeys(), TimeUnit.MILLISECONDS)
                } catch (_: InterruptedException) {
                    // close() was called.
                }
            }
        }
    }

    // Opens the fast path if it is not open, and returns how long to wait
    // before looking again. A failed attempt starts several JVMs, which is
    // heavy for the box, so attempts that keep failing get further apart.
    fun keepFastKeys(): Long {
        if (!shell.connected) return 1_000
        if (ensureFastKeys()) {
            retryMs = FIRST_RETRY_MS
            return 2_000
        }
        return retryMs.also { retryMs = minOf(it * 2, LAST_RETRY_MS) }
    }

    fun close() {
        synchronized(this) {
            keeper?.interrupt()
            keeper = null
        }
        synchronized(inputLock) { closeFastKeys() }
    }

    // Opens the fast path if it is not open. Returns whether it is.
    fun ensureFastKeys(): Boolean {
        if (fastLink != null) return true
        val started = clock()
        return try {
            val injector = startInjector()
            val (link, process) = if (injector != null) injector to null else openMonkey()
            synchronized(inputLock) {
                fastLink = link
                monkeyProcess = process
                helper = if (injector != null) INJECTOR else "monkey"
            }
            fastKeysError = ""
            log("$helper ready in ${clock() - started} ms")
            true
        } catch (error: IOException) {
            fastKeysError = listOf(injectorError, error.message ?: error.javaClass.simpleName)
                .filter { it.isNotEmpty() }.joinToString("; ")
            log("fast keys unavailable after ${clock() - started} ms: $fastKeysError")
            false
        }
    }

    private fun startInjector(): KeyLink? {
        val open = openInjector ?: return null
        return try {
            val link = open()
            link.setReadTimeout(KEY_TIMEOUT_MS)
            injectorError = ""
            link
        } catch (error: IOException) {
            injectorError = error.message ?: error.javaClass.simpleName
            log("injector unavailable: $injectorError")
            null
        }
    }

    private fun input(label: String, fast: List<String>?, slow: String) {
        synchronized(inputLock) {
            val started = clock()
            val path = if (fast != null && sendFast(fast)) helper else {
                shell.run(slow)
                "input"
            }
            lastKey = "${clock() - started} ms ($path)"
            log("$label: $lastKey")
        }
    }

    // Sends the commands in order. Returns false when nothing reached the
    // box, so the caller can fall back; throws when only part was sent,
    // because repeating it another way would duplicate input.
    private fun sendFast(commands: List<String>): Boolean {
        val link = fastLink ?: return false
        var sent = 0
        try {
            for (command in commands) {
                link.send(command)
                sent += 1
            }
            return true
        } catch (error: IOException) {
            // The keeper opens it again.
            closeFastKeys()
            fastKeysError = error.message ?: error.javaClass.simpleName
            log("$helper failed: $fastKeysError")
            if (sent > 0) throw IOException("input interrupted after $sent steps: ${error.message}", error)
            return false
        }
    }

    // Reuses a monkey that is already listening (left from an earlier run);
    // otherwise stops any stray one, which would hold the port, and starts a
    // new one. Monkey can take a long time to start on a slow box with little
    // free memory: it starts a JVM and, on the first connection, hooks into
    // accessibility. A monkey that is still starting is waited for, and one
    // that exits is reported with what it printed.
    private fun openMonkey(): Pair<KeyLink, ShellProcess?> {
        probeMonkey()?.let { return it to null }
        try {
            // The brackets keep the pattern from matching this shell's own
            // command line.
            shell.run("pkill -f com.android.commands.monke[y]")
        } catch (_: IOException) {
            // There was none to stop.
        }
        val process = shell.start("monkey --port $MONKEY_PORT")
        val deadline = clock() + STARTUP_TIMEOUT_MS
        var lastError: IOException? = null
        while (clock() < deadline) {
            try {
                val link = probeMonkey(quiet = false)
                if (link != null) return link to process
            } catch (error: IOException) {
                lastError = error
            }
            if (process.exited) {
                process.close()
                throw IOException("monkey exited: ${process.output.lastLine().ifEmpty { "no output" }}")
            }
            pause(500)
        }
        process.close()
        val printed = process.output.lastLine()
        throw lastError ?: IOException(
            "monkey did not answer in ${STARTUP_TIMEOUT_MS / 1000} s" + if (printed.isEmpty()) "" else " ($printed)",
        )
    }

    // Connects and checks that monkey answers. Returns null when nothing
    // listens; with quiet = false, an answer that never comes throws.
    private fun probeMonkey(quiet: Boolean = true): KeyLink? {
        val link = try {
            connectMonkey(MONKEY_PORT, ANSWER_TIMEOUT_MS)
        } catch (_: IOException) {
            return null
        }
        try {
            link.send("getvar build.version.release")
            link.setReadTimeout(KEY_TIMEOUT_MS)
            return link
        } catch (error: IOException) {
            runCatching { link.close() }
            if (quiet) return null
            throw error
        }
    }

    // What the TV shows under "Diagnóstico" about the keys: how they are pressed,
    // then what the box says about the helpers and memory. Kept short so that
    // all of it fits on the screen.
    fun diagnose(): String = buildString {
        append("Modo rápido: ").append(if (fastKeysReady) "pronto ($helper)" else fastKeysError.ifEmpty { "iniciando" })
        if (fastKeysReady && injectorError.isNotEmpty()) append("\nInjetor: ").append(injectorError)
        append("\nLeitura do controle: ").append(gamepads())
        for ((label, command) in DIAGNOSTICS) {
            val result = try {
                shell.run("($command) 2>&1; true").trim().ifEmpty { "(nada)" }
            } catch (error: IOException) {
                "erro: ${error.message}"
            }
            append("\n$label:").append(if ('\n' in result) "\n" else " ").append(result)
        }
    }

    // Only the injector reads the game controllers.
    private fun gamepads(): String = synchronized(inputLock) {
        val injector = fastLink?.takeIf { helper == INJECTOR } ?: return "precisa do injetor"
        try {
            injector.send("gamepads")
        } catch (error: IOException) {
            "erro: ${error.message}"
        }
    }

    private fun closeFastKeys() {
        runCatching { fastLink?.close() }
        fastLink = null
        runCatching { monkeyProcess?.close() }
        monkeyProcess = null
    }

    private companion object {
        const val INJECTOR = "injetor"
        const val STARTUP_TIMEOUT_MS = 90_000
        const val ANSWER_TIMEOUT_MS = 30_000
        const val KEY_TIMEOUT_MS = 5_000

        const val FIRST_RETRY_MS = 15_000L
        const val LAST_RETRY_MS = 600_000L

        // The brackets keep grep from finding itself.
        val DIAGNOSTICS = listOf(
            "Processos" to "ps -A -o pid,etime,args | grep -E '[m]onkey|[I]njector'",
            // How firmware for Allwinner chips keeps apps from starting by themselves.
            "Bloqueio de apps pelo box" to
                "getprop | grep -iE '[a]wbms|low_ram'; dumpsys background | grep -iE 'version|enable|skip|white|unitv' | cut -c1-160 | head -n 8",
            "Kernel" to "uname -r",
            "Memória" to "grep -E '^(Mem(Total|Available)|Swap(Total|Free)):' /proc/meminfo",
        )

        fun String.lastLine() = trim().lines().lastOrNull { it.isNotBlank() }?.trim()?.take(200).orEmpty()
    }
}
