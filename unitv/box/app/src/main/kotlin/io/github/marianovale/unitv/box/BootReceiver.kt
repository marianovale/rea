package io.github.marianovale.unitv.box

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

// Starts the remote when the box boots or the app is updated, so it works
// without opening the app.
// Android only delivers this after the app has been opened once.
open class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        EVENTS[intent.action]?.let { RemoteService.startInBackground(context, it) }
    }

    private companion object {
        const val BOOT = "sozinho, no aviso de que o box ligou"

        // What each one is called on the diagnostics screen.
        val EVENTS = mapOf(
            Intent.ACTION_BOOT_COMPLETED to BOOT,
            // Some boxes send this on a fast boot instead.
            "android.intent.action.QUICKBOOT_POWERON" to BOOT,
            // An update stops the app; this brings the remote back.
            Intent.ACTION_MY_PACKAGE_REPLACED to "sozinho, depois de uma atualização",
            Intent.ACTION_MEDIA_MOUNTED to "sozinho, quando o armazenamento ficou pronto",
            Intent.ACTION_TIME_CHANGED to "sozinho, quando o relógio foi acertado",
        )
    }
}

// Firmware for Allwinner chips can keep the boot broadcast from every app that
// is not on a list of its own ("prevent from boot complete broadcast"). These
// other ones also come at every boot: the storage is mounted, and a box without
// a clock battery gets the time from the network.
class StartupReceiver : BootReceiver()
