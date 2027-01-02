package io.github.marianovale.unitv.box

import android.content.Context
import android.os.Environment
import android.os.PowerManager
import android.os.StatFs
import android.util.Log
import io.github.marianovale.unitv.checkup.Checkup
import io.github.marianovale.unitv.checkup.Space
import io.github.marianovale.unitv.games.Drive
import io.github.marianovale.unitv.games.Emulator
import io.github.marianovale.unitv.games.GameException
import io.github.marianovale.unitv.games.Games
import io.github.marianovale.unitv.remote.Api
import io.github.marianovale.unitv.remote.HttpServer
import io.github.marianovale.unitv.remote.ShellDevice
import java.net.Inet4Address
import java.net.NetworkInterface
import java.security.SecureRandom

// Everything the remote needs, owned once per app process: the adb session
// to the box itself, the device driver, the games, and the HTTP server for the
// phone.
// RemoteService starts it; MainActivity only reads it.
object BoxRemote {
    const val PORT = 8787

    private var running: Running? = null
    private val audio = AudioKeeper(::log)

    private class Running(val adb: LocalAdb, val device: ShellDevice, val server: HttpServer)

    val adbState: LocalAdb.State? get() = running?.adb?.state
    val adbDetail: String get() = running?.adb?.detail.orEmpty()
    val fastKeysReady: Boolean get() = running?.device?.fastKeysReady == true
    val fastKeysError: String get() = running?.device?.fastKeysError.orEmpty()
    val lastKey: String get() = running?.device?.lastKey.orEmpty()

    @Synchronized
    fun start(context: Context) {
        if (running != null) return
        val app = context.applicationContext
        val adb = LocalAdb(app.filesDir)
        val device = ShellDevice(
            adb,
            openInjector = { adb.startInjector(app.applicationInfo.sourceDir) },
            log = ::log,
        )
        val html = app.assets.open("index.html").use { it.readBytes() }
        val games = Games(
            Drive(),
            adb,
            Emulator(
                installed = {
                    runCatching { app.packageManager.getPackageInfo(Emulator.PACKAGE, 0).longVersionCode }.getOrNull()
                },
                install = adb::install,
                shell = adb,
                folder = { app.cacheDir },
                log = ::log,
            ),
            partsFolder = {
                app.getExternalFilesDir("downloads")
                    ?: throw GameException("O armazenamento do box ainda não está pronto. Tente de novo em um minuto.")
            },
            freeBytes = { StatFs(Environment.getExternalStorageDirectory().path).availableBytes },
            savedFolder = { prefs(app).getString("games_folder", null) },
            saveFolder = { prefs(app).edit().putString("games_folder", it).apply() },
            log = ::log,
        )
        val checkup = Checkup(
            adb,
            apps = { installedApps(app) },
            space = { StatFs(Environment.getDataDirectory().path).let { Space(it.totalBytes, it.availableBytes) } },
            sha1 = ::sha1,
            adbAsksPermission = adb::asksPermission,
            version = app.packageManager.getPackageInfo(app.packageName, 0).versionName.orEmpty(),
        )
        val api = Api(device, games, checkup, token = { token(app) }, html = { html })
        val server = HttpServer(api, PORT, log = ::log).start()
        adb.connect()
        device.startFastKeys()
        running = Running(adb, device, server)
        if (keepAudio(app)) startAudio(app)
    }

    @Synchronized
    fun stop() {
        val current = running ?: return
        running = null
        audio.stop()
        current.server.close()
        current.device.close()
        current.adb.close()
    }

    // `adb logcat -s UnitvRemote` on the computer shows these.
    private fun log(message: String) {
        Log.i("UnitvRemote", message)
    }

    fun reconnect() {
        running?.device?.reconnect()
    }

    // On by default: the box this was made for feeds an optical-to-RCA
    // converter that pops whenever the output stops.
    fun keepAudio(context: Context) = prefs(context).getBoolean("keep_audio", true)

    @Synchronized
    fun setKeepAudio(context: Context, on: Boolean) {
        prefs(context).edit().putBoolean("keep_audio", on).apply()
        if (on && running != null) startAudio(context) else audio.stop()
    }

    private fun startAudio(context: Context) {
        val power = context.applicationContext.getSystemService(PowerManager::class.java)
        audio.start(awake = power::isInteractive)
    }

    // The box has just gone to sleep or woken up.
    fun screenChanged() = audio.checkNow()

    // How the service started and whether the optical sound is on.
    fun describe(): String = "Início: ${RemoteService.started}\nÁudio óptico: ${audio.status}"

    // Runs on a background thread: it calls the box's shell.
    fun diagnose(context: Context): String = listOf(
        describe(),
        GamepadReport.describe(context),
        running?.device?.diagnose() ?: "O serviço do controle não está rodando.",
    ).joinToString("\n")

    fun update(context: Context) {
        val adb = running?.adb ?: return
        Updater.start(context) { apk -> adb.install(apk) }
    }

    // The token survives restarts so the bookmark on the phone keeps working.
    @Synchronized
    fun token(context: Context): String {
        val prefs = prefs(context)
        prefs.getString("token", null)?.let { return it }
        return newToken(context)
    }

    // Invalidates every phone that had the old link.
    @Synchronized
    fun newToken(context: Context): String {
        val bytes = ByteArray(12).also { SecureRandom().nextBytes(it) }
        val token = bytes.joinToString("") { "%02x".format(it) }
        prefs(context).edit().putString("token", token).apply()
        return token
    }

    fun links(context: Context): List<String> =
        lanAddresses().map { "http://$it:$PORT/#t=${token(context)}" }

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences("remote", Context.MODE_PRIVATE)

    private fun lanAddresses(): List<String> =
        NetworkInterface.getNetworkInterfaces().toList()
            .filter { it.isUp && !it.isLoopback }
            .flatMap { it.inetAddresses.toList() }
            .filterIsInstance<Inet4Address>()
            .map { it.hostAddress.orEmpty() }
            .filter { it.isNotEmpty() }
}
