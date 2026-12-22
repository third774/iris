"""Local MCP stdio and experimental Hermes events adapter. One recipient per UID."""

import base64
import datetime
import hashlib
import hmac
import http.client
import json
import os
import pathlib
import re
import secrets
import ssl
import sys
import tempfile
import time

import iris

NAME = "iris.pending"
STATE = pathlib.Path.home() / ".local/state/iris-mcp/subscription.json"
FIELDS = {
    "ping": (),
    "events": (),
    "inbox": (),
    "request": ("id",),
    "status": ("id",),
    "reply": ("id", "text"),
    "send": ("id", "text"),
    "ack": ("seq",),
}


def schema(fields):
    return dict(
        type="object",
        properties={k: {"type": "integer" if k == "seq" else "string"} for k in fields},
        required=list(fields),
        additionalProperties=False,
    )


def iso(t):
    return datetime.datetime.fromtimestamp(t, datetime.timezone.utc).isoformat()


def endpoint(url):
    port = int(os.environ["IRIS_CALLBACK_PORT"])
    if not 1024 <= port <= 65535 or not re.fullmatch(
        f"https://127[.]0[.]0[.]1:{port}/webhooks/[A-Za-z0-9_-]+", url
    ):
        raise ValueError()
    return port, url.split("/", 3)[3]


def post(d, obj):
    port, path = endpoint(d["url"])
    secret = d["secret"]
    if not secret.startswith("whsec_"):
        raise ValueError()
    key = base64.b64decode(secret[6:], validate=True)
    if len(key) != 32:
        raise ValueError()
    body = json.dumps(obj, separators=(",", ":")).encode()
    mid = secrets.token_hex(16)
    ts = str(int(time.time()))
    sig = base64.b64encode(
        hmac.digest(key, f"{mid}.{ts}.".encode() + body, "sha256")
    ).decode()
    ctx = ssl.create_default_context(cafile=os.environ["IRIS_CA_FILE"])
    c = http.client.HTTPSConnection("127.0.0.1", port, context=ctx, timeout=5)
    try:
        c.request(
            "POST",
            "/" + path,
            body,
            {
                "Content-Type": "application/json",
                "webhook-id": mid,
                "webhook-timestamp": ts,
                "webhook-signature": "v1," + sig,
            },
        )
        r = c.getresponse()
        data = r.read(8192)
        if not 200 <= r.status < 300:
            raise ValueError()
        return data
    finally:
        c.close()


def subscription(method, p):
    if p["name"] != NAME or p.get("arguments"):
        raise ValueError()
    d = p["delivery"]
    endpoint(d["url"])
    if method == "events/unsubscribe":
        if STATE.exists() and json.loads(STATE.read_text())["url"] == d["url"]:
            STATE.unlink(missing_ok=True)
        return {}
    ttl = min(int(p.get("ttlMs", 86400000)), 86400000)
    if d["mode"] != "webhook" or ttl < 1000:
        raise ValueError()
    token = secrets.token_urlsafe(32)
    if (
        json.loads(post(d, {"type": "verification", "challenge": token}))["challenge"]
        != token
    ):
        raise ValueError()
    expires = time.time() + ttl / 1000
    STATE.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.NamedTemporaryFile("w", dir=STATE.parent, delete=False) as f:
        json.dump(dict(url=d["url"], secret=d["secret"], expires=expires), f)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, STATE)
    return {"refreshBefore": iso(expires)}


def notify():
    d = json.loads(STATE.read_text())
    if d["expires"] <= time.time():
        raise ValueError()
    rows = iris.client({"op": "events"})
    if not isinstance(rows, list):
        raise ValueError()
    if rows:
        batch = ",".join(str(row["seq"]) for row in rows)
        post(
            d,
            dict(
                name=NAME,
                eventId="iris-" + hashlib.sha256(batch.encode()).hexdigest(),
                timestamp=iso(time.time()),
                data={"pending": len(rows)},
            ),
        )


def dispatch(method, p):
    if method == "initialize":
        return dict(
            protocolVersion=p["protocolVersion"]
            if p["protocolVersion"] in ("2025-11-25", "2025-06-18", "2025-03-26")
            else "2025-11-25",
            serverInfo=dict(name="iris", version="0.1.0"),
            capabilities={"tools": {}, "experimental": {"events": {}}},
        )
    if method == "ping":
        return {}
    if method == "tools/list":
        return {
            "tools": [
                dict(name=k, description="Iris mailbox: " + k, inputSchema=schema(v))
                for k, v in FIELDS.items()
            ]
        }
    if method == "tools/call":
        name = p["name"]
        args = p.get("arguments", {})
        fields = FIELDS[name]
        if set(args) != set(fields) or any(
            type(args[k]) is not (int if k == "seq" else str) for k in fields
        ):
            raise ValueError()
        data = iris.client(dict(op=name, **args))
        return dict(
            content=[dict(type="text", text=json.dumps(data))],
            isError=isinstance(data, dict) and "error" in data,
        )
    if method == "events/list":
        return {
            "events": [
                dict(
                    name=NAME,
                    description="Pending local requests or replies",
                    inputSchema=schema(()),
                    deliveryModes=["webhook"],
                )
            ]
        }
    if method in ("events/subscribe", "events/unsubscribe"):
        return subscription(method, p)
    raise NotImplementedError()


def main():
    for line in sys.stdin:
        out = {"jsonrpc": "2.0", "id": None}
        try:
            req = json.loads(line)
            if "id" not in req:
                continue
            out["id"] = req["id"]
            out["result"] = dispatch(req["method"], req.get("params", {}))
        except NotImplementedError:
            out["error"] = dict(code=-32601, message="Method not found")
        except Exception:
            out["error"] = dict(
                code=-32602, message="Invalid request or unavailable local endpoint"
            )
        print(json.dumps(out), flush=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["notify"]:
        while True:
            if (
                not STATE.exists()
                or json.loads(STATE.read_text())["expires"] <= time.time()
            ):
                break
            if iris.client({"op": "watch"}) != {"wake": True}:
                raise RuntimeError("No wake signal")
            try:
                notify()
            except Exception:
                print("Delivery failed; event remains pending", file=sys.stderr)
    else:
        main()
