package io.github.marianovale.unitv.box

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import kotlin.concurrent.thread

// Updates the app from the TV, without a computer: the UniTV workflow
// publishes each signed build from main as a fixed GitHub release, and the app
// installs it through its own adb session. Android only accepts an update
// signed with the same key, so nothing else can be installed this way.
object Updater {
    private const val RELEASE =
        "https://github.com/marianovale/rea/releases/download/unitv-box-latest/"

    @Volatile var status = ""
        private set

    @Volatile private var running = false

    fun start(context: Context, install: (File) -> Unit) {
        if (running) return
        running = true
        val app = context.applicationContext
        thread(name = "updater", isDaemon = true) {
            try {
                status = "Procurando atualização…"
                val latest = JSONObject(String(download(RELEASE + "version.json")))
                val code = latest.getLong("versionCode")
                val name = latest.optString("versionName", code.toString())
                val installed = app.packageManager.getPackageInfo(app.packageName, 0)
                if (code <= installed.longVersionCode) {
                    status = "Já está na versão mais nova (${installed.versionName})."
                    return@thread
                }
                status = "Baixando a versão $name…"
                val apk = File(app.cacheDir, "update.apk")
                apk.writeBytes(download(RELEASE + "unitv-box.apk"))
                status = "Instalando a versão $name. O app reinicia sozinho."
                install(apk)
            } catch (error: Exception) {
                status = "Não foi possível atualizar: ${error.message ?: error.javaClass.simpleName}"
            } finally {
                running = false
            }
        }
    }

    // GitHub answers release downloads with a redirect to its file host,
    // which HttpURLConnection follows between https hosts.
    private fun download(url: String): ByteArray {
        val connection = URL(url).openConnection() as HttpURLConnection
        connection.connectTimeout = 15_000
        connection.readTimeout = 30_000
        try {
            if (connection.responseCode != 200) throw IOException("HTTP ${connection.responseCode} em $url")
            return connection.inputStream.use { it.readBytes() }
        } finally {
            connection.disconnect()
        }
    }
}
