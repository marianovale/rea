package io.github.marianovale.unitv.box

import android.os.SystemClock
import java.time.LocalTime
import java.time.format.DateTimeFormatter
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

// Keeps the digital audio output (optical/S/PDIF) running while the box is in
// use, by playing an inaudible signal.
//
// The signal can end by itself: the sound system may not be ready while the box
// starts, or may crash. So this looks at it every few seconds and plays it again
// when it no longer advances. Each new start of the output is a pop in the
// speakers, so:
// - while the box sleeps there is no signal. The box turns the output off then,
//   and playing again would only make it pop over and over;
// - the attempts get further apart while they do not last.
class AudioKeeper(
    private val log: (String) -> Unit,
    private val clock: () -> Long = SystemClock::elapsedRealtime,
    private val play: () -> Signal = ::InaudibleTrack,
) {
    interface Signal {
        // Changes for as long as the signal is really playing.
        val position: Int
        fun stop()
    }

    private var checks: ScheduledExecutorService? = null
    private var awake: () -> Boolean = { true }
    private var signal: Signal? = null
    private var position = 0
    private var lookedAt = 0L
    private var playingSince = 0L
    private var nextTry = 0L
    private var retryAfter = FIRST_RETRY_MS
    private var asleep = false
    private val history = ArrayDeque<String>()

    @get:Synchronized
    val status: String
        get() {
            val now = when {
                checks == null -> "normal (desligado)"
                asleep -> "parado, box em repouso"
                signal == null -> "não está tocando"
                else -> "tocando há ${duration(clock() - playingSince)}"
            }
            return (listOf(now) + history).joinToString("; ")
        }

    @Synchronized
    fun start(awake: () -> Boolean) {
        if (checks != null) return
        this.awake = awake
        startOver()
        checks = Executors.newSingleThreadScheduledExecutor { Thread(it, "audio-keeper").apply { isDaemon = true } }
            .apply { scheduleWithFixedDelay(::check, 0, CHECK_SECONDS, TimeUnit.SECONDS) }
    }

    @Synchronized
    fun stop() {
        checks?.shutdown()
        checks = null
        release()
    }

    // For when the box has just gone to sleep or woken up.
    @Synchronized
    fun checkNow() {
        checks?.execute(::check)
    }

    @Synchronized
    private fun check() {
        if (checks != null) check(awake())
    }

    @Synchronized
    internal fun check(awake: Boolean) {
        if (!awake) {
            if (!asleep) note("repouso")
            asleep = true
            release()
            return
        }
        if (asleep) startOver()
        val now = clock()
        signal?.let {
            // Right after the last look it may not have advanced yet.
            if (now - lookedAt < SOON_MS) return
            lookedAt = now
            // Asking for the position also moves the signal to the current
            // output when Android has changed it.
            val last = position
            position = it.position
            if (position != last) {
                if (now - playingSince >= LASTING_MS) retryAfter = FIRST_RETRY_MS
                return
            }
            note("parou")
            release()
        }
        if (now < nextTry) return
        nextTry = now + retryAfter
        retryAfter = (retryAfter * 2).coerceAtMost(LAST_RETRY_MS)
        try {
            signal = play().also { position = it.position }
            lookedAt = now
            playingSince = now
            note("tocou")
        } catch (failure: Exception) {
            note("falhou (${failure.message ?: failure.javaClass.simpleName})")
        }
    }

    private fun startOver() {
        asleep = false
        nextTry = 0
        retryAfter = FIRST_RETRY_MS
    }

    private fun release() {
        signal?.stop()
        signal = null
    }

    // The box's system log is off, so the diagnostics screen shows the last ones.
    private fun note(event: String) {
        log("audio keep-alive: $event")
        history.addLast("${LocalTime.now().format(TIME)} $event")
        if (history.size > HISTORY) history.removeFirst()
    }

    private companion object {
        const val CHECK_SECONDS = 5L
        const val SOON_MS = 2_000L
        const val FIRST_RETRY_MS = 5_000L
        const val LAST_RETRY_MS = 600_000L
        const val LASTING_MS = 60_000L
        const val HISTORY = 6
        val TIME: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm:ss")
    }
}

fun duration(milliseconds: Long): String {
    val seconds = milliseconds / 1000
    return when {
        seconds < 120 -> "$seconds s"
        seconds < 2 * 3600 -> "${seconds / 60} min"
        else -> "${seconds / 3600} h"
    }
}
