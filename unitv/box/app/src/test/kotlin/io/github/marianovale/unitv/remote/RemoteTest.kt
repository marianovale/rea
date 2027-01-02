package io.github.marianovale.unitv.remote

import io.github.marianovale.unitv.checkup.BoxShell
import io.github.marianovale.unitv.checkup.Checkup
import io.github.marianovale.unitv.checkup.Space
import io.github.marianovale.unitv.games.Drive
import io.github.marianovale.unitv.games.FakeDrive
import io.github.marianovale.unitv.games.Games
import io.github.marianovale.unitv.games.LocalShell
import io.github.marianovale.unitv.games.NO_EMULATOR
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.ServerSocket
import java.net.URL
import kotlin.concurrent.thread
import kotlin.io.path.createTempDirectory
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class InputTest {
    @Test
    fun quotesTypedTextForTheShell() {
        assertEquals("input text 'acao%sit'\\''s'", toInputTextCommand("ação it's"))
        assertFailsWith<IllegalArgumentException> { toInputTextCommand("   ") }
        assertFailsWith<IllegalArgumentException> { toInputTextCommand(null) }
    }

    @Test
    fun splitsMonkeyTypingIntoWords() {
        assertEquals(
            listOf("type ola", "press KEYCODE_SPACE", "type mundo"),
            toMonkeyTypeCommands("olá mundo"),
        )
        assertNull(toMonkeyTypeCommands("it's"))
    }

    @Test
    fun validatesPackages() {
        assertTrue(isValidPackage("com.netflix.ninja"))
        assertEquals(false, isValidPackage("com.x; reboot"))
        assertEquals(false, isValidPackage("single"))
    }

    @Test
    fun parsesActivityAndPackageListings() {
        val output = """
            com.netflix.ninja/.MainActivity
            packageName=org.videolan.vlc
            junk; rm -rf /
        """.trimIndent()
        assertEquals(listOf("com.netflix.ninja", "org.videolan.vlc"), parseActivityPackages(output))
        assertEquals(listOf("a.b", "c.d"), parsePackageList("package:c.d\npackage:a.b\nbad\n"))
    }
}

private class FakeShell : Shell {
    override var connected = true
    val commands = mutableListOf<String>()
    val started = mutableListOf<String>()
    var stopped = 0
    var failRun: String? = null
    var monkeyExits = false

    override fun run(command: String): String {
        commands += command
        failRun?.let { if (command.contains(it)) throw IOException("cmd: not found") }
        return when {
            command.contains("[m]onkey") -> "123 00:42 com.android.commands.monkey\n"
            command.startsWith("getprop") -> "UniTV\nV10\n10\n"
            command.contains("LEANBACK") -> "com.netflix.ninja/.Main\n"
            command.contains("-c android.intent.category.LAUNCHER") -> "org.videolan.vlc/.Start\n"
            command.startsWith("pm list") -> "package:com.only.fallback\n"
            else -> ""
        }
    }

    override fun start(command: String): ShellProcess {
        started += command
        return object : ShellProcess {
            override val exited get() = monkeyExits
            override val output get() = if (monkeyExits) "args: --port 1080\nError binding to network socket.\n" else ""

            override fun close() {
                stopped += 1
            }
        }
    }

    override fun reconnect() = "reconnected"
}

private class FakeKeyLink(private val failOn: String? = null) : KeyLink {
    val sent = mutableListOf<String>()
    var closed = false

    override fun send(command: String): String {
        if (failOn != null && command.startsWith(failOn)) throw IOException("monkey: ERROR")
        sent += command
        return if (command == "gamepads") "045e:0b12 | pronto" else ""
    }

    override fun close() {
        closed = true
    }
}

class ShellDeviceTest {
    @Test
    fun reusesARunningMonkeyAndSendsKeysThroughIt() {
        val shell = FakeShell()
        val monkey = FakeKeyLink()
        val device = ShellDevice(shell, connectMonkey = { _, _ -> monkey })

        assertTrue(device.ensureFastKeys())
        device.key("up")
        device.key("ok")

        assertTrue(shell.started.isEmpty())
        assertEquals(
            listOf("getvar build.version.release", "press KEYCODE_DPAD_UP", "press KEYCODE_DPAD_CENTER"),
            monkey.sent,
        )
        assertTrue(shell.commands.isEmpty())
        assertTrue(device.fastKeysReady)
        assertTrue(device.lastKey.endsWith("(monkey)"))
    }

    @Test
    fun startsMonkeyWhenNoneIsListening() {
        val shell = FakeShell()
        val monkey = FakeKeyLink()
        // Nothing listens until monkey is started, and then only after a retry.
        var connectsAfterStart = 0
        val device = ShellDevice(
            shell,
            pause = {},
            connectMonkey = { _, _ ->
                if (shell.started.isEmpty() || ++connectsAfterStart < 2) throw IOException("refused") else monkey
            },
        )

        assertTrue(device.ensureFastKeys())
        assertEquals(listOf("pkill -f com.android.commands.monke[y]"), shell.commands)
        assertEquals(listOf("monkey --port 1080"), shell.started)
    }

    @Test
    fun keysDoNotWaitForMonkeyToStart() {
        val shell = FakeShell()
        val device = ShellDevice(shell, connectMonkey = { _, _ -> error("not called") })
        device.key("back")
        assertEquals(listOf("input keyevent KEYCODE_BACK"), shell.commands)
        assertTrue(device.lastKey.endsWith("(input)"))
    }

    @Test
    fun givesUpOnAMonkeyThatNeverStarts() {
        var now = 0L
        val shell = FakeShell()
        val device = ShellDevice(
            shell,
            clock = { now },
            pause = { now += it },
            connectMonkey = { _, _ -> throw IOException("refused") },
        )
        assertEquals(false, device.ensureFastKeys())
        assertEquals(1, shell.stopped)
        assertEquals("monkey did not answer in 90 s", device.fastKeysError)
    }

    @Test
    fun reportsWhatAMonkeyThatExitsPrinted() {
        val shell = FakeShell().apply { monkeyExits = true }
        val device = ShellDevice(shell, pause = {}, connectMonkey = { _, _ -> throw IOException("refused") })
        assertEquals(false, device.ensureFastKeys())
        assertEquals("monkey exited: Error binding to network socket.", device.fastKeysError)
        assertEquals(1, shell.stopped)
    }

    @Test
    fun prefersItsOwnInjectorOverMonkey() {
        val shell = FakeShell()
        val injector = FakeKeyLink()
        val device = ShellDevice(
            shell,
            openInjector = { injector },
            connectMonkey = { _, _ -> error("monkey is not needed") },
        )
        assertTrue(device.ensureFastKeys())
        device.key("up")
        device.text("oi tv")
        assertEquals(
            listOf("press KEYCODE_DPAD_UP", "type oi", "press KEYCODE_SPACE", "type tv"),
            injector.sent,
        )
        assertTrue(shell.started.isEmpty())
        assertTrue(device.lastKey.endsWith("(injetor)"))
    }

    @Test
    fun reportsTheGameControllersTheInjectorReads() {
        val injected = ShellDevice(FakeShell(), openInjector = { FakeKeyLink() }, connectMonkey = { _, _ -> FakeKeyLink() })
        assertTrue(injected.ensureFastKeys())
        assertTrue("Leitura do controle: 045e:0b12 | pronto" in injected.diagnose().lines(), injected.diagnose())

        val monkey = FakeKeyLink()
        val pressed = ShellDevice(FakeShell(), connectMonkey = { _, _ -> monkey })
        assertTrue(pressed.ensureFastKeys())
        assertTrue("Leitura do controle: precisa do injetor" in pressed.diagnose().lines(), pressed.diagnose())
        assertFalse("gamepads" in monkey.sent)
    }

    @Test
    fun usesMonkeyWhenTheInjectorCannotStart() {
        val monkey = FakeKeyLink()
        val device = ShellDevice(
            FakeShell(),
            openInjector = { throw IOException("injector ended: no class") },
            connectMonkey = { _, _ -> monkey },
        )
        assertTrue(device.ensureFastKeys())
        device.key("up")
        assertTrue(device.lastKey.endsWith("(monkey)"))
        assertTrue("injector ended: no class" in device.diagnose())
    }

    @Test
    fun reportsBothHelpersWhenNeitherStarts() {
        val shell = FakeShell().apply { monkeyExits = true }
        val device = ShellDevice(
            shell,
            pause = {},
            openInjector = { throw IOException("injector ended") },
            connectMonkey = { _, _ -> throw IOException("refused") },
        )
        assertEquals(false, device.ensureFastKeys())
        assertEquals("injector ended; monkey exited: Error binding to network socket.", device.fastKeysError)
        device.key("back")
        assertEquals("input keyevent KEYCODE_BACK", shell.commands.last())
    }

    @Test
    fun diagnosesFastKeysFirstAndBriefly() {
        val shell = FakeShell()
        val report = ShellDevice(shell).diagnose().lines()
        assertEquals("Modo rápido: iniciando", report.first())
        assertTrue("Processos: 123 00:42 com.android.commands.monkey" in report)
        assertTrue(shell.commands.all { it.endsWith("2>&1; true") })
    }

    @Test
    fun retriesLessOftenWhileNothingStarts() {
        val shell = FakeShell().apply { connected = false }
        var starts = 0
        var works = false
        val device = ShellDevice(
            shell,
            pause = {},
            openInjector = {
                starts += 1
                if (works) FakeKeyLink() else throw IOException("injector ended")
            },
            connectMonkey = { _, _ -> throw IOException("refused") },
        )
        shell.monkeyExits = true

        assertEquals(1_000, device.keepFastKeys(), "adb is still connecting")
        assertEquals(0, starts)

        shell.connected = true
        assertEquals(
            listOf<Long>(15, 30, 60, 120, 240, 480, 600, 600),
            List(8) { device.keepFastKeys() / 1000 },
        )
        device.reconnect()
        assertEquals(15_000, device.keepFastKeys(), "Reconectar starts over")

        works = true
        assertEquals(2_000, device.keepFastKeys())
        assertTrue(device.fastKeysReady)
        assertEquals(10, starts)
    }

    @Test
    fun fallsBackToInputWhenMonkeyFails() {
        val shell = FakeShell()
        val device = ShellDevice(shell, connectMonkey = { _, _ -> FakeKeyLink(failOn = "press") })
        assertTrue(device.ensureFastKeys())
        device.key("home")
        assertEquals(listOf("input keyevent KEYCODE_HOME"), shell.commands)
        assertEquals(false, device.fastKeysReady)
        assertEquals("monkey: ERROR", device.fastKeysError)
    }

    @Test
    fun doesNotRepeatTextThatWasPartlyTyped() {
        val shell = FakeShell()
        val device = ShellDevice(shell, connectMonkey = { _, _ -> FakeKeyLink(failOn = "type b") })
        assertTrue(device.ensureFastKeys())
        val error = assertFailsWith<IOException> { device.text("a b") }
        assertTrue(error.message!!.contains("interrupted after 2 steps"))
        assertTrue(shell.commands.isEmpty())
    }

    @Test
    fun typesQuotedTextWithInput() {
        val shell = FakeShell()
        val device = ShellDevice(shell, connectMonkey = { _, _ -> FakeKeyLink() })
        assertTrue(device.ensureFastKeys())
        device.text("it's")
        assertEquals(listOf("input text 'it'\\''s'"), shell.commands)
    }

    @Test
    fun rejectsUnknownKeysAndPackages() {
        val device = ShellDevice(FakeShell(), connectMonkey = { _, _ -> FakeKeyLink() })
        assertFailsWith<IllegalArgumentException> { device.key("reboot") }
        assertFailsWith<IllegalArgumentException> { device.launch("x; reboot") }
    }

    @Test
    fun listsLauncherAppsAndFallsBackToPm() {
        assertEquals(
            listOf("com.netflix.ninja", "org.videolan.vlc"),
            ShellDevice(FakeShell()).apps(),
        )
        val old = FakeShell().apply { failRun = "cmd package" }
        assertEquals(listOf("com.only.fallback"), ShellDevice(old).apps())
    }

    @Test
    fun reportsStatus() {
        val status = ShellDevice(FakeShell()).status()
        assertEquals("V10", status["model"])
        assertEquals(true, status["onBox"])
    }
}

class HttpServerTest {
    private val shell = FakeShell()
    private val home = createTempDirectory("unitv-api").toFile()
    private val drive = FakeDrive()
    private var gamesFolder: String? = null
    private val server = HttpServer(
        Api(
            ShellDevice(shell),
            Games(
                Drive(drive.address), LocalShell(), NO_EMULATOR, { home }, { 5L }, { gamesFolder }, { gamesFolder = it },
                "$home/Jogos",
            ),
            Checkup(BoxShell(), { emptyList() }, { Space(8, 3) }, { "" }, { true }, "1.0"),
            token = { "secret" },
            html = { "<html>remote</html>".toByteArray() },
        ),
        port = 0,
    ).start()

    @AfterTest
    fun stop() {
        server.close()
        drive.close()
        home.deleteRecursively()
    }

    private fun call(method: String, path: String, body: String? = null, token: String? = "secret"): Pair<Int, String> {
        val connection = URL("http://127.0.0.1:${server.localPort}$path").openConnection() as HttpURLConnection
        connection.requestMethod = method
        token?.let { connection.setRequestProperty("x-token", it) }
        if (body != null) {
            connection.doOutput = true
            connection.outputStream.use { it.write(body.toByteArray()) }
        }
        val status = connection.responseCode
        val stream = if (status < 400) connection.inputStream else connection.errorStream
        return status to stream.bufferedReader().readText()
    }

    @Test
    fun servesThePageWithoutAToken() {
        assertEquals(200 to "<html>remote</html>", call("GET", "/", token = null))
    }

    @Test
    fun requiresTheToken() {
        assertEquals(401, call("GET", "/api/status", token = null).first)
        assertEquals(401, call("GET", "/api/status", token = "wrong").first)
    }

    @Test
    fun pressesKeysAndReportsErrors() {
        assertEquals(200 to "{\"ok\":true}", call("POST", "/api/key", "{\"key\":\"home\"}"))
        assertEquals(listOf("input keyevent KEYCODE_HOME"), shell.commands)

        assertEquals(400, call("POST", "/api/key", "{\"key\":\"nope\"}").first)
        assertEquals(400, call("POST", "/api/key", "not json").first)
        assertEquals(400, call("POST", "/api/text", "x".repeat(5000)).first)
        assertEquals(404, call("GET", "/api/nothing").first)

        shell.failRun = "input"
        val (status, body) = call("POST", "/api/key", "{\"key\":\"home\"}")
        assertEquals(502, status)
        assertEquals("cmd: not found", JSONObject(body).getString("error"))
    }

    @Test
    fun servesTheCheckup() {
        val (status, body) = call("GET", "/api/checkup")
        assertEquals(200, status, body)
        val report = JSONObject(body)
        assertEquals("ok", report.getJSONArray("findings").getJSONObject(0).getString("level"))
        assertEquals(3, report.getJSONObject("storage").getLong("free"))
        assertEquals(401, call("GET", "/api/checkup", token = null).first)
    }

    @Test
    fun servesTheGames() {
        assertTrue(JSONObject(call("GET", "/api/games").second).isNull("folder"))
        drive.folder("jogos", "Crash.chd" to drive.file("crash", ByteArray(3)))
        val link = "https://drive.google.com/drive/folders/jogos"
        val (status, body) = call("POST", "/api/games/folder", "{\"link\":\"$link?usp=sharing\"}")
        assertEquals(200, status, body)
        val list = JSONObject(body)
        assertEquals(link, list.getString("folder"))
        assertEquals(5, list.getLong("free"))
        val console = list.getJSONArray("consoles").getJSONObject(0)
        val game = console.getJSONArray("games").getJSONObject(0)
        assertEquals("Crash" to "drive", game.getString("name") to game.getString("state"))
        assertEquals(400, call("POST", "/api/games/folder", "{\"link\":\"oi\"}").first)

        assertEquals(400, call("POST", "/api/games/download", "{\"id\":\"other\"}").first)
        assertEquals("{\"ok\":true}", call("POST", "/api/games/download", "{\"id\":\"crash\"}").second)
        val job = JSONObject(call("GET", "/api/games/downloads").second).getJSONArray("games")
        assertEquals("crash", job.getJSONObject(0).getString("id"))
        assertEquals("{\"ok\":true}", call("POST", "/api/games/remove", "{\"id\":\"crash\"}").second)
        assertEquals(0, JSONObject(call("GET", "/api/games/downloads").second).getJSONArray("games").length())

        assertEquals("missing", list.getJSONObject("emulator").getString("state"))
        assertEquals("{\"ok\":true}", call("POST", "/api/games/emulator").second)

        gamesFolder = "closed"
        val closed = JSONObject(call("POST", "/api/games/reload").second)
        assertTrue("não achou" in closed.getString("error"), closed.toString())
    }

    // Phone browsers open spare connections and leave them idle; those must
    // not hold up the next key press.
    @Test
    fun idleConnectionsDoNotDelayRequests() {
        val idle = List(8) { java.net.Socket("127.0.0.1", server.localPort) }
        try {
            val started = System.nanoTime()
            val connection = URL("http://127.0.0.1:${server.localPort}/").openConnection() as HttpURLConnection
            connection.readTimeout = 2000
            assertEquals(200, connection.responseCode)
            assertTrue((System.nanoTime() - started) / 1_000_000 < 1000)
        } finally {
            idle.forEach { it.close() }
        }
    }

    @Test
    fun keepsTheConnectionForTheNextPress() {
        java.net.Socket("127.0.0.1", server.localPort).use { socket ->
            socket.soTimeout = 2000
            val output = socket.getOutputStream()
            val input = socket.getInputStream().bufferedReader(Charsets.ISO_8859_1)
            val body = "{\"key\":\"up\"}"
            repeat(2) {
                output.write(
                    ("POST /api/key HTTP/1.1\r\nHost: box\r\nx-token: secret\r\n" +
                        "Content-Length: ${body.length}\r\n\r\n$body").toByteArray(),
                )
                output.flush()
                assertEquals("HTTP/1.1 200 OK", input.readLine())
                val headers = generateSequence { input.readLine() }.takeWhile { it.isNotEmpty() }.toList()
                assertTrue("Connection: keep-alive" in headers)
                val length = headers.first { it.startsWith("Content-Length") }.substringAfter(": ").toInt()
                assertEquals("{\"ok\":true}", CharArray(length).also { input.read(it) }.concatToString())
            }
        }
        assertEquals(listOf("input keyevent KEYCODE_DPAD_UP", "input keyevent KEYCODE_DPAD_UP"), shell.commands)
    }

    @Test
    fun returnsStatusAndApps() {
        val (_, status) = call("GET", "/api/status")
        assertEquals("UniTV", JSONObject(status).getString("manufacturer"))
        val (_, apps) = call("GET", "/api/apps")
        assertEquals(2, JSONObject(apps).getJSONArray("apps").length())
    }
}

class MonkeyChannelTest {
    @Test
    fun speaksMonkeysLineProtocol() {
        ServerSocket(0).use { listener ->
            val received = mutableListOf<String>()
            val peer = thread {
                listener.accept().use { socket ->
                    val reader = socket.getInputStream().bufferedReader()
                    val writer = socket.getOutputStream().bufferedWriter()
                    while (true) {
                        val line = reader.readLine() ?: break
                        received += line
                        if (line == "quit") break
                        writer.write(if (line.startsWith("bad")) "ERROR\n" else "OK\n")
                        writer.flush()
                    }
                }
            }
            val link = MonkeyChannel.connect(listener.localPort, 2000)
            link.send("press KEYCODE_HOME")
            assertFailsWith<IOException> { link.send("bad command") }
            link.close()
            peer.join(2000)
            assertEquals(listOf("press KEYCODE_HOME", "bad command", "quit"), received)
        }
    }
}
