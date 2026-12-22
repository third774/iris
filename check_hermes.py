"""Opt-in integration test using the Hermes client and a test-only TLS receiver."""

import asyncio
import base64
import hmac
import json
import pathlib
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
    broker_dir = str(root / 'broker')
    env = dict(HOME=str(root), IRIS_SOCKET='iris.test.'+secrets.token_hex(8),
               IRIS_CALLBACK_PORT=str(port), IRIS_CA_FILE=cert)
    admin = {**env, 'IRIS_BROKER_DIR': broker_dir}
    for args in [['init'], *[['issue',str(root / p)] for p in ['local','first']]]:
        subprocess.run([NODE,'src/main.ts',*args],env=admin,check=True,stdout=subprocess.DEVNULL)
    env['IRIS_BROKER_PIN'] = subprocess.check_output(['openssl','x509','-in',broker_dir+'/server.pem','-noout','-fingerprint','-sha256'],text=True).strip().split('=')[1]
    env['IRIS_PROFILE_DIR'] = str(root / 'local')
    broker = subprocess.Popen([NODE, 'src/main.ts','serve'],env=admin)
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
        # All sessions deliberately run as the same OS account and share HOME.
        async def enrolled(label, send=False, verify_reply=False):
            cfg = StdioServerParameters(command=NODE, args=['src/main.ts'],
                env={**env,'IRIS_PROFILE_DIR':str(root / label)})
            async with stdio_client(cfg) as pipes, ClientSession(*pipes) as agent:
                await agent.initialize()
                reg = await agent.call_tool('register',{'handle':label})
                assert not reg.is_error, reg.content
                if label == 'second':
                    pending = json.loads(reg.content[0].text)
                    assert pending['state'] == 'pending'
                    assert (await agent.call_tool('peers',{})).is_error
                    subprocess.run([NODE,'src/main.ts','approve',pending['id'],label],env=admin,check=True)
                    reg = await agent.call_tool('register',{'handle':label})
                    assert json.loads(reg.content[0].text) == {'handle': label}
                if verify_reply:
                    status = await agent.call_tool('status',dict(id='sample'))
                    assert json.loads(status.content[0].text)['answer'] == 'received'
                    reply, = json.loads((await agent.call_tool('events',{})).content[0].text)
                    assert reply['kind'] == 'reply' and reply['sender'] == 'local'
                    ack = await agent.call_tool('ack',dict(seq=reply['seq']))
                    assert not ack.is_error
                    assert json.loads((await agent.call_tool('events',{})).content[0].text) == []
                elif send:
                    sent = await agent.call_tool('send',dict(to='local',id='sample',text='private sample'))
                    assert not sent.is_error, sent.content
                else:
                    assert json.loads((await agent.call_tool('inbox',{})).content[0].text) == []
        await enrolled('local')
        await enrolled('first',True)
        await enrolled('second')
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
            conflict = await s.call_tool('register',dict(handle='first'))
            assert conflict.is_error
            assert (await call('ping'))['as'] == 'local'
            assert (await call('register', handle='local'))['handle'] == 'local'
            assert await call('peers') == ['first', 'second']
            sent = await call('send', id='outgoing', text='hello', to='second')
            assert sent['to'] == 'second'
            missing = await s.call_tool('send', dict(id='fail', text='no target'))
            assert missing.is_error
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
            assert event["sender"] == "first"
            request["sender"] = event["sender"]
            assert (await call("request", **request))["body"] == "private sample"
            await call("reply", text="received", **request)
            assert await call("events") == []
            assert await call("inbox") == []
            await enrolled('first',verify_reply=True)
            await _send(s, "events/unsubscribe", params)
            assert not (root / "local/subscription.json").exists()
            print(
                "PASS:",
                "three profiles, same OS account,",
                "Hermes MCP client, 10 tools, TLS challenge, signed offline event, reply retrieval, ack, unsubscribe",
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