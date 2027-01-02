#!/usr/bin/env python3
"""Runs the check-up of the box on a real Android, and compares it with what is there.

Usage: test_checkup.py APK

Needs an emulator that allows `adb root`. The check-up itself runs without root,
as on the box.
"""

import json
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request

PACKAGE = "io.github.marianovale.unitv"
PORT = 8787


def adb(*args: str) -> str:
    result = subprocess.run(["adb", *args], capture_output=True, timeout=120, text=True)
    if result.returncode:
        raise RuntimeError(f"adb {' '.join(args)}: {result.stderr or result.stdout}")
    return result.stdout


def retry(seconds: int, attempt):
    deadline = time.monotonic() + seconds
    while True:
        try:
            return attempt()
        except (RuntimeError, OSError, AssertionError) as error:
            if time.monotonic() > deadline:
                raise
            last = error
        print(f"  not yet: {last}", flush=True)
        time.sleep(3)


def become(user: str):
    adb("root" if user == "root" else "unroot")

    def check():
        now = adb("shell", "id -un").strip()
        assert now == user, f"the shell is still {now}"

    retry(30, check)
    # The app talks to the box's own network adb. An emulator only has it on the
    # computer's side.
    adb("reverse", "tcp:5555", "tcp:5555")


def checkup(token: str) -> dict:
    adb("forward", f"tcp:{PORT}", f"tcp:{PORT}")
    request = urllib.request.Request(f"http://127.0.0.1:{PORT}/api/checkup", headers={"x-token": token})
    started = time.monotonic()
    try:
        with urllib.request.urlopen(request, timeout=120) as answer:
            report = json.load(answer)
    except urllib.error.HTTPError as error:
        raise RuntimeError(f"{error}: {error.read().decode()}") from None
    print(f"  the check-up took {time.monotonic() - started:.1f} s", flush=True)
    return report


def titles(report: dict, level: str) -> list[str]:
    return [finding["title"] for finding in report["findings"] if finding["level"] == level]


def main():
    adb("install", "-r", sys.argv[1])
    adb("shell", f"am start -W -n {PACKAGE}/.box.MainActivity")
    become("root")
    prefs = retry(30, lambda: adb("shell", f"cat /data/data/{PACKAGE}/shared_prefs/remote.xml"))
    token = re.search(r'name="token">(\w+)<', prefs)[1]
    become("shell")

    print("what the commands print here", flush=True)
    for command in [
        "ps -A -o PID,UID,NAME | head -5",
        "dumpsys -t 60 meminfo -c | grep -E '^(proc|ram)' | head -5",
        "dumpsys netstats --uid | grep -A3 'uid=[0-9]' | head -8",
        "cat /proc/net/tcp /proc/net/tcp6 | head -8",
        "ls -d /data/google/daemon /data/system/Corejava /system/xbin/wd /system/xbin/su 2>&1",
    ]:
        print(f"$ {command}\n{adb('shell', f'{command}; true')}", flush=True)

    print("a clean system", flush=True)
    # Something to count: the shell fetches a page.
    adb("shell", "(printf 'GET / HTTP/1.0\\r\\nHost: example.com\\r\\n\\r\\n'; sleep 3) | nc example.com 80 >/dev/null; true")
    report = retry(90, lambda: checkup(token))
    print(report["text"], flush=True)
    assert "Nenhum sinal dos vírus conhecidos" in titles(report, "ok"), report["findings"]
    assert not [title for title in titles(report, "unknown") if title.startswith("Não consegui")], report["findings"]
    # The emulator obeys any computer, which the box must not do.
    assert "Depuração ADB sem autorização" in titles(report, "bad"), report["findings"]
    owners = {owner["name"]: owner for owner in report["owners"]}
    assert owners["Controle UniTV"]["memory"] > 5_000_000, owners
    assert owners["Sistema do box"]["memory"] > 30_000_000, owners
    assert owners["Acesso por ADB"]["received"] > 300, owners
    assert owners["Acesso por ADB"]["sent"] > 40, owners
    total = int(re.search(r"MemTotal:\s+(\d+)", adb("shell", "cat /proc/meminfo"))[1]) * 1024
    assert report["memory"]["total"] == total
    assert 0 < report["storage"]["free"] < report["storage"]["total"]
    listed = set(re.findall(r"^\d+ \| ([\w.]+) \| (?:sim|não)", report["text"], re.M))
    installed = set(re.findall(r"^package:(.+)$", adb("shell", "pm list packages"), re.M))
    assert listed == installed, listed ^ installed

    print("a system with a file of Vo1d", flush=True)
    become("root")
    adb("shell", "mkdir -p /data/google && touch /data/google/daemon && chmod 755 /data/google")
    become("shell")
    report = retry(90, lambda: checkup(token))
    print(json.dumps(report["findings"], ensure_ascii=False, indent=1), flush=True)
    # A box may not let the shell look there, which the check-up must say.
    assert "Nenhum sinal dos vírus conhecidos" not in titles(report, "ok") or "Arquivos que o box não deixa ver" in titles(report, "unknown")
    print("OK")


try:
    main()
except BaseException:
    print(subprocess.run(["adb", "logcat", "-d", "-t", "100", "UnitvRemote:V", "AndroidRuntime:E", "*:S"], capture_output=True, text=True).stdout)
    raise
