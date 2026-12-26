package io.github.marianovale.unitv.games

import io.github.marianovale.unitv.remote.Shell
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.DigestInputStream
import java.security.MessageDigest
import kotlin.concurrent.thread

// Jogos UniTV, the app that runs the games: this repository's version of
// Lemuroid (unitv/jogos), installed and updated from its GitHub release without
// a computer. Android refuses an update that is signed with another key.
class Emulator(
    // The version code on the box, or null when it is not installed.
    private val installed: () -> Long?,
    private val install: (File) -> Unit,
    private val shell: Shell,
    private val folder: () -> File,
    private val release: String = "https://github.com/marianovale/rea/releases/download/unitv-jogos-latest/",
    private val appData: String = "/sdcard/Android/data",
    private val log: (String) -> Unit = {},
) {
    private class Release(val version: Long, val sha256: String)

    // What is being done about the app, if anything.
    private var task = ""
    private var error = ""
    private var latest: Release? = null
    private var checkedAt = 0L
    @Volatile private var done = 0L
    @Volatile private var total: Long? = null

    @Synchronized
    fun describe(): Map<String, Any?> = mapOf(
        "package" to PACKAGE,
        "state" to task.ifEmpty {
            val version = installed()
            if (version == null) "missing" else if (version < (latest?.version ?: 0)) "outdated" else "installed"
        },
        "error" to error,
        "done" to done,
        "total" to total,
    )

    // Looks for a new version, unless it did a short while ago. Without one, or
    // without internet, the app on the box is as good as before.
    fun check(now: Boolean = false) {
        synchronized(this) {
            if (!now && checkedAt != 0L && System.nanoTime() - checkedAt < CHECK_AGAIN_NS) return
            checkedAt = System.nanoTime()
        }
        try {
            val found = readRelease()
            synchronized(this) { latest = found }
        } catch (error: IOException) {
            log("could not look for a new $PACKAGE: $error")
        }
    }

    @Synchronized
    fun start() {
        if (task == "downloading" || task == "installing") return
        done = 0
        total = null
        become("downloading")
        thread(name = "emulator", isDaemon = true) {
            val apk = File(folder(), "emulator.apk")
            try {
                val found = download(apk)
                become("installing")
                install(apk)
                prepare()
                synchronized(this) { latest = found }
                become("")
                log("installed $PACKAGE")
            } catch (error: Exception) {
                log("could not install $PACKAGE: $error")
                become("failed", (error as? GameException)?.message ?: "Não deu para instalar o emulador: ${error.message}")
            } finally {
                apk.delete()
            }
        }
    }

    @Synchronized
    private fun become(task: String, error: String = "") {
        this.task = task
        this.error = error
    }

    // The app works without this too: it asks for the permission on the TV.
    private fun prepare() {
        val old = "$appData/$LEMUROID/files"
        val new = "$appData/$PACKAGE/files"
        for (command in listOf(
            "pm grant $PACKAGE android.permission.READ_EXTERNAL_STORAGE",
            // Progress made in Lemuroid itself, which came before, is brought
            // over once.
            "for kind in saves states state-previews; do " +
                "if [ -d $old/\$kind ] && [ ! -e $new/\$kind ]; then mkdir -p $new && cp -R $old/\$kind $new/; fi; done",
        )) {
            try {
                shell.run(command)
            } catch (error: IOException) {
                log("$command: $error")
            }
        }
    }

    private fun readRelease(): Release {
        val connection = open("version.json")
        try {
            val json = JSONObject(connection.inputStream.use { it.readBytes() }.decodeToString())
            return Release(json.getLong("versionCode"), json.getString("sha256"))
        } catch (error: JSONException) {
            throw IOException(error)
        } finally {
            connection.disconnect()
        }
    }

    // Returns the release that the file is from.
    private fun download(apk: File): Release {
        val digest = MessageDigest.getInstance("SHA-256")
        val found = try {
            val found = readRelease()
            val connection = open("unitv-jogos.apk")
            try {
                total = connection.contentLengthLong.takeIf { it > 0 }
                DigestInputStream(connection.inputStream, digest).use { input ->
                    apk.outputStream().use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val count = input.read(buffer)
                            if (count < 0) break
                            output.write(buffer, 0, count)
                            done += count
                        }
                    }
                }
            } finally {
                connection.disconnect()
            }
            if (total != null && total != done) throw IOException("chegaram $done de $total bytes")
            found
        } catch (error: IOException) {
            throw GameException("O download do emulador parou (${error.message}). Tente de novo.")
        }
        // A new version may have been published between the two.
        if (digest.digest().joinToString("") { "%02x".format(it) } != found.sha256) {
            throw GameException("O emulador baixado não é o esperado. Tente de novo.")
        }
        return found
    }

    // GitHub answers with a redirect to its file host, which is followed.
    private fun open(name: String): HttpURLConnection {
        val connection = URL(release + name).openConnection() as HttpURLConnection
        connection.connectTimeout = 15_000
        connection.readTimeout = 30_000
        if (connection.responseCode == 200) return connection
        connection.disconnect()
        throw IOException("HTTP ${connection.responseCode}")
    }

    companion object {
        const val PACKAGE = "io.github.marianovale.jogos"
        private const val LEMUROID = "com.swordfish.lemuroid"
        private const val CHECK_AGAIN_NS = 3_600_000_000_000L
    }
}
