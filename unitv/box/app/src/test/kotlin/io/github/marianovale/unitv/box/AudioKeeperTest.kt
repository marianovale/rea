package io.github.marianovale.unitv.box

import kotlin.test.Test
import kotlin.test.assertContains
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class AudioKeeperTest {
    private var now = 1_000_000L
    private var advances = true
    private var playing = 0
    private val starts = mutableListOf<Long>()

    private val keeper = AudioKeeper(log = {}, clock = { now }, play = {
        starts += now
        playing++
        object : AudioKeeper.Signal {
            private val born = now
            override var position = 0
                get() {
                    if (advances) field = ((now - born) / 1000).toInt()
                    return field
                }
                private set
            override fun stop() {
                playing--
            }
        }
    })

    // Checks every 5 seconds, as the keeper does, and says how often the sound started.
    private fun pass(minutes: Int, awake: Boolean = true): Int {
        val before = starts.size
        repeat(minutes * 12) {
            keeper.check(awake)
            now += 5_000
        }
        return starts.size - before
    }

    @Test
    fun `a signal that plays is left alone`() {
        assertEquals(1, pass(minutes = 60))
        assertEquals(1, playing)
    }

    @Test
    fun `a sleeping box gets no signal and a woken one gets it at once`() {
        pass(minutes = 5)
        advances = false // The box turns the output off.
        assertEquals(0, pass(minutes = 60, awake = false))
        assertEquals(0, playing)

        advances = true
        keeper.check(awake = true)
        assertEquals(now, starts.last())
        now += 5_000
        assertEquals(0, pass(minutes = 60))
        assertEquals(1, playing)
    }

    @Test
    fun `a signal that stops is played again at once`() {
        pass(minutes = 5)
        advances = false
        keeper.check(awake = true)
        assertEquals(now, starts.last())
        assertEquals(2, starts.size)
        assertEquals(1, playing)
    }

    @Test
    fun `a look right after another one does not take the signal as stopped`() {
        keeper.check(awake = true)
        now += 10
        keeper.check(awake = true)
        now += 10
        keeper.check(awake = true)
        assertEquals(1, starts.size)
        assertEquals(1, playing)
    }

    @Test
    fun `an output that never plays is tried less and less`() {
        advances = false
        val tries = pass(minutes = 60)
        assertTrue(tries in 8..14, "$tries tries")
        val gaps = starts.zipWithNext { a, b -> b - a }
        assertEquals(gaps.sorted(), gaps)
        assertTrue(playing <= 1)
    }

    @Test
    fun `the status tells the last events`() {
        var awake = true
        keeper.start { awake }
        try {
            keeper.check(awake = true)
            assertContains(keeper.status, Regex("tocando há 0 s; \\d\\d:\\d\\d:\\d\\d tocou"))
            awake = false
            keeper.check(awake = false)
            assertContains(keeper.status, Regex("parado, box em repouso; .*tocou; .*repouso"))
        } finally {
            keeper.stop()
        }
    }
}
