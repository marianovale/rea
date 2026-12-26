package io.github.marianovale.unitv.games

import io.github.marianovale.unitv.remote.Shell
import io.github.marianovale.unitv.remote.ShellProcess
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.security.MessageDigest
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.concurrent.thread
import kotlin.io.path.createTempDirectory
import kotlin.random.Random
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class DriveTest {
    private val site = FakeDrive()
    private val drive = Drive(site.address)

    @AfterTest
    fun stop() = site.close()

    @Test
    fun findsTheFolderInALink() {
        val id = "15uNXeRBIhVvZJIhL4yTw4IsStMhUaaxl"
        for (link in listOf(
            "https://drive.google.com/drive/folders/$id?usp=sharing",
            " https://drive.google.com/drive/u/1/folders/$id\n",
            "https://drive.google.com/folderview?id=$id&usp=drive_link",
            Drive.folderLink(id),
        )) assertEquals(id, Drive.folderId(link), link)
        for (link in listOf(
            "https://drive.google.com/file/d/$id/view?usp=sharing",
            "https://example.com/drive/folders/$id",
            "Jogos",
            "",
        )) assertNull(Drive.folderId(link), link)
    }

    // The markup is that of Google's page, shortened.
    @Test
    fun readsTheFolderPage() {
        site.page = """
            <html><head><title>Jogos</title></head><body><div class="flip-entries">
            <div class="flip-entry" id="entry-1a"><div class="flip-entry-info"><a target="_blank"
              href="https://drive.google.com/drive/folders/1a-FOLDER_x"><div class="flip-entry-list-icon"><img
              src="https://drive-thirdparty.googleusercontent.com/16/type/application/vnd.google-apps.folder" alt=""/></div>
              <div class="flip-entry-title">Mega Drive</div></a></div>
              <div class="flip-entry-last-modified"><div>Dec 20</div></div></div>
            <div class="flip-entry"><a href="https://drive.google.com/file/d/1b/view?usp=drive_web"><div
              class="flip-entry-title">Tom &amp; Jerry&#39;s  Pokémon.zip</div></a></div>
            <div class="flip-entry"><a href="https://docs.google.com/document/d/1c/edit">Notas</a></div>
            <a href="https://support.google.com/drive">Ajuda</a></div></body></html>
        """.trimIndent()
        val folder = drive.folder("root")
        assertEquals(listOf("1a-FOLDER_x" to "Mega Drive"), folder.folders.map { it.id to it.name })
        assertEquals(listOf("1b" to "Tom & Jerry's  Pokémon.zip"), folder.files.map { it.id to it.name })
    }

    @Test
    fun saysWhenTheFolderIsClosed() {
        val missing = assertFailsWith<GameException> { drive.folder("nope") }
        assertTrue("não achou" in missing.message!!)
        site.redirect = "https://accounts.google.com/ServiceLogin?continue=x"
        for (attempt in listOf({ drive.folder("root") }, { drive.download("x", 0) })) {
            val closed = assertFailsWith<GameException> { attempt() }
            assertTrue("Qualquer pessoa com o link" in closed.message!!)
        }
    }

    @Test
    fun repeatsWhatGoogleSaysAboutAFile() {
        site.page = "<p class=\"uc-error-caption\">Sorry</p><p class=\"uc-error-subcaption\">Too many users.</p>"
        assertEquals("Too many users.", assertFailsWith<GameException> { drive.download("x", 0) }.message)
        site.page = null
        assertTrue("não está mais" in assertFailsWith<GameException> { drive.download("gone", 0) }.message!!)
    }

    @Test
    fun startsOverWhenTheFileOnDriveIsNowSmaller() {
        for (large in listOf(false, true)) {
            site.file("x", ByteArray(10), large)
            drive.download("x", 500).use { assertEquals(0L to 10L, it.offset to it.size) }
        }
    }
}

class GameFilesTest {
    private fun names(vararg paths: String) =
        arrange(paths.map { GameFile(null, it) }).mapValues { (_, games) -> games.map { it.name to it.files.size } }

    @Test
    fun keepsTheFilesOfADiscTogether() {
        assertEquals(
            mapOf(
                "psx" to listOf(
                    "Crash (USA)" to 2,
                    "Crash 2" to 1,
                    "FF VII (USA)" to 5,
                    "Rayman" to 3,
                    "Tekken 3" to 1,
                ),
                "" to listOf("Sonic" to 1),
            ),
            names(
                "psx/Crash (USA).cue", "psx/Crash (USA).bin", "psx/Crash 2.bin", "psx/Tekken 3.chd",
                "psx/FF VII (USA).m3u",
                "psx/FF VII (USA) (Disc 1).cue", "psx/FF VII (USA) (Disc 1).bin",
                "psx/FF VII (USA) (Disc 2).cue", "psx/FF VII (USA) (Disc 2).bin",
                "psx/Rayman/Rayman.cue", "psx/Rayman/Track 1.bin", "psx/Rayman/Track 2.bin",
                "Sonic.md",
            ),
        )
        assertEquals(
            mapOf("scd" to listOf("Sonic CD" to 3, "Sonic CD 2" to 2)),
            names("scd/Sonic CD.cue", "scd/Sonic CD (Track 1).bin", "scd/Sonic CD (Track 2).bin", "scd/Sonic CD 2.cue", "scd/Sonic CD 2.bin"),
        )
    }

    @Test
    fun knowsConsolesByTheirNames() {
        for (name in listOf("PlayStation 1", "PS1", "psx", "playstation")) assertEquals("psx", consoleFolder(name), name)
        assertEquals("md", consoleFolder("Mega Drive"))
        assertEquals("Mega Drive", consoleTitle("md"))
        assertEquals("Meus_Jogos", consoleFolder("Meus/Jogos"))
        assertEquals("Meus_Jogos", consoleTitle("Meus_Jogos"))
    }
}

val NO_EMULATOR = Emulator({ null }, install = {}, shell = LocalShell(), folder = { File("/nowhere") }, release = "http://127.0.0.1:1/")

class EmulatorTest {
    private val site = FakeDrive()
    private val home = createTempDirectory("unitv-emulator").toFile()
    private val downloads = File(home, "downloads").apply { mkdir() }
    private val appData = File(home, "data")
    private val installed = CopyOnWriteArrayList<ByteArray>()
    private var installedVersion: Long? = null
    private var refusal: String? = null

    private val emulator = Emulator(
        installed = { installedVersion },
        install = {
            refusal?.let { reason -> throw IOException(reason) }
            installed += it.readBytes()
            installedVersion = 7
        },
        shell = LocalShell(),
        folder = { downloads },
        release = "${site.address}/download?id=",
        appData = appData.path,
    )

    private val apk = publish(7)

    private fun publish(version: Int, sha256: String? = null): ByteArray {
        val apk = Random.nextBytes(200_000)
        val digest = sha256 ?: MessageDigest.getInstance("SHA-256").digest(apk).joinToString("") { "%02x".format(it) }
        site.file("unitv-jogos.apk", apk)
        site.file("version.json", """{"versionCode":$version,"versionName":"1.0 ($version)","sha256":"$digest"}""".toByteArray())
        return apk
    }

    @AfterTest
    fun stop() {
        site.close()
        home.deleteRecursively()
    }

    private val state get() = emulator.describe()["state"]
    private val error get() = emulator.describe()["error"].toString()

    private fun finish() {
        emulator.start()
        val deadline = System.nanoTime() + 10_000_000_000
        while (state in listOf("downloading", "installing")) {
            assertTrue(System.nanoTime() < deadline, "still ${emulator.describe()}")
            Thread.sleep(5)
        }
        assertEquals(emptyList(), downloads.list().orEmpty().toList())
    }

    @Test
    fun installsWhatItDownloads() {
        assertEquals("missing", state)
        finish()
        assertEquals("installed", state, error)
        assertEquals(listOf<Any?>(200_000L, 200_000L), listOf("done", "total").map(emulator.describe()::get))
        assertContentEquals(apk, installed.single())
    }

    @Test
    fun tellsOfANewVersionAndUpdates() {
        installedVersion = 6
        assertEquals("installed", state)
        emulator.check()
        assertEquals("outdated", state)
        finish()
        assertEquals("installed", state, error)

        // It does not ask GitHub every time the tab opens.
        publish(8)
        emulator.check()
        assertEquals("installed", state)
        emulator.check(now = true)
        assertEquals("outdated", state)

        site.page = "Not Found"
        emulator.check(now = true)
        assertEquals("outdated", state)
    }

    @Test
    fun saysWhyItDidNotInstallAndTriesAgain() {
        publish(7, sha256 = "00")
        finish()
        assertEquals("failed", state)
        assertTrue("não é o esperado" in error)

        val good = publish(7)
        site.cutAt(100_000, 100_000)
        finish()
        assertTrue("parou" in error)
        site.cutAt()
        refusal = "INSTALL_FAILED_INSUFFICIENT_STORAGE"
        finish()
        assertTrue("INSUFFICIENT_STORAGE" in error)
        assertEquals(0, installed.size)

        refusal = null
        finish()
        assertEquals("installed", state, error)
        assertContentEquals(good, installed.single())
    }

    @Test
    fun bringsTheProgressMadeInLemuroidOnce() {
        val old = File(appData, "com.swordfish.lemuroid/files/saves/Mario.srm")
        val new = File(appData, "io.github.marianovale.jogos/files/saves/Mario.srm")
        old.parentFile.mkdirs()
        old.writeText("fase 3")
        finish()
        assertEquals("fase 3", new.readText())

        new.writeText("fase 4")
        finish()
        assertEquals("fase 4", new.readText())
        assertEquals("fase 3", old.readText())
    }
}

class GamesTest {
    private val home: File = createTempDirectory("unitv-games").toFile()
    private val parts = File(home, "parts").apply { mkdir() }
    private val box = File(home, "Jogos do box")
    private val site = FakeDrive()
    private val shell = LocalShell()
    private var saved: String? = "root"
    private var free = 10_000_000_000L
    private val games = Games(
        Drive(site.address, readTimeoutMs = 500), shell, NO_EMULATOR, { parts }, { free }, { saved }, { saved = it }, box.path,
        retryDelayMs = { 1 },
    )

    @AfterTest
    fun stop() {
        site.close()
        home.deleteRecursively()
    }

    @Suppress("UNCHECKED_CAST")
    private fun Map<String, Any?>.games() = this["games"] as List<Map<String, Any?>>

    // Each game's state by console, as the phone shows them.
    @Suppress("UNCHECKED_CAST")
    private fun shown(list: Map<String, Any?> = games.list()) =
        (list["consoles"] as List<Map<String, Any?>>).associate { console ->
            console["title"] as String to console.games().associate { it["name"] as String to it["state"] as String }
        }

    private fun waitUntil(what: String, condition: () -> Boolean) {
        val deadline = System.nanoTime() + 10_000_000_000
        while (!condition()) {
            assertTrue(System.nanoTime() < deadline, "timed out waiting for $what; downloads: ${games.downloads()}")
            Thread.sleep(5)
        }
    }

    private fun finish() = waitUntil("the downloads") { games.downloads().games().isEmpty() }

    @Test
    fun bringsAGameFromDriveToTheBox() {
        val rom = Random.nextBytes(300_000)
        site.folder("root", "Super Nintendo" to site.folder("snes"), "Leia.txt" to site.file("txt", ByteArray(10)))
        site.folder(
            "snes",
            "Zelda: \"It's\" a/Link \$1.sfc" to site.file("zelda", rom),
            "Pokémon – edição.sfc" to site.file("pokemon", rom),
            ".DS_Store" to site.file("ds", rom),
        )
        val name = "Zelda: \"It's\" a_Link \$1"

        assertEquals(
            mapOf(
                "Super Nintendo" to mapOf("Pokémon – edição" to "drive", name to "drive"),
                "Sem console" to mapOf("Leia" to "drive"),
            ),
            shown(),
        )
        games.download("zelda")
        games.download("pokemon")
        finish()

        assertContentEquals(rom, File(box, "snes/$name.sfc").readBytes())
        assertEquals(mapOf("Pokémon – edição" to "box", name to "box"), shown()["Super Nintendo"])
        assertEquals(0, parts.list()!!.size)

        games.remove("zelda")
        games.remove("pokemon")
        assertEquals(mapOf("Pokémon – edição" to "drive", name to "drive"), shown()["Super Nintendo"])
        assertEquals(0, File(box, "snes").list()!!.size)
    }

    @Test
    fun resumesALargeGameWhereTheConnectionDropped() {
        val disc = Random.nextBytes(3_000_000)
        site.folder("root", "psx" to site.folder("psx"))
        site.folder("psx", "Crash.chd" to site.file("crash", disc, large = true))
        site.cutAt(1_000_000, 1_000_000, 300_000)
        games.list()
        games.download("crash")
        finish()
        assertContentEquals(disc, File(box, "psx/Crash.chd").readBytes())
        val ranges = site.requests.filter { "confirm=t" in it }.map { it.substringAfter("range=") }
        assertEquals("null", ranges.first())
        assertEquals(4, ranges.size, ranges.toString())
        assertTrue(ranges.drop(1).all { it.startsWith("bytes=") }, ranges.toString())
    }

    @Test
    fun startsOverIfGoogleSendsTheWholeFileAgain() {
        val rom = Random.nextBytes(500_000)
        site.folder("root", "x.sfc" to site.file("x", rom))
        site.ignoresRanges = true
        site.cutAt(200_000)
        games.list()
        games.download("x")
        finish()
        assertContentEquals(rom, File(box, "x.sfc").readBytes())
    }

    @Test
    fun givesUpOnABrokenConnectionAndContinuesLater() {
        val rom = Random.nextBytes(500_000)
        site.folder("root", "x.sfc" to site.file("x", rom))
        site.cutAt(200_000, *IntArray(20))
        games.list()
        games.download("x")
        waitUntil("the error") { games.downloads().games().single()["state"] == "failed" }
        assertTrue("Continuar" in games.downloads().games().single()["error"] as String)

        // The app restarted: the queue is gone but not what was downloaded.
        val later = Games(Drive(site.address), shell, NO_EMULATOR, { parts }, { free }, { saved }, {}, box.path)
        assertEquals("partial", shown(later.list())["Sem console"]!!["x"])
        site.cutAt()
        later.download("x")
        waitUntil("the rest") { later.downloads().games().isEmpty() }
        assertContentEquals(rom, File(box, "x.sfc").readBytes())
    }

    @Test
    fun keepsRoomOnTheBox() {
        site.folder("root", "x.sfc" to site.file("x", ByteArray(5_000_000)))
        free = 301_000_000
        games.list()
        games.download("x")
        waitUntil("the error") { games.downloads().games().single()["state"] == "failed" }
        assertEquals("Falta espaço no box: libere mais 5 MB e tente de novo.", games.downloads().games().single()["error"])
        free = 900_000_000
        games.download("x")
        finish()
        assertEquals("box", shown()["Sem console"]!!["x"])
    }

    @Test
    fun cancelsRunningAndWaitingDownloads() {
        site.folder("root", "a.chd" to site.file("a", ByteArray(5_000_000)), "b.chd" to site.file("b", ByteArray(10)))
        site.stallAt = 1_000_000
        games.list()
        games.download("a")
        games.download("b")
        waitUntil("part of the game") { games.downloads().games().first()["done"] as Long >= 1_000_000 }
        assertEquals(listOf("downloading", "queued"), games.downloads().games().map { it["state"] })

        games.remove("b")
        games.remove("a")
        assertEquals(mapOf("a" to "drive", "b" to "drive"), shown()["Sem console"])
        assertEquals(0, parts.list()!!.size)

        site.stallAt = null
        games.download("b")
        finish()
        assertEquals(mapOf("a" to "drive", "b" to "box"), shown()["Sem console"])
    }

    @Test
    fun handlesTheFilesOfADiscAsOneGame() {
        site.folder("root", "PS1" to site.folder("ps1"))
        site.folder(
            "ps1",
            "Crash.cue" to site.file("cue", ByteArray(100)),
            "Crash.bin" to site.file("bin", ByteArray(9_000)),
            "Rayman" to site.folder("rayman"),
        )
        site.folder("rayman", "disc.cue" to site.file("cue2", ByteArray(5)), "disc.bin" to site.file("bin2", ByteArray(6)))
        assertEquals(mapOf("PlayStation 1" to mapOf("Crash" to "drive", "Rayman" to "drive")), shown())

        val ids = shelfIds()
        games.download(ids["Crash"])
        games.download(ids["Rayman"])
        finish()
        assertEquals(mapOf("PlayStation 1" to mapOf("Crash" to "box", "Rayman" to "box")), shown())
        val order = site.requests.filter { "download?" in it }.map { it.substringAfter("id=").substringBefore(' ') }
        assertEquals(listOf("bin", "cue", "bin2", "cue2"), order)

        File(box, "psx/Crash.bin").delete()
        assertEquals("partial", shown()["PlayStation 1"]!!["Crash"])
        games.remove(ids["Rayman"])
        assertEquals(listOf("Crash.cue"), File(box, "psx").list()!!.toList())
    }

    // The list is not asked for again in between: the phone does not have to.
    @Test
    fun knowsWhatIsOnTheBoxAsItChanges() {
        site.folder("root", "psx" to site.folder("psx"))
        site.folder("psx", "Crash.cue" to "https://drive.google.com/file/d/cue/view", "Crash.bin" to site.file("bin", ByteArray(9_000)))
        games.list()
        val id = shelfIds()["Crash"]
        games.download(id)
        waitUntil("the error") { games.downloads().games().single()["state"] == "failed" }
        site.file("cue", ByteArray(100))
        games.download(id)
        finish()
        assertEquals(1, site.requests.count { "id=bin" in it && "download?" in it }, site.requests.toString())

        games.remove(id)
        games.download(id)
        finish()
        assertEquals(listOf("Crash.bin", "Crash.cue"), File(box, "psx").list()!!.sorted())
    }

    @Test
    fun showsTheBoxWhenDriveCannotBeRead() {
        File(box, "PSX").mkdirs()
        File(box, "PSX/Crash.chd").writeText("disc")
        site.close()
        val list = games.list()
        assertTrue("internet" in list["error"] as String)
        assertEquals(mapOf("PlayStation 1" to mapOf("Crash" to "box")), shown(list))
        games.remove("PSX/Crash.chd")
        assertEquals(emptyMap(), shown())
    }

    @Test
    fun changesFolderOnlyIfTheNewOneOpens() {
        site.folder("root")
        site.folder("other-folder", "x.sfc" to site.file("x", ByteArray(1)))
        assertFailsWith<IllegalArgumentException> { games.useFolder("https://drive.google.com/file/d/x/view") }
        assertFailsWith<GameException> { games.useFolder("https://drive.google.com/drive/folders/closed-folder") }
        assertEquals("root", saved)
        assertEquals(emptyMap(), shown())
        assertEquals(mapOf("Sem console" to mapOf("x" to "drive")), shown(games.useFolder(Drive.folderLink("other-folder"))))
        assertEquals("other-folder", saved)
    }

    @Test
    fun discardsWhatIsLeftOfFilesThatAreGone() {
        site.folder("root", "x.sfc" to site.file("x", ByteArray(1)))
        File(parts, "x.part").writeText("half")
        File(parts, "old.part").writeText("half")
        games.list()
        assertEquals(listOf("x.part"), parts.list()!!.toList())
    }

    private fun shelfIds(): Map<String, String> {
        @Suppress("UNCHECKED_CAST")
        val consoles = games.list()["consoles"] as List<Map<String, Any?>>
        return consoles.flatMap { it.games() }.associate { it["name"] as String to it["id"] as String }
    }
}

// Runs the commands on this computer, where the games folder is a test folder.
class LocalShell : Shell {
    override val connected = true

    override fun run(command: String): String {
        // On stdin, because arguments go through this computer's own encoding.
        val process = ProcessBuilder("sh", "-s").start()
        process.outputStream.use { it.write(command.toByteArray()) }
        val output = process.inputStream.readBytes().decodeToString()
        val errors = process.errorStream.readBytes().decodeToString()
        if (process.waitFor() != 0) throw IOException(errors.trim())
        return output
    }

    override fun start(command: String): ShellProcess = error("not used")

    override fun reconnect() = "not used"
}

// Answers like Google Drive for a shared folder: a page of links per folder, a
// redirect to the file, and a warning page before a large one.
class FakeDrive : AutoCloseable {
    private class Content(val bytes: ByteArray, val large: Boolean)

    private val server = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    private val folders = mutableMapOf<String, List<Pair<String, String>>>()
    private val files = mutableMapOf<String, Content>()
    private val cuts = ArrayDeque<Int>()

    val address = "http://127.0.0.1:${server.localPort}"
    val requests = CopyOnWriteArrayList<String>()

    // When set, answers everything.
    @Volatile var page: String? = null
    @Volatile var redirect: String? = null

    @Volatile var ignoresRanges = false

    // Where the next downloads stop and wait, with the connection open.
    @Volatile var stallAt: Int? = null

    init {
        thread(name = "fake-drive", isDaemon = true) {
            try {
                while (true) server.accept().let { thread(isDaemon = true) { it.use(::answer) } }
            } catch (_: SocketException) {
                // The test ended.
            }
        }
    }

    override fun close() = server.close()

    // Both return the link to what they add, for the folder it is in.
    fun folder(id: String, vararg entries: Pair<String, String>): String {
        if (entries.isNotEmpty() || id !in folders) folders[id] = entries.toList()
        return "https://drive.google.com/drive/folders/$id"
    }

    fun file(id: String, bytes: ByteArray, large: Boolean = false): String {
        files[id] = Content(bytes, large)
        return "https://drive.google.com/file/d/$id/view?usp=drive_web"
    }

    // The next downloads end after these many bytes, one after the other.
    fun cutAt(vararg sizes: Int) = synchronized(cuts) {
        cuts.clear()
        cuts += sizes.toList()
    }

    private fun answer(socket: Socket) {
        val input = socket.getInputStream().bufferedReader()
        val target = input.readLine()?.split(" ")?.get(1) ?: return
        val headers = generateSequence { input.readLine() }.takeWhile { it.isNotEmpty() }
            .associate { it.substringBefore(':').lowercase() to it.substringAfter(':').trim() }
        requests += "$target range=${headers["range"]}"
        val id = Regex("[?&]id=([^&]+)").find(target)?.groupValues?.get(1)

        fun send(status: String, vararg more: String, body: ByteArray = ByteArray(0)) = socket.getOutputStream().run {
            write((listOf("HTTP/1.1 $status", "Content-Length: ${body.size}", "Connection: close") + more)
                .joinToString("\r\n", postfix = "\r\n\r\n").toByteArray())
            write(body)
        }

        val html = "Content-Type: text/html; charset=utf-8"
        val file = files[id]
        when {
            redirect != null -> send("302 Found", "Location: $redirect")
            page != null -> send("200 OK", html, body = page!!.toByteArray())
            target.startsWith("/embeddedfolderview") -> {
                val entries = folders[id] ?: return send("404 Not Found", html)
                val links = entries.joinToString("") { (name, link) ->
                    "<div class=\"flip-entry\"><a href=\"$link\"><div class=\"flip-entry-title\">" +
                        name.replace("&", "&amp;").replace("<", "&lt;") + "</div></a></div>"
                }
                send("200 OK", html, body = "<html><body>$links</body></html>".toByteArray())
            }
            file == null -> send("404 Not Found", html)
            target.startsWith("/uc?") -> send("303 See Other", "Location: /download?id=$id")
            file.large && "confirm=t" !in target -> send(
                "200 OK",
                html,
                body = """
                    <p class="uc-warning-subcaption">Google Drive can't scan this file for viruses.</p>
                    <form id="download-form" action="/download" method="get"><input type="submit" value="Download anyway"/>
                    <input type="hidden" name="id" value="$id"><input type="hidden" name="confirm" value="t">
                    <input type="hidden" name="at" value="AN_67:17"></form>
                """.trimIndent().toByteArray(),
            )
            else -> sendFile(socket, file.bytes, headers["range"])
        }
    }

    private fun sendFile(socket: Socket, bytes: ByteArray, range: String?) {
        val from = range?.removePrefix("bytes=")?.removeSuffix("-")?.toInt()?.takeUnless { ignoresRanges }
        if (from != null && from >= bytes.size) {
            return socket.getOutputStream().write("HTTP/1.1 416 x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
        }
        val body = bytes.drop(from ?: 0).toByteArray()
        val head = listOfNotNull(
            if (from == null) "HTTP/1.1 200 OK" else "HTTP/1.1 206 Partial Content",
            "Content-Disposition: attachment; filename=\"x\"",
            "Content-Length: ${body.size}",
            from?.let { "Content-Range: bytes $it-${bytes.size - 1}/${bytes.size}" },
            "Connection: close",
        )
        val output = socket.getOutputStream()
        output.write(head.joinToString("\r\n", postfix = "\r\n\r\n").toByteArray())
        val stall = stallAt
        val size = stall ?: synchronized(cuts) { cuts.removeFirstOrNull() } ?: body.size
        output.write(body, 0, minOf(size, body.size))
        output.flush()
        if (stall != null) socket.getInputStream().read()
    }
}
