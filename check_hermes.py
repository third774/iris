"""Opt-in integration test using the Hermes client and a test-only TLS receiver."""

import asyncio
import base64
import hmac
import json
import os
import pathlib
import pwd
import shutil
import secrets
import ssl
import subprocess
import tempfile
import time

from aiohttp import web
from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client
from tools.mcp.events import _new_secret, _send, _subscribe_params


NODE = shutil.which('node')
assert NODE, 'Install Node 26 first'


def seed(root, env, multi):
    (root / '.local/state').mkdir(parents=True, mode=0o700)
    subprocess.run([NODE, 'scripts/seed-test.ts', str(root)], env=env, check=True)


async def check(root, multi):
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
    owner = pwd.getpwuid(os.getuid()).pw_name
    env = dict(
        HOME=str(root),
        PYTHONDONTWRITEBYTECODE="1",
        IRIS_SOCKET="iris.test." + secrets.token_hex(8),
        IRIS_OWNER=owner,
        IRIS_CALLBACK_PORT=str(port),
        IRIS_CA_FILE=cert,
    )
    peers = [p.pw_name for p in pwd.getpwall() if p.pw_uid != os.getuid() and 0 < p.pw_uid < 1000 and p.pw_name in ('daemon','nobody','bin','sys')]
    assert len(peers) >= 2, 'Need two distinct system accounts for isolated test'
    if multi:
        env['IRIS_USERS'] = ','.join([owner,*peers[:2]])
    else:
        env["IRIS_PEER"] = peers[0]
    seed(root, env, multi)
    broker = subprocess.Popen([NODE, "src/main.ts", "serve"], env=env)
    worker = None
    try:
        # Allow the broker to bind before the first client request.
        for _ in range(100):
            if broker.poll() is not None:
                raise RuntimeError('Broker stopped')
            try:
                _, writer = await asyncio.open_unix_connection('\0' + env['IRIS_SOCKET'])
                writer.close()
                await writer.wait_closed()
                break
            except OSError:
                await asyncio.sleep(.05)
        else:
            raise TimeoutError('Broker not ready')
        async with (
            stdio_client(
                StdioServerParameters(
                    command=NODE, args=["src/main.ts"], env=env
                )
            ) as (r, w),
            ClientSession(r, w) as s,
        ):
            await s.initialize()

            async def call(name, **args):
                result = await s.call_tool(name, args)
                assert not result.is_error, result.content
                return json.loads(result.content[0].text)

            tools = {t.name for t in (await s.list_tools()).tools}
            assert len(tools) == 10 and {"register", "peers"} <= tools
            assert (await call("ping"))["as"] == owner
            if multi:
                assert (await call("register", handle="local"))["handle"] == "local"
                assert await call("peers") == ["first", "second"]
                sent = await call("send", id="outgoing", text="hello", to="second")
                assert sent["to"] == "second"
                missing = await s.call_tool("send", dict(id="fail", text="no target"))
                assert missing.is_error
            else:
                await call("send", id="outgoing", text="hello")
            assert (await call("status", id="outgoing"))["answer"] is None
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
            worker = subprocess.Popen([NODE, "src/main.ts", "notify"], env=env)
            await asyncio.wait_for(received.wait(), 8)
            (event,) = await call("events")
            assert event["id"] == "sample"
            request = dict(id="sample")
            if multi:
                assert event["sender"] == "first"
                request["sender"] = event["sender"]
            assert (await call("request", **request))["body"] == "private sample"
            await call("reply", text="received", **request)
            assert await call("events") == []
            assert await call("inbox") == []
            await _send(s, "events/unsubscribe", params)
            assert not (root / ".local/state/iris-mcp/subscription.json").exists()
            print(
                "PASS:",
                "multi" if multi else "legacy",
                "Hermes MCP client, 10 tools, TLS challenge, signed offline event, reply, unsubscribe",
            )
    finally:
        for p in (worker, broker):
            if p:
                p.terminate()
                p.wait(timeout=5)
        await runner.cleanup()


if __name__ == "__main__":
    for multi in (False, True):
        with tempfile.TemporaryDirectory() as td:
            asyncio.run(check(pathlib.Path(td), multi))