package io.github.marianovale.unitv.box

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import kotlin.random.Random

// Keeps the digital audio output (optical/S/PDIF) running. When nothing plays,
// Android stops the output after a few seconds; an optical-to-RCA converter
// then loses its signal and pops when sound comes back. A looped, inaudible
// signal keeps it locked. It is dither at the lowest 16-bit level (about
// -90 dB), not pure zeros, because some converters also mute on all-zero data.
class AudioKeeper {
    private var track: AudioTrack? = null

    @Synchronized
    fun start() {
        if (track != null) return
        val frames = SAMPLE_RATE // one second, looped
        val samples = ShortArray(frames * 2) { (Random.nextInt(3) - 1).toShort() }
        track = AudioTrack.Builder()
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
            .apply {
                write(samples, 0, samples.size)
                setLoopPoints(0, frames, -1)
                play()
            }
    }

    @Synchronized
    fun stop() {
        track?.run {
            runCatching { stop() }
            release()
        }
        track = null
    }

    private companion object {
        const val SAMPLE_RATE = 48_000
    }
}
