package io.github.marianovale.unitv.injector

import android.os.SystemClock
import android.view.InputDevice
import android.view.InputEvent
import android.view.KeyCharacterMap
import android.view.KeyEvent
import kotlin.system.exitProcess

// Presses keys on the box. It runs outside the app, with `app_process` and as
// adb's `shell` user, because only that user may inject input into other apps;
// scrcpy works the same way. It says "READY", then reads monkey's commands on
// stdin ("press KEYCODE_X", "type word") and answers each with "OK" or
// "ERROR ...", so the app can use it in place of monkey. Unlike monkey it opens
// no network port: monkey binds to whatever "localhost" resolves to, and on the
// UniTV V10 the hosts file that defines it can go missing.
//
// It also keeps the game controllers working; "gamepads" answers how they are.
object Injector {
    @JvmStatic
    fun main(args: Array<String>) {
        val input = try {
            Input()
        } catch (error: Throwable) {
            reply("ERROR ${describe(error)}")
            return
        }
        reply("READY")
        val gamepads = Gamepads().apply { start() }
        while (true) {
            val command = readLine()?.trim() ?: exitProcess(0)
            reply(
                try {
                    if (command == "gamepads") {
                        "OK ${gamepads.describe()}"
                    } else {
                        input.run(command)
                        "OK"
                    }
                } catch (error: Throwable) {
                    "ERROR ${describe(error)}"
                },
            )
        }
    }

    private fun reply(line: String) {
        println(line)
        System.out.flush()
    }

    internal fun describe(error: Throwable): String {
        val cause = generateSequence(error) { it.cause }.last()
        return "${cause.javaClass.simpleName}: ${cause.message}".replace('\n', ' ')
    }
}

private class Input {
    private val manager: Any = Class.forName("android.hardware.input.InputManager")
        .getMethod("getInstance").invoke(null)!!
    private val injectInputEvent = manager.javaClass
        .getMethod("injectInputEvent", InputEvent::class.java, Int::class.javaPrimitiveType)

    // Loaded with the first text, so that keys do not depend on it.
    private val characters by lazy { KeyCharacterMap.load(KeyCharacterMap.VIRTUAL_KEYBOARD) }

    fun run(command: String) {
        when {
            command.startsWith("press ") -> press(command.removePrefix("press "))
            command.startsWith("type ") -> type(command.removePrefix("type "))
            else -> throw IllegalArgumentException("unknown command")
        }
    }

    private fun press(name: String) {
        val code = KeyEvent.keyCodeFromString(name)
        require(code != KeyEvent.KEYCODE_UNKNOWN) { "unknown key $name" }
        val now = SystemClock.uptimeMillis()
        for (action in intArrayOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP)) {
            inject(
                KeyEvent(
                    now, now, action, code, 0, 0,
                    KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD,
                ),
            )
        }
    }

    private fun type(text: String) {
        val events = characters.getEvents(text.toCharArray())
            ?: throw IllegalArgumentException("cannot type this text")
        for (event in events) inject(event)
    }

    private fun inject(event: InputEvent) {
        val accepted = injectInputEvent.invoke(manager, event, INJECT_ASYNC) as Boolean
        check(accepted) { "the system refused the event" }
    }

    private companion object {
        // InputManager.INJECT_INPUT_EVENT_MODE_ASYNC: queue the event and
        // return, as a hardware remote would. The other modes wait for the app
        // on screen, which can take many seconds while it is still opening.
        const val INJECT_ASYNC = 0
    }
}
