"""Opt-in integration test using the Hermes client and a test-only TLS receiver."""

import asyncio
import base64
import hmac
import json
import os
import pathlib
import pwd
import secrets
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import time

from aiohttp import web
from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client
from tools.mcp.events import _new_secret, _send, _subscribe_params

import iris


async def check(root):
    cert = str(root / "cert.pem")
    key = str(root / "key.pem")
    secret = _new_secret()
    received = asyncio.Event()
    subprocess.run(
        [
            "openssl",
            "req",
            "-newkey",
            "rsa:2048",
            "-x509",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=localhost",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
            "-keyout",
            key,
            "-out",
            cert,
        ],
        stderr=subprocess.DEVNULL,
        check=True,
    )
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)

    async def handle(r):
        body = await r.read()
        ts = r.headers["webhook-timestamp"]
        msg = (r.headers["webhook-id"] + "." + ts + ".").encode() + body
        expected = (
            "v1,"
            + base64.b64encode(
                hmac.digest(base64.b64decode(secret[6:]), msg, "sha256")
            ).decode()
        )
        assert abs(int(ts) - time.time()) < 60 and hmac.compare_digest(
            r.headers["webhook-signature"], expected
        )
        data = json.loads(body)
        if data.get("type") == "verification":
            return web.json_response({"challenge": data["challenge"]})
        assert data["data"] == {"pending": 1} and b"private sample" not in body
        received.set()
        return web.json_response({"ok": True})

    app = web.Application()
    app.router.add_post("/webhooks/test", handle)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0, ssl_context=tls)
    await site.start()
    port = runner.addresses[0][1]
    env = dict(
        HOME=str(root),
        IRIS_SOCKET="iris.test." + secrets.token_hex(8),
        IRIS_OWNER=pwd.getpwuid(os.getuid()).pw_name,
        IRIS_PEER="sample-peer",
        IRIS_CALLBACK_PORT=str(port),
        IRIS_CA_FILE=cert,
    )
    folder = root / ".local/state/iris"
    folder.mkdir(parents=True, mode=0o700)
    db = sqlite3.connect(folder / "mail.db")
    iris.init(db)
    iris.USERS = (env["IRIS_OWNER"], env["IRIS_PEER"])
    with db:
        iris.handle(
            db, iris.USERS[1], dict(op="send", id="sample", text="private sample")
        )
    db.close()
    broker = subprocess.Popen([sys.executable, "iris.py", "serve"], env=env)
    worker = None
    try:
        async with (
            stdio_client(
                StdioServerParameters(
                    command=sys.executable, args=["adapter.py"], env=env
                )
            ) as (r, w),
            ClientSession(r, w) as s,
        ):
            await s.initialize()
            assert len((await s.list_tools()).tools) == 8
            assert not (await s.call_tool("ping", {})).is_error
            assert (await _send(s, "events/list", {}))["events"][0][
                "name"
            ] == "iris.pending"
            params = _subscribe_params(
                "test",
                {
                    "mcp_event": dict(name="iris.pending", arguments={}),
                    "secret": secret,
                },
                f"https://127.0.0.1:{port}",
                {},
            )
            assert "refreshBefore" in await _send(s, "events/subscribe", params)
            worker = subprocess.Popen([sys.executable, "adapter.py", "notify"], env=env)
            await asyncio.wait_for(received.wait(), 8)
            assert (
                json.loads((await s.call_tool("events", {})).content[0].text)[0]["id"]
                == "sample"
            )
            assert not (
                await s.call_tool("reply", dict(id="sample", text="received"))
            ).is_error
            assert json.loads((await s.call_tool("events", {})).content[0].text) == []
            await _send(s, "events/unsubscribe", params)
            assert not (root / ".local/state/iris-mcp/subscription.json").exists()
            print(
                "PASS: Hermes MCP client, 8 tools, verified TLS challenge, signed offline event, reply, unsubscribe"
            )
    finally:
        for p in (worker, broker):
            if p:
                p.terminate()
                p.wait(timeout=5)
        await runner.cleanup()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as td:
        asyncio.run(check(pathlib.Path(td)))
