package io.github.marianovale.unitv.games

import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.DigestInputStream
import java.security.MessageDigest
import kotlin.concurrent.thread

// Lemuroid, the app that runs the games, installed from its own release on
// GitHub without a computer. Later versions are its own business: this one is
// known by its digest, so nothing else can be installed in its place.
class Emulator(
    private val isInstalled: () -> Boolean,
    private val install: (File) -> Unit,
    private val folder: () -> File,
    private val url: String = "https://github.com/Swordfish90/Lemuroid/releases/download/1.17.0/lemuroid-app-free-dynamic-release.apk",
    private val sha256: String = "d44cfa0cdc3e43fd91df97f625938366ccef9793b06a80b9e6fad97a6cd88e51",
    private val log: (String) -> Unit = {},
) {
    private var state = "missing"
    private var error = ""
    @Volatile private var done = 0L
    @Volatile private var total: Long? = null

    @Synchronized
    fun describe(): Map<String, Any?> = mapOf(
        "package" to PACKAGE,
        "state" to if (state == "missing" && isInstalled()) "installed" else state,
        "error" to error,
        "done" to done,
        "total" to total,
    )

    @Synchronized
    fun start() {
        if (state == "downloading" || state == "installing") return
        done = 0
        total = null
        become("downloading")
        thread(name = "emulator", isDaemon = true) {
            val apk = File(folder(), "lemuroid.apk")
            try {
                download(apk)
                become("installing")
                install(apk)
                become("missing")
                log("installed $PACKAGE")
            } catch (error: Exception) {
                log("could not install $PACKAGE: $error")
                become("failed", (error as? GameException)?.message ?: "Não deu para instalar o Lemuroid: ${error.message}")
            } finally {
                apk.delete()
            }
        }
    }

    @Synchronized
    private fun become(state: String, error: String = "") {
        this.state = state
        this.error = error
    }

    private fun download(apk: File) {
        val digest = MessageDigest.getInstance("SHA-256")
        val connection = URL(url).openConnection() as HttpURLConnection
        connection.connectTimeout = 15_000
        connection.readTimeout = 30_000
        try {
            if (connection.responseCode != 200) throw IOException("HTTP ${connection.responseCode}")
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
            if (total != null && total != done) throw IOException("chegaram $done de $total bytes")
        } catch (error: IOException) {
            throw GameException("O download do Lemuroid parou (${error.message}). Tente de novo.")
        } finally {
            connection.disconnect()
        }
        if (digest.digest().joinToString("") { "%02x".format(it) } != sha256) {
            throw GameException("O Lemuroid baixado não é o esperado. Tente de novo.")
        }
    }

    companion object {
        const val PACKAGE = "com.swordfish.lemuroid"
    }
}
