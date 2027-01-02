#!/usr/bin/env python3
"""Turns an Android off and on, and checks that the app comes back by itself.

Usage: test_start.py APK

Needs an emulator that allows `adb root`, which the Android TV ones do not. Turning a receiver of the
app off stands for a box whose firmware keeps those broadcasts from apps.
"""

import re
import subprocess
import sys
import time

PACKAGE = "io.github.marianovale.unitv"
RECEIVERS = ["BootReceiver", "StartupReceiver"]
JOB = "1"


def adb(*args: str, seconds: int = 120) -> str:
    result = subprocess.run(["adb", *args], capture_output=True, timeout=seconds, text=True)
    if result.returncode:
        raise RuntimeError(f"adb {' '.join(args)}: {result.stderr or result.stdout}")
    return result.stdout


def report() -> str:
    """What the running service says of itself, or nothing."""
    lines = adb("shell", f"dumpsys activity service {PACKAGE}/.box.RemoteService").splitlines()
    return " | ".join(line.strip() for line in lines if re.match(r"\s*(Início|Áudio óptico):", line))


def wait_for(what: str, seconds: int, seen) -> str:
    deadline = time.monotonic() + seconds
    while True:
        try:
            last = seen()
        except (RuntimeError, subprocess.TimeoutExpired) as error:
            last = f"({error})"
        if re.search(what, last):
            print(f"  {last}", flush=True)
            return last
        if time.monotonic() > deadline:
            raise AssertionError(f"no “{what}” in {seconds} s; the last was “{last}”")
        time.sleep(2)


def as_root():
    print(" ", adb("root").strip(), flush=True)
    wait_for("^0$", 30, lambda: adb("shell", "id -u").strip())


def turn_off_and_on(without: list[str]):
    as_root()
    for name in RECEIVERS:
        adb("shell", f"pm {'disable' if name in without else 'enable'} {PACKAGE}/.box.{name}")
    # Android saves what `pm` changed a few seconds later.
    time.sleep(12)
    boot = adb("shell", "cat /proc/sys/kernel/random/boot_id")
    adb("reboot")
    wait_for("^1$", 300, lambda: "" if adb("shell", "cat /proc/sys/kernel/random/boot_id") == boot else adb("shell", "getprop sys.boot_completed").strip())


def sound() -> str:
    """The app's sounds that Android is playing now."""
    pid = adb("shell", f"pidof {PACKAGE}").strip()
    tracks = adb("shell", "dumpsys media.audio_flinger").splitlines()
    return " | ".join(track.strip() for track in tracks if re.search(rf"\byes\s+{pid}\b", track)) or "silence"


def main():
    adb("install", "-r", sys.argv[1])
    print("opened by a person", flush=True)
    adb("shell", f"am start -W -n {PACKAGE}/.box.MainActivity")
    wait_for("Início: quando você abriu o app.*tocando", 60, report)
    wait_for("yes", 30, sound)

    print("the sound goes on without starting again", flush=True)
    time.sleep(20)
    wait_for("tocando há [23]. s; [^;]* tocou$", 10, report)

    print("the box sleeps", flush=True)
    adb("shell", "input keyevent KEYCODE_SLEEP")
    wait_for("silence", 10, sound)
    time.sleep(12)
    wait_for("silence", 1, sound)
    wait_for("parado, box em repouso; [^;]* tocou; [^;]* repouso$", 1, report)

    print("the box wakes up", flush=True)
    adb("shell", "input keyevent KEYCODE_WAKEUP")
    wait_for("yes", 10, sound)
    wait_for("tocando", 1, report)

    print("the sound system crashes", flush=True)
    as_root()
    adb("shell", "pkill -9 audioserver")
    time.sleep(3)
    wait_for("yes", 60, sound)
    wait_for("tocando", 10, report)

    print("a box that gives apps every broadcast", flush=True)
    turn_off_and_on(without=[])
    wait_for("Início: sozinho.*tocando", 120, report)
    wait_for("yes", 30, sound)

    print("a box that keeps the boot broadcast from apps", flush=True)
    turn_off_and_on(without=["BootReceiver"])
    wait_for("Início: sozinho, quando o (armazenamento|relógio).*tocando", 120, report)

    print("a box that keeps all of them from apps", flush=True)
    turn_off_and_on(without=RECEIVERS)
    time.sleep(10)
    # Android runs the job within 15 minutes; this does not wait for that.
    print(adb("shell", f"cmd jobscheduler run -f {PACKAGE} {JOB}").strip())
    wait_for("Início: sozinho, na verificação.*tocando", 60, report)
    print("OK")


try:
    main()
except BaseException:
    print(subprocess.run(["adb", "logcat", "-d", "-t", "150", "UnitvRemote:V", "AndroidRuntime:E", "BroadcastQueue:W", "ActivityManager:W", "*:S"], capture_output=True, text=True).stdout)
    raise
