#!/usr/bin/env python3
"""Plays a game on an Android TV with a virtual Xbox pad, as people do on the box.

Usage: test_on_tv.py APK [SCREENSHOTS]

Needs an Android TV that adb can reach, normally an emulator. It also has a
keyboard, as many boxes do, which must not take player 1 from the pad.
"""

import json
import re
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

PACKAGE = "io.github.marianovale.jogos"
HOME = f"{PACKAGE}/com.swordfish.lemuroid.app.tv.main.MainTVActivity"
GAMES = "/sdcard/Jogos"
PAD_SOURCE = Path(__file__).parent.parent / "box/app/src/main/kotlin/io/github/marianovale/unitv/injector/VirtualPad.kt"

screenshots = Path(sys.argv[2] if len(sys.argv) > 2 else tempfile.mkdtemp())


def adb(*args: str, binary: bool = False):
    result = subprocess.run(["adb", *args], capture_output=True, timeout=300)
    if result.returncode:
        raise RuntimeError(f"adb {' '.join(args)}: {(result.stderr or result.stdout).decode()}")
    return result.stdout if binary else result.stdout.decode()


class Pad:
    """The pad that Controle UniTV shows to the box, made here by Android's own `hid` tool."""

    A = 1
    NO_BUTTON = 0

    def __init__(self):
        descriptor = re.search(r'DESCRIPTOR = bytes\(\s*"""(.*?)"""', PAD_SOURCE.read_text(), re.S)
        self.process = subprocess.Popen(["adb", "shell", "hid", "-"], stdin=subprocess.PIPE)
        self.send(
            command="register",
            name="Microsoft X-Box 360 pad",
            vid=0x045E,
            pid=0x028E,
            descriptor=[int(byte, 16) for byte in descriptor[1].split()],
        )
        time.sleep(3)
        self.report(self.NO_BUTTON)

    def send(self, **event):
        self.process.stdin.write(json.dumps({"id": 1, **event}).encode() + b"\n")
        self.process.stdin.flush()

    def report(self, buttons: int, dpad: int = 8):
        # Buttons, D-pad (clockwise from up, 8 at rest), two sticks and two triggers.
        self.send(command="report", report=list(struct.pack("<HB4h2h", buttons, dpad, 0, 0, 0, 0, 0, 0)))

    def press(self, button: int = NO_BUTTON, dpad: int = 8):
        self.report(button, dpad)
        time.sleep(0.1)  # Held for longer, it opens a menu.
        self.report(self.NO_BUTTON)
        time.sleep(1)


def texts() -> list[str]:
    """What is written on the screen."""
    try:
        adb("shell", "uiautomator dump /sdcard/window.xml")
        return [text for text in re.findall(r' text="([^"]*)"', adb("shell", "cat /sdcard/window.xml")) if text]
    except RuntimeError as error:
        # It refuses while something moves.
        return [f"({error})"]


def wait_for(what: str, seconds: int, seen):
    print(f"waiting for {what}", flush=True)
    deadline = time.monotonic() + seconds
    while True:
        last = seen()
        if last is True:
            return
        if time.monotonic() > deadline:
            raise AssertionError(f"no {what} in {seconds} s; the last was {last}")
        time.sleep(2)


def wait_for_text(text: str, seconds: int = 120):
    def seen():
        shown = texts()
        return True if text in shown else shown

    wait_for(f"“{text}” on the screen", seconds, seen)
    screenshot(text)


def screenshot(name: str):
    path = screenshots / f"{len(list(screenshots.iterdir())) + 1} {name}.png"
    path.write_bytes(adb("exec-out", "screencap", "-p", binary=True))


def brightness() -> int:
    """That of the middle of the screen, from 0 to 255."""
    data = adb("exec-out", "screencap", binary=True)
    width, height = struct.unpack_from("<2I", data)
    pixels = len(data) - width * height * 4
    square = [
        pixels + (y * width + x) * 4
        for y in range(height // 2 - 10, height // 2 + 10)
        for x in range(width // 2 - 10, width // 2 + 10)
    ]
    # The screen of a Game Boy is green.
    return max(sum(data[pixel + color] for pixel in square) // len(square) for color in range(3))


def on_screen() -> str:
    """The app and the item that would get a button."""
    return adb("shell", "dumpsys activity activities | grep mResumedActivity; dumpsys window | grep -E 'mCurrentFocus|mInTouchMode'; true")


def press_until(pad: Pad, times: int, seconds: int, seen):
    """Presses A until it has an effect."""
    for _ in range(times):
        pad.press(pad.A)
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if seen():
                return
            time.sleep(1)
        print("pressed A:", on_screen(), flush=True)


def wait_for_screen(shade: str, seconds: int):
    def seen():
        now = brightness()
        return True if (now > 150 if shade == "light" else now < 90) else now

    wait_for(f"{shade} screen", seconds, seen)
    screenshot(f"{shade} screen")


def game_boy_game() -> bytes:
    """A game whose screen is light, and dark while A, B, Select or Start is held."""
    rom = bytearray(0x8000)
    rom[0x100:0x104] = bytes.fromhex("00 c3 50 01")  # jump to 0x150
    rom[0x134:0x139] = b"TESTE"
    rom[0x14D] = -sum(byte + 1 for byte in rom[0x134:0x14D]) & 0xFF
    program = bytes.fromhex(
        "f3 3e 91 e0 40"  # no interrupts, screen on
        "3e 10 e0 00 f0 00 f0 00"  # read those four buttons; a 0 is one held
        "e6 0f fe 0f 3e 00 28 02 3e ff"  # all the shades to white, or to black
        "e0 47 18 ea"  # show it and start over
    )
    rom[0x150 : 0x150 + len(program)] = program
    return bytes(rom)


def playstation_disc() -> bytes:
    """Not a game, but enough of a disc to be recognised as one."""
    disc = bytearray(2352 * 100)
    disc[0x9320:0x932B] = b"PLAYSTATION"
    return bytes(disc)


def put(path: str, content: bytes):
    with tempfile.NamedTemporaryFile() as file:
        file.write(content)
        file.flush()
        adb("shell", f"mkdir -p '{path.rpartition('/')[0]}'")
        adb("push", file.name, path)


def test(apk: str):
    screenshots.mkdir(parents=True, exist_ok=True)
    adb("shell", f"rm -rf {GAMES}")
    adb("install", "-r", apk)
    adb("shell", f"pm grant {PACKAGE} android.permission.READ_EXTERNAL_STORAGE")
    put(f"{GAMES}/gb/Teste.gb", game_boy_game())
    adb("shell", f"am start -n {HOME}")
    pad = Pad()
    print(adb("shell", "dumpsys input | sed -n '/^Event Hub/,/^Input Reader/p' | grep -E '^    [0-9]+: |ControllerNumber'"))

    # Nobody chose a folder or asked for a scan.
    wait_for_text("Game Boy")
    # Android gives nothing the focus on a touch screen, which the emulator has,
    # until a direction is pressed.
    pad.press(dpad=6)
    press_until(pad, 3, 10, lambda: "Teste" in texts())
    wait_for_text("Teste", 1)
    # The core is downloaded after the scan, and games wait for it.
    press_until(pad, 10, 10, lambda: "TVGameActivity" in on_screen())
    wait_for_screen("light", 60)
    pad.report(pad.A)
    wait_for_screen("dark", 10)
    pad.report(pad.NO_BUTTON)
    wait_for_screen("light", 10)

    # A game that arrives while the app is open, in a folder as on Google Drive.
    adb("shell", f"am force-stop {PACKAGE}")
    adb("shell", f"am start -n {HOME}")
    wait_for_text("Game Boy")
    name = "Um Jogo (USA) (Disc 1) (Rev 1)"
    put(f"{GAMES}/psx/{name}/{name}.bin", playstation_disc())
    put(
        f"{GAMES}/psx/{name}/{name}.cue",
        f'FILE "{name}.bin" BINARY\r\n  TRACK 01 MODE2/2352\r\n    INDEX 01 00:00:00\r\n'.encode(),
    )
    wait_for_text("PlayStation")


if __name__ == "__main__":
    adb("logcat", "-c")
    try:
        test(sys.argv[1])
    except BaseException:
        screenshot("failure")
        print("on the screen:", texts(), on_screen())
        print(adb("logcat", "-d", "-t", "200", "AndroidRuntime:E", "DEBUG:F", "libretrodroid:V", "Finsky:S", "*:E"))
        raise
    print("OK")
