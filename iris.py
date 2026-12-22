"""Iris v2. Two-account mailbox only. Never run received text as code."""

import argparse
import json
import os
import pathlib
import pwd
import re
import select
import socket
import sqlite3
import struct
import sys
import time

ADDR = "\0" + os.environ.get("IRIS_SOCKET", "iris.local.v2")
USERS = (os.environ.get("IRIS_OWNER", "iris-a"), os.environ.get("IRIS_PEER", "iris-b"))
if not all(USERS) or USERS[0] == USERS[1]:
    raise ValueError("two distinct Iris accounts required")


def identity(s):
    uid = struct.unpack("3i", s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[
        1
    ]
    return pwd.getpwuid(uid).pw_name


def read(s):
    line = s.makefile("rb").readline(65537)
    if len(line) > 65536 or not line.endswith(b"\n"):
        raise ValueError()
    return json.loads(line)


def pack(x):
    return (json.dumps(x, ensure_ascii=False) + "\n").encode()


def init(db):
    db.execute("PRAGMA synchronous=FULL")
    with db:
        db.execute("BEGIN IMMEDIATE")
        db.execute(
            "CREATE TABLE IF NOT EXISTS mail(sender TEXT,id TEXT,created INTEGER,body TEXT,answer TEXT,PRIMARY KEY(sender,id))"
        )
        db.execute(
            "CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,recipient TEXT,kind TEXT,id TEXT,due INTEGER DEFAULT 0,tries INTEGER DEFAULT 0,UNIQUE(recipient,kind,id))"
        )
        db.execute(
            "CREATE TABLE IF NOT EXISTS completed(sender TEXT,id TEXT,acked INTEGER,PRIMARY KEY(sender,id))"
        )
        db.execute(
            "INSERT OR IGNORE INTO completed SELECT sender,id,? FROM mail WHERE answer IS NOT NULL AND NOT EXISTS (SELECT 1 FROM events WHERE recipient=mail.sender AND kind='reply' AND events.id=mail.id)",
            (int(time.time()),),
        )
        db.execute(
            "CREATE TRIGGER IF NOT EXISTS reply_acked AFTER DELETE ON events WHEN old.kind='reply' BEGIN INSERT OR REPLACE INTO completed VALUES(old.recipient,old.id,unixepoch()); END"
        )
        if db.execute("PRAGMA user_version").fetchone()[0] == 0:
            for src, dst in (USERS, USERS[::-1]):
                db.execute(
                    "INSERT OR IGNORE INTO events(recipient,kind,id) SELECT ?,'request',id FROM mail WHERE sender=? AND answer IS NULL",
                    (dst, src),
                )
            db.execute("PRAGMA user_version=2")


def claim(db, user, now):
    with db:
        due = db.execute(
            "SELECT MIN(due) FROM events WHERE recipient=?", (user,)
        ).fetchone()[0]
        if due is None:
            return False, None
        if due > now:
            return False, due - now
        db.execute(
            "UPDATE events SET due=?+min(3600,120*(1<<min(tries,5))),tries=tries+1 WHERE recipient=? AND due<=?",
            (now, user, now),
        )
        return True, None


def handle(db, user, q):
    if user not in USERS:
        raise PermissionError()
    dest = USERS[1 - USERS.index(user)]
    op = q["op"]
    key = q.get("id", "")
    text = q.get("text", "")
    if op == "ping":
        return {"as": user, "peer": dest}
    if op == "events":
        return [
            dict(r)
            for r in db.execute(
                "SELECT seq,kind,id FROM events WHERE recipient=? ORDER BY seq LIMIT 64",
                (user,),
            )
        ]
    if op == "ack":
        n = db.execute(
            "DELETE FROM events WHERE recipient=? AND seq=?", (user, int(q["seq"]))
        ).rowcount
        return {"state": "acknowledged"} if n else {"error": "not pending"}
    if op == "inbox":
        return [
            dict(r)
            for r in db.execute(
                "SELECT id,sender,created,body FROM mail WHERE sender=? AND answer IS NULL ORDER BY created LIMIT 4",
                (dest,),
            )
        ]
    if not re.fullmatch("[a-zA-Z0-9_-]{4,64}", key):
        raise ValueError()
    if op == "request":
        row = db.execute(
            "SELECT sender,id,body FROM mail WHERE sender=? AND id=? AND answer IS NULL",
            (dest, key),
        ).fetchone()
        return dict(row) if row else {"error": "not pending"}
    if op == "status":
        row = db.execute(
            "SELECT id,answer,created FROM mail WHERE sender=? AND id=?", (user, key)
        ).fetchone()
        return dict(row) if row else {"error": "not found"}
    if (
        not isinstance(text, str)
        or not text.strip()
        or len(text.encode()) > 2048
        or any(ord(c) < 32 and c != "\n" for c in text)
    ):
        raise ValueError()
    if op == "send":
        old = db.execute(
            "SELECT body FROM mail WHERE sender=? AND id=?", (user, key)
        ).fetchone()
        if old:
            return (
                {"state": "duplicate"} if old[0] == text else {"error": "id conflict"}
            )
        if (
            db.execute(
                "SELECT count(*) FROM mail WHERE sender=? AND answer IS NULL", (user,)
            ).fetchone()[0]
            >= 64
        ):
            return {"error": "inbox full"}
        db.execute(
            "INSERT INTO mail VALUES(?,?,?,?,NULL)", (user, key, int(time.time()), text)
        )
        db.execute(
            "INSERT INTO events(recipient,kind,id) VALUES(?,'request',?)", (dest, key)
        )
        return {"state": "queued", "to": dest, "id": key}
    if op == "reply":
        n = db.execute(
            "UPDATE mail SET answer=? WHERE sender=? AND id=? AND answer IS NULL",
            (text, dest, key),
        ).rowcount
        if n:
            db.execute(
                "DELETE FROM events WHERE recipient=? AND kind='request' AND id=?",
                (user, key),
            )
            db.execute(
                "INSERT INTO events(recipient,kind,id) VALUES(?,'reply',?)", (dest, key)
            )
        return {"state": "answered"} if n else {"error": "no pending request"}
    raise ValueError()


def serve():
    os.umask(0o077)
    if os.getuid() != pwd.getpwnam(USERS[0]).pw_uid:
        raise PermissionError()
    root = pathlib.Path.home() / ".local/state/iris"
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    db = sqlite3.connect(root / "mail.db")
    db.row_factory = sqlite3.Row
    init(db)
    watchers = {}
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(ADDR)
        server.listen(12)
        while True:
            timeout = None
            for user, s in list(watchers.items()):
                ready, delay = claim(db, user, int(time.time()))
                if ready:
                    try:
                        s.sendall(pack({"wake": True}))
                    except OSError:
                        pass
                    watchers.pop(user).close()
                elif delay is not None:
                    timeout = delay if timeout is None else min(timeout, delay)
            readable, _, _ = select.select(
                [server, *watchers.values()], [], [], timeout
            )
            for user, s in list(watchers.items()):
                if s in readable:
                    watchers.pop(user).close()
            if server not in readable:
                continue
            conn, _ = server.accept()
            conn.settimeout(2)
            try:
                who = identity(conn)
                if who not in USERS:
                    continue
                q = read(conn)
                if q.get("op") == "watch":
                    if who in watchers:
                        watchers.pop(who).close()
                    watchers[who] = conn
                    conn = None
                    continue
                with db:
                    cutoff = int(time.time()) - 2592000
                    db.execute(
                        "DELETE FROM mail WHERE answer IS NOT NULL AND (sender,id) IN (SELECT sender,id FROM completed WHERE acked<?)",
                        (cutoff,),
                    )
                    db.execute("DELETE FROM completed WHERE acked<?", (cutoff,))
                    result = handle(db, who, q)
                conn.sendall(pack(result))
            except Exception:
                try:
                    conn.sendall(pack({"error": "request failed"}))
                except OSError:
                    pass
            finally:
                if conn is not None:
                    conn.close()


def client(q):
    with socket.socket(socket.AF_UNIX) as s:
        s.settimeout(None if q["op"] == "watch" else 5)
        s.connect(ADDR)
        if identity(s) != USERS[0]:
            raise PermissionError()
        s.sendall(pack(q))
        return read(s)


if __name__ == "__main__":
    p = argparse.ArgumentParser()
    p.add_argument(
        "op",
        choices=[
            "serve",
            "events",
            "ack",
            "request",
            "watch",
            "ping",
            "inbox",
            "send",
            "reply",
            "status",
        ],
    )
    p.add_argument("id", nargs="?", default="")
    a = p.parse_args()
    if a.op == "serve":
        serve()
    else:
        q = vars(a)
        if a.op == "ack":
            q["seq"] = int(a.id)
        if a.op in ("send", "reply"):
            raw = sys.stdin.buffer.read(2049)
            if len(raw) > 2048:
                p.error("message exceeds 2048 bytes")
            q["text"] = raw.decode("utf-8").strip()
        out = client(q)
        print(json.dumps(out))
        sys.exit(int("error" in out))
