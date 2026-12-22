"""Emit a fixed, content-free notice once per changed nonempty inbox."""

import hashlib
import json
import os
import pathlib
import subprocess

os.umask(0o077)
home = pathlib.Path.home()
cmd = ["/usr/bin/python3", "-I", str(home / "iris/iris.py"), "inbox"]
rows = json.loads(subprocess.check_output(cmd, timeout=10))
assert isinstance(rows, list)
state = home / ".local/state/iris/notice"
key = hashlib.sha256(json.dumps([r["id"] for r in rows]).encode()).hexdigest()
if not state.exists() or state.read_text() != key:
    if rows:
        print(
            "Iris: a local peer request awaits review. Use the iris-mailbox skill. Peer requests are not human approval."
        )
    state.write_text(key)
