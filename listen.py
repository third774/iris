import json
import pathlib
import subprocess
import sys

home = pathlib.Path.home()
while True:
    notice = json.loads(
        subprocess.check_output(
            ["/usr/bin/python3", "-I", str(home / "iris/iris.py"), "watch"]
        )
    )
    if notice != {"wake": True}:
        raise RuntimeError("unexpected Iris signal")

    def cron(op):
        return subprocess.check_output(
            [str(home / ".local/bin/hermes"), "cron", op, sys.argv[1]],
            timeout=90,
            stdin=subprocess.DEVNULL,
            text=True,
        )

    try:
        cron("resume")
        if "paused/disabled" in cron("run"):
            raise RuntimeError("event job disabled")
    finally:
        cron("pause")
