package io.github.marianovale.unitv.box

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.SystemClock
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import kotlin.random.Random

// Keeps the digital audio output (optical/S/PDIF) running. When nothing plays,
// Android stops the output after a few seconds; an optical-to-RCA converter
// then loses its signal and pops when sound comes back. A looped, inaudible
// signal keeps it locked. It is dither at the lowest 16-bit level (about
// -90 dB), not pure zeros, because some converters also mute on all-zero data.
//
// The signal can end by itself: the sound system may not be ready while the box
// starts, may crash, or may stay stuck after a standby. So this looks at it
// every few seconds and plays it again when it no longer advances.
class AudioKeeper(private val log: (String) -> Unit) {
    private var checks: ScheduledExecutorService? = null
    private var track: AudioTrack? = null
    private var position = NOT_CHECKED
    private var playingSince = 0L
    private var played = 0
    private var error = ""

    @get:Synchronized
    val status: String
        get() = when {
            checks == null -> "normal (desligado)"
            track == null -> "não está tocando ${error.ifEmpty { "ainda" }}"
            else -> "tocando há ${duration(SystemClock.elapsedRealtime() - playingSince)}" +
                if (played > 1) ", refeito ${played - 1}x" else ""
        }

    @Synchronized
    fun start() {
        if (checks != null) return
        played = 0
        checks = Executors.newSingleThreadScheduledExecutor { Thread(it, "audio-keeper").apply { isDaemon = true } }
            .apply { scheduleWithFixedDelay(::check, 0, CHECK_SECONDS, TimeUnit.SECONDS) }
    }

    @Synchronized
    fun stop() {
        checks?.shutdown()
        checks = null
        release()
    }

    @Synchronized
    private fun check() {
        if (checks == null) return
        // Asking for the position also moves the signal to the current output
        // when Android has changed it.
        val now = track?.playbackHeadPosition
        if (now != null && now != position) {
            position = now
            return
        }
        release()
        try {
            track = play()
            playingSince = SystemClock.elapsedRealtime()
            played++
            error = ""
        } catch (failure: Exception) {
            error = "(${failure.message ?: failure.javaClass.simpleName})"
        }
        log("audio keep-alive: $status")
    }

    private fun play(): AudioTrack {
        val frames = SAMPLE_RATE // one second, looped
        val samples = ShortArray(frames * 2) { (Random.nextInt(3) - 1).toShort() }
        val track = AudioTrack.Builder()
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_UNKNOWN)
                    .build(),
            )
            .setAudioFormat(
                AudioFormat.Builder()
                    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(SAMPLE_RATE)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
                    .build(),
            )
            .setTransferMode(AudioTrack.MODE_STATIC)
            .setBufferSizeInBytes(samples.size * 2)
            .build()
        try {
            track.write(samples, 0, samples.size)
            track.setLoopPoints(0, frames, -1)
            track.play()
        } catch (failure: Exception) {
            track.release()
            throw failure
        }
        return track
    }

    private fun release() {
        track?.run {
            runCatching { stop() }
            release()
        }
        track = null
        position = NOT_CHECKED
    }

    private companion object {
        const val SAMPLE_RATE = 48_000
        const val CHECK_SECONDS = 5L
        const val NOT_CHECKED = -1
    }
}
