package io.github.marianovale.unitv.remote

import java.io.IOException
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
    // Runs a command and returns its stdout; throws IOException on failure.
    fun run(command: String): String

    // Starts a long-running command; closing the handle stops it.
    fun start(command: String): ShellProcess

    fun reconnect(): String
}

// A long-running command on the box.
interface ShellProcess : AutoCloseable {
    // Whether the command has ended.
    val exited: Boolean

    // The last part of what it printed, for error messages.
    val output: String
}

// One line-based command connection to `monkey --port`.
interface MonkeyLink : AutoCloseable {
    fun send(command: String)

    fun setReadTimeout(ms: Int) {}
}

private val LAUNCHER_CATEGORIES = listOf(
    "android.intent.category.LEANBACK_LAUNCHER",
    "android.intent.category.LAUNCHER",
)

// Ports to run monkey on, in order. On the UniTV V10 monkey has failed to
// bind 1080 with nothing else on it, so others are tried before giving up.
val MONKEY_PORTS = listOf(1080, 21080, 31080)

// Drives the box through a shell. Starting `input` for each press costs about
// a second on the UniTV (it is a fresh JVM), so a helper that stays running
// presses the keys: this app's own injector or, if that cannot start, Android's
// `monkey --port`. The helper is started in the background by startFastKeys();
// until it answers, and whenever it fails, keys use `input keyevent`, so a
// press never waits for it to start.
class ShellDevice(
    private val shell: Shell,
    private val fastKeys: Boolean = true,
    private val clock: () -> Long = System::currentTimeMillis,
    private val pause: (Long) -> Unit = Thread::sleep,
    // Starts the app's own key injector, which takes monkey's commands. Null
    // leaves only monkey.
    private val openInjector: (() -> MonkeyLink)? = null,
    private val connectMonkey: (host: String, port: Int, readTimeoutMs: Int) -> MonkeyLink = MonkeyChannel::connect,
    // Where monkey may listen. It binds to whatever the box's own host name
    // resolves to, which is normally, but not always, the loopback address.
    private val monkeyHosts: () -> List<String> = { listOf("127.0.0.1") },
    private val log: (String) -> Unit = {},
) : Device {
    // Input runs one command at a time so presses reach the box in order.
    private val inputLock = Any()
    @Volatile private var monkey: MonkeyLink? = null
    private var helper = "monkey"
    private var monkeyProcess: ShellProcess? = null
    private var keeper: Thread? = null

    // For the status screen: whether the fast path is up, why it is not,
    // and how the last press went.
    val fastKeysReady: Boolean get() = monkey != null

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
        synchronized(inputLock) { closeMonkey() }
        return shell.reconnect()
    }

    // Keeps monkey running in the background for as long as the app runs.
    fun startFastKeys() {
        if (!fastKeys) return
        synchronized(this) {
            if (keeper?.isAlive == true) return
            keeper = thread(name = "monkey-keeper", isDaemon = true) {
                while (!Thread.currentThread().isInterrupted) {
                    val delay = if (ensureMonkey()) 2_000L else 15_000L
                    try {
                        pause(delay)
                    } catch (_: InterruptedException) {
                        return@thread
                    }
                }
            }
        }
    }

    fun close() {
        synchronized(this) {
            keeper?.interrupt()
            keeper = null
        }
        synchronized(inputLock) { closeMonkey() }
    }

    // Opens the monkey channel if it is not open. Returns whether it is.
    fun ensureMonkey(): Boolean {
        if (monkey != null) return true
        val started = clock()
        return try {
            val injector = startInjector()
            val (link, process) = if (injector != null) injector to null else openMonkey()
            synchronized(inputLock) {
                monkey = link
                monkeyProcess = process
                helper = if (injector != null) "injetor" else "monkey"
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

    private fun startInjector(): MonkeyLink? {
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
        val link = monkey ?: return false
        var sent = 0
        try {
            for (command in commands) {
                link.send(command)
                sent += 1
            }
            return true
        } catch (error: IOException) {
            // The keeper starts a new session.
            closeMonkey()
            fastKeysError = error.message ?: error.javaClass.simpleName
            log("$helper failed: $fastKeysError")
            if (sent > 0) throw IOException("input interrupted after $sent steps: ${error.message}", error)
            return false
        }
    }

    // Reuses a monkey that is already listening (left from an earlier run);
    // otherwise stops any stray one, which would hold a port, and starts a
    // new one. Monkey can take a long time to start on a slow box with little
    // free memory: it starts a JVM and, on the first connection, hooks into
    // accessibility. A monkey that is still starting is waited for, one that
    // exits is reported with what it printed, and one that cannot bind its
    // port is tried on the next.
    private fun openMonkey(): Pair<MonkeyLink, ShellProcess?> {
        for (port in MONKEY_PORTS) probeMonkey(port)?.let { return it to null }
        // The brackets keep the pattern from matching this shell's own
        // command line.
        runCatching { shell.run("pkill -f com.android.commands.monke[y]") }
        var bindError = ""
        for (port in MONKEY_PORTS) {
            try {
                return startMonkey(port)
            } catch (error: PortUnavailable) {
                bindError = error.message.orEmpty()
                log("monkey could not use port $port: $bindError")
            }
        }
        throw IOException("monkey could not open ports ${MONKEY_PORTS.joinToString()}: $bindError")
    }

    private fun startMonkey(port: Int): Pair<MonkeyLink, ShellProcess> {
        val process = shell.start("monkey --port $port")
        val deadline = clock() + STARTUP_TIMEOUT_MS
        var lastError: IOException? = null
        while (clock() < deadline) {
            try {
                val link = probeMonkey(port, quiet = false)
                if (link != null) return link to process
            } catch (error: IOException) {
                lastError = error
            }
            if (process.exited) {
                process.close()
                val printed = process.output.lastLine().ifEmpty { "no output" }
                if (printed.contains("binding", ignoreCase = true)) throw PortUnavailable(printed)
                throw IOException("monkey exited: $printed")
            }
            pause(500)
        }
        process.close()
        val printed = process.output.lastLine()
        throw lastError ?: IOException(
            "monkey did not answer in ${STARTUP_TIMEOUT_MS / 1000} s" + if (printed.isEmpty()) "" else " ($printed)",
        )
    }

    private class PortUnavailable(message: String) : IOException(message)

    // Connects and checks that monkey answers. Returns null when nothing
    // listens; with quiet = false, an answer that never comes throws.
    private fun probeMonkey(port: Int, quiet: Boolean = true): MonkeyLink? {
        for (host in monkeyHosts()) {
            val link = try {
                connectMonkey(host, port, ANSWER_TIMEOUT_MS)
            } catch (_: IOException) {
                continue
            }
            try {
                link.send("getvar build.version.release")
                link.setReadTimeout(KEY_TIMEOUT_MS)
                return link
            } catch (error: IOException) {
                runCatching { link.close() }
                if (!quiet) throw error
            }
        }
        return null
    }

    // What the box says about monkey, for the TV's diagnostics: running
    // monkeys, who listens on its ports, name resolution and free memory.
    fun diagnose(): String = buildString {
        for ((label, command) in DIAGNOSTICS) {
            val result = try {
                shell.run("($command) 2>&1; true").trim().ifEmpty { "(nada)" }
            } catch (error: IOException) {
                "erro: ${error.message}"
            }
            append("$label:\n$result\n\n")
        }
        append("Modo rápido: ").append(if (fastKeysReady) "pronto ($helper)" else fastKeysError.ifEmpty { "iniciando" })
        if (fastKeysReady && injectorError.isNotEmpty()) append("\nInjetor: ").append(injectorError)
        monkeyProcess?.output?.trim()?.takeIf { it.isNotEmpty() }?.let { append("\nSaída do monkey: ").append(it.takeLast(300)) }
    }

    private fun closeMonkey() {
        runCatching { monkey?.close() }
        monkey = null
        runCatching { monkeyProcess?.close() }
        monkeyProcess = null
    }

    private companion object {
        const val STARTUP_TIMEOUT_MS = 90_000
        const val ANSWER_TIMEOUT_MS = 30_000
        const val KEY_TIMEOUT_MS = 5_000

        // Monkey binds to whatever "localhost" resolves to, so the checks
        // cover the name, the hosts file and a plain bind of the first port.
        val DIAGNOSTICS = listOf(
            "Processos monkey" to "ps -A -o pid,etime,args | grep -i [m]onkey",
            "Portas 1080/21080/31080 em uso" to "grep -iE ':(0438|5258|7968) ' /proc/net/tcp /proc/net/tcp6",
            "Nome do box" to "uname -n",
            "localhost" to "ping -c 1 -W 1 localhost | head -2",
            "Arquivo hosts" to "cat /system/etc/hosts",
            "Teste de abrir a porta 1080" to
                "toybox nc -l -s 127.0.0.1 -p 1080 & p=\$!; sleep 1; if kill \$p 2>/dev/null; then echo 'abriu normalmente'; fi",
            "Memória (MB)" to "free -m",
        )

        fun String.lastLine() = trim().lines().lastOrNull { it.isNotBlank() }?.trim()?.take(200).orEmpty()
    }
}
