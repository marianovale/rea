package io.github.marianovale.unitv.games

import io.github.marianovale.unitv.remote.Shell
import io.github.marianovale.unitv.remote.shellQuoted
import java.io.File
import java.io.IOException
import java.io.RandomAccessFile
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

// The "Jogos" tab of the phone page: the games in a Google Drive folder, the
// ones already on the box, and the downloads from one to the other.
//
// A download is written to the app's own storage, which needs no permission,
// and the finished file is moved to the games folder by the box's shell, since
// an app cannot write there. The data itself stays out of the shell: the adb
// library sends without waiting for the box to keep up, and a game of hundreds
// of MB could fill the box's memory.
class Games(
    private val drive: Drive,
    private val shell: Shell,
    val emulator: Emulator,
    // Where unfinished downloads are kept, named by their id on Drive.
    private val partsFolder: () -> File,
    private val freeBytes: () -> Long,
    // The id of the Drive folder, kept across restarts.
    private val savedFolder: () -> String?,
    private val saveFolder: (String) -> Unit,
    private val gamesFolder: String = "/sdcard/Jogos",
    private val retryDelayMs: (failures: Int) -> Long = { minOf(1_000L shl it, 30_000L) },
    private val log: (String) -> Unit = {},
) {
    private class Job(val game: Game) {
        var running = false
        var error = ""
        val cancelled = CountDownLatch(1)
        val ended = CountDownLatch(1)

        // The file being downloaded, for the progress on the phone.
        @Volatile var file = 0
        @Volatile var done = 0L
        @Volatile var size: Long? = null
        @Volatile var download: Drive.Download? = null

        val isCancelled get() = cancelled.count == 0L
    }

    // All below are guarded by this object's lock.
    private var onDrive: List<GameFile>? = null
    private var driveError = ""
    // The size of each file on the box, by its path in lower case: the box does
    // not tell letter case apart.
    private var onBox = emptyMap<String, Long>()
    private var shelf = emptyMap<String, List<Game>>()
    private val jobs = LinkedHashMap<String, Job>()
    private var worker: Thread? = null

    // Everything the tab shows. Reads the Drive folder the first time and when
    // [reload] is set; what is on the box is always read again.
    fun list(reload: Boolean = false): Map<String, Any?> {
        // At the same time, since GitHub and Google can both be slow.
        val check = thread(name = "emulator-check", isDaemon = true) { emulator.check(now = reload) }
        val folder = savedFolder()
        if (folder != null && (reload || synchronized(this) { onDrive == null })) {
            try {
                open(folder)
            } catch (error: GameException) {
                // The games on the box can still be shown and deleted.
                synchronized(this) { driveError = error.message.orEmpty() }
            }
        }
        val files = filesOnBox()
        check.join(CHECK_WAIT_MS)
        synchronized(this) {
            onBox = files.mapKeys { it.key.lowercase() }
            val known = onDrive.orEmpty()
            val paths = known.mapTo(HashSet()) { it.path.lowercase() }
            val boxOnly = files.keys.filter { it.lowercase() !in paths }.map { GameFile(null, it) }
            val fromDrive = arrange(known)
            val fromBox = arrange(boxOnly)
            shelf = (fromDrive.keys + fromBox.keys).associateWith { fromDrive[it].orEmpty() + fromBox[it].orEmpty() }
            val parts = partSizes()
            return mapOf(
                "folder" to folder?.let(Drive::folderLink),
                "error" to driveError,
                "free" to freeBytes(),
                "emulator" to emulator.describe(),
                "consoles" to shelf.entries
                    .sortedWith(compareBy({ it.key.isEmpty() }, { consoleTitle(it.key).lowercase() }))
                    .map { (name, games) ->
                        mapOf("title" to consoleTitle(name), "games" to games.map { describe(it, parts) })
                    },
            )
        }
    }

    // The games being downloaded, waiting or stopped by an error, and the emulator.
    @Synchronized
    fun downloads(): Map<String, Any?> {
        val parts = partSizes()
        return mapOf(
            "free" to freeBytes(),
            "emulator" to emulator.describe(),
            "games" to jobs.values.map { describe(it.game, parts) },
        )
    }

    // Switches to the folder in a link copied from Drive, once it opens.
    fun useFolder(link: String?): Map<String, Any?> {
        val folder = requireNotNull(Drive.folderId(link.orEmpty())) {
            "Esse link não é de uma pasta do Google Drive. No Drive, use \"Copiar link\" na pasta."
        }
        open(folder)
        saveFolder(folder)
        return list()
    }

    fun download(id: String?) {
        synchronized(this) {
            val game = find(id)
            if (jobs[game.id]?.error == "") return
            jobs[game.id] = Job(game)
            if (worker == null) worker = thread(name = "games", isDaemon = true) { work() }
        }
    }

    // Stops the game's download, if any, and deletes it from the box. It stays
    // on Drive.
    fun remove(id: String?) {
        val (game, running) = synchronized(this) {
            val game = find(id)
            val job = jobs.remove(game.id)
            job?.cancelled?.countDown()
            game to job?.takeIf { it.running }
        }
        if (running == null) return delete(game)
        // The worker is using the files of a running download, so it is the one
        // that deletes them, as soon as it lets go.
        runCatching { running.download?.close() }
        running.ended.await(3, TimeUnit.SECONDS)
    }

    private fun find(id: String?): Game =
        requireNotNull(shelf.values.flatten().firstOrNull { it.id == id }) {
            "Esse jogo não está mais na lista. Toque em Atualizar."
        }

    private fun describe(game: Game, parts: Map<String, Long>): Map<String, Any?> {
        val job = jobs[game.id]
        val present = game.files.mapNotNull { onBox[it.path.lowercase()] }
        val size = present.sum() + game.files.sumOf { parts[it.id] ?: 0 }
        return mapOf(
            "id" to game.id,
            "name" to game.name,
            "onDrive" to (game.files.first().id != null),
            "state" to when {
                job != null -> if (job.error.isNotEmpty()) "failed" else if (job.running) "downloading" else "queued"
                present.size == game.files.size -> "box"
                size > 0 -> "partial"
                else -> "drive"
            },
            "size" to size,
            "error" to job?.error.orEmpty(),
            "file" to (job?.file ?: 0) + 1,
            "files" to game.files.size,
            "done" to (job?.done ?: 0),
            "total" to job?.size,
        )
    }

    // Reads the folder: a subfolder per console, and in those the games, loose
    // or each in a folder of its own.
    private fun open(folder: String) {
        val pool = Executors.newFixedThreadPool(4)
        val files = try {
            fun read(entries: List<Drive.Entry>, path: (String) -> String): List<Pair<String, Future<Drive.Folder>>> =
                entries.map { path(it.name) to pool.submit(Callable { drive.folder(it.id) }) }

            val top = drive.folder(folder)
            val consoles = read(top.folders.visible()) { consoleFolder(it) + "/" }
            val games = consoles.flatMap { (path, console) ->
                read(console.get().folders.visible()) { path + safeName(it) + "/" }
            }
            top.files.visible().map { GameFile(it.id, safeName(it.name)) } + (consoles + games).flatMap { (path, listed) ->
                listed.get().files.visible().map { GameFile(it.id, path + safeName(it.name)) }
            }
        } catch (error: Exception) {
            val cause = (error as? ExecutionException)?.cause ?: error
            log("could not read the games folder: $cause")
            throw cause as? GameException
                ?: GameException("O box não conseguiu ler a pasta no Google Drive. Ele está com internet?")
        } finally {
            pool.shutdownNow()
        }
        synchronized(this) {
            onDrive = files.distinctBy { it.path.lowercase() }
            driveError = ""
            // What is left of a file that is no longer there cannot be finished.
            val wanted = (files + jobs.values.flatMap { it.game.files }).mapTo(HashSet()) { part(it).name }
            partsFolder().listFiles().orEmpty().filter { it.name !in wanted }.forEach { it.delete() }
        }
    }

    // Computers leave files like .DS_Store in folders they upload.
    private fun List<Drive.Entry>.visible() = filterNot { it.name.isEmpty() || it.name.startsWith(".") }

    // The size of each file in the games folder, by its path in it.
    private fun filesOnBox(): Map<String, Long> {
        val folder = gamesFolder.shellQuoted()
        val output = shell.run(
            "mkdir -p $folder && cd $folder && find . -type f ! -name '.*' -exec stat -c '%s %n' {} +",
        )
        return output.lines().filter { it.isNotEmpty() }.associate {
            it.substringAfter(' ').removePrefix("./") to it.substringBefore(' ').toLong()
        }
    }

    private fun part(file: GameFile) = File(partsFolder(), "${file.id}.part")

    private fun partSizes(): Map<String, Long> =
        partsFolder().listFiles().orEmpty().associate { it.name.removeSuffix(".part") to it.length() }

    private fun delete(game: Game) {
        for (file in game.files) if (file.id != null) part(file).delete()
        val paths = game.files.map { "$gamesFolder/${it.path}" }
        // A game's own folder goes with it, but not the console's.
        val folder = paths.first().substringBeforeLast('/').takeIf { game.files.first().path.count { c -> c == '/' } > 1 }
        shell.run(
            "rm -f ${paths.joinToString(" ") { it.shellQuoted() }}" +
                if (folder != null) "; rmdir ${folder.shellQuoted()} 2>/dev/null; true" else "",
        )
        synchronized(this) { onBox = onBox - game.files.map { it.path.lowercase() }.toSet() }
    }

    private fun next(): Job? = synchronized(this) {
        val job = jobs.values.firstOrNull { !it.running && it.error.isEmpty() }
        if (job == null) worker = null else job.running = true
        job
    }

    private fun work() {
        while (true) {
            val job = next() ?: return
            val game = job.game
            try {
                // Lists go last, so the emulator never finds one without its files.
                game.files.sortedBy { it.listLevel }.forEachIndexed { index, file ->
                    job.file = index
                    if (synchronized(this) { file.path.lowercase() !in onBox }) fetch(job, file)
                }
                synchronized(this) { jobs.remove(game.id, job) }
                log("downloaded ${game.name}")
            } catch (error: Exception) {
                log("download of ${game.name} stopped: $error")
                if (job.isCancelled) {
                    runCatching { delete(game) }
                } else {
                    synchronized(this) { job.error = error.message ?: error.javaClass.simpleName }
                }
            } finally {
                job.ended.countDown()
            }
        }
    }

    // Downloads one file and puts it in the games folder. A dropped connection is
    // tried again from where it stopped, as long as it keeps advancing.
    private fun fetch(job: Job, file: GameFile) {
        val part = part(file)
        var failures = 0
        while (true) {
            val before = part.length()
            try {
                copy(job, file, part)
                place(part, file)
                return
            } catch (error: GameException) {
                throw error
            } catch (error: IOException) {
                if (job.isCancelled) throw error
                log("${file.path}: $error")
                failures = if (part.length() > before) 1 else failures + 1
                if (failures == MAX_FAILURES) {
                    throw GameException("A conexão com o Google Drive caiu. Toque em Continuar para seguir de onde parou.")
                }
                job.cancelled.await(retryDelayMs(failures), TimeUnit.MILLISECONDS)
            }
        }
    }

    private fun copy(job: Job, file: GameFile, part: File) {
        // Asks again for the last byte it has, because asking for nothing is an
        // error, and the file may already be whole.
        val from = maxOf(part.length() - 1, 0)
        drive.download(file.id!!, from).use { download ->
            job.download = download
            RandomAccessFile(part, "rw").use { output ->
                output.setLength(download.offset)
                output.seek(download.offset)
                job.done = download.offset
                job.size = download.size
                val missing = (download.size ?: 0) - download.offset - (freeBytes() - KEEP_FREE_BYTES)
                if (missing > 0) {
                    throw GameException("Falta espaço no box: libere mais ${missing / 1_000_000 + 1} MB e tente de novo.")
                }
                val buffer = ByteArray(128 * 1024)
                while (true) {
                    if (job.isCancelled) throw IOException("cancelled")
                    val count = download.content.read(buffer)
                    if (count < 0) break
                    try {
                        output.write(buffer, 0, count)
                    } catch (error: IOException) {
                        throw GameException("O box não conseguiu gravar o jogo: ${error.message}")
                    }
                    job.done += count
                }
                if (download.size != null && job.done != download.size) throw IOException("ended at ${job.done} of ${download.size}")
                // A box is often switched off at the plug.
                output.fd.sync()
            }
        }
    }

    private fun place(part: File, file: GameFile) {
        val target = "$gamesFolder/${file.path}"
        val size = part.length()
        try {
            shell.run(
                "mkdir -p ${target.substringBeforeLast('/').shellQuoted()} && " +
                    "mv -f ${part.path.shellQuoted()} ${target.shellQuoted()}",
            )
        } catch (error: IOException) {
            // Without a connection to the shell it is worth trying again.
            throw if (shell.connected) GameException("O box não conseguiu guardar o jogo: ${error.message}") else error
        }
        synchronized(this) { onBox = onBox + (file.path.lowercase() to size) }
    }

    private companion object {
        const val MAX_FAILURES = 8

        // The list is worth more than the news of an update.
        const val CHECK_WAIT_MS = 3_000L

        // Android misbehaves when its storage fills up.
        const val KEEP_FREE_BYTES = 300_000_000L
    }
}
