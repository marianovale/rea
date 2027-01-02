package io.github.marianovale.unitv.box

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.wifi.WifiManager
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import io.github.marianovale.unitv.R
import java.io.FileDescriptor
import java.io.PrintWriter

// Keeps the remote running while the box is on. A foreground service is
// what stops Android from killing it to free memory on a 1 GB box.
class RemoteService : Service() {
    private var wifiLock: WifiManager.WifiLock? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) = BoxRemote.screenChanged()
    }

    override fun onCreate() {
        super.onCreate()
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, getString(R.string.app_name), NotificationManager.IMPORTANCE_LOW),
        )
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_remote)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(getString(R.string.notification_text, BoxRemote.PORT))
            .setContentIntent(open)
            .setOngoing(true)
            .build()
        startForeground(NOTIFICATION_ID, notification)
        // For a box on Wi-Fi: keeps it out of power save, where it can miss
        // the broadcasts a phone sends to find it. No effect on a wired box.
        @Suppress("DEPRECATION")
        wifiLock = applicationContext.getSystemService(WifiManager::class.java)
            .createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "unitv:remote")
            .apply {
                setReferenceCounted(false)
                acquire()
            }
        // Keeps the CPU running while the screen is off. Without it the box
        // suspends when it sleeps, its network goes quiet, and nothing on the
        // network (the phone, Alexa) can wake it again.
        wakeLock = getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "unitv:remote")
            .apply {
                setReferenceCounted(false)
                acquire()
            }
        registerReceiver(
            screenReceiver,
            IntentFilter().apply {
                addAction(Intent.ACTION_SCREEN_OFF)
                addAction(Intent.ACTION_SCREEN_ON)
            },
        )
        KeepRunningJob.schedule(this)
        try {
            BoxRemote.start(this)
        } catch (error: Exception) {
            // Most likely the port is taken; MainActivity shows the state.
            lastError = error.message ?: error.javaClass.simpleName
            stopSelf()
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (started.isEmpty()) {
            // Android starts it again without an intent after closing it.
            val by = intent?.getStringExtra(STARTED_BY) ?: "o Android reabriu o serviço"
            started = "$by, ${duration(SystemClock.elapsedRealtime())} depois de o box ligar"
        }
        return START_STICKY
    }

    // `adb shell dumpsys activity service io.github.marianovale.unitv` shows this.
    override fun dump(descriptor: FileDescriptor, writer: PrintWriter, args: Array<String>?) {
        writer.println(BoxRemote.describe())
    }

    override fun onDestroy() {
        wifiLock?.release()
        wifiLock = null
        wakeLock?.release()
        wakeLock = null
        unregisterReceiver(screenReceiver)
        BoxRemote.stop()
        started = ""
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        private const val CHANNEL = "remote"
        private const val NOTIFICATION_ID = 1
        private const val STARTED_BY = "started_by"

        @Volatile var lastError = ""
            private set

        // What started the service, and how long after the box was turned on.
        @Volatile var started = ""
            private set

        fun start(context: Context, by: String) {
            lastError = ""
            context.startForegroundService(Intent(context, RemoteService::class.java).putExtra(STARTED_BY, by))
        }

        fun startInBackground(context: Context, by: String) {
            try {
                start(context, by)
            } catch (error: IllegalStateException) {
                // Newer Androids only allow it at some moments.
                Log.w("UnitvRemote", "could not start in the background: ${error.message}")
            }
        }
    }
}
