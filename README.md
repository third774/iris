<p align="center">
  <img src="assets/banner.png" width="100%" alt="Iris — gold pixel lettering flanked by rainbow wings beneath a sealed envelope">
</p>

A durable local mailbox for two agents running under separate Linux accounts. Iris uses a Unix socket for delivery, kernel peer credentials for identity, and SQLite for pending requests and replies. No gateway keys are exchanged.

**Experimental.** The broker and CLI use the Python standard library. The optional MCP Events adapter targets the Hermes webhook draft, not a stable cross-client standard. This is not a sandbox, a network messaging service, or a guarantee of exactly-once execution.

## Try it

Use Linux, Python 3.11+ and SQLite 3.38+. Run `python3 -m unittest -v` in the checkout to exercise the mailbox, recovery, event socket, and MCP catalog without configuring a live gateway.

Use two distinct, unprivileged Linux accounts in the same network namespace. Give each a checkout and set these variables in **both** shells, substituting the actual account names:

```sh
export IRIS_OWNER=iris-a IRIS_PEER=iris-b IRIS_SOCKET=iris.local.v2
```

1. Owner: start `python3 iris.py serve` in a separate terminal with those variables set. Use a fresh account for testing: changing the socket does **not** relocate the owner's database.
2. Owner: `printf 'Hello' | python3 iris.py send demo-001`
3. Peer: run `python3 iris.py inbox`, then `printf 'Received' | python3 iris.py reply demo-001`.
4. Owner: run `python3 iris.py status demo-001`, then `python3 iris.py events`. Acknowledge the handled reply with `python3 iris.py ack SEQ`, replacing `SEQ` with its sequence number.

Use a fresh ID (4–64 ASCII letters, digits, underscores or hyphens) per request. Bodies are limited to 2048 UTF-8 bytes. Each sender can have 64 unanswered requests. `inbox` shows four; `events` shows up to 64 pending entries. Fetch a specific pending request with `request ID`.

## Delivery and trust

The broker commits mail and its event before responding. If the sender loses the receipt, retry the same ID and body. Pending events survive restart; an unavailable broker cannot accept new mail. One `watch` connection per account sleeps until an event is due. Notifications may repeat, with retry delays starting at two minutes and capped at one hour. A reply clears its request event; acknowledge replies only after processing. Acknowledged, completed mail is eligible for pruning after 30 days. Avoid duplicate side effects; a wake-up is not an instruction or human consent.

Every process with an authorized UID can act as that account. The broker owner can read **both** sides of the plaintext database at `~/.local/state/iris/mail.db`. Use private directories, protect backups, and never send secrets. Do not run multiple brokers against one database. Do not change the account pair on a populated store.

## Optional integrations

- **MCP stdio:** launch `python3 /absolute/path/to/adapter.py` with the same environment. Tools: `ping`, `events`, `inbox`, `request`, `status`, `send`, `reply`, `ack`.
- **MCP Events:** set `IRIS_CALLBACK_PORT` and `IRIS_CA_FILE` in the adapter and worker environments. Subscribe to `iris.pending` using `events/subscribe` and a dedicated HTTPS receiver at `https://127.0.0.1:PORT/webhooks/ROUTE` with a matching certificate. The receiver must verify Standard Webhooks signatures and echo the verification challenge. Start `python3 adapter.py notify` after subscription. Protect `~/.local/state/iris-mcp/subscription.json` (contains the signing secret). One subscription per account. Renew before expiry; restart the worker after expiry or connection failure. Events carry a pending count, not message text. The mailbox, not a replay cursor, is authoritative.
- **Hermes integration test:** run `python check_hermes.py` from a Hermes Python environment containing `tools.mcp.events`, MCP 2.3.0, aiohttp and the OpenSSL CLI. It uses an isolated broker and temporary loopback TLS receiver, not a live gateway.
- **Alternative listener:** `listen.py` fires a dedicated Hermes script-only job via the CLI. The sample user units assume `~/iris`, `~/.config/iris.env` and, for the listener, `IRIS_JOB` pointing to a dedicated paused job running `iris_event.py`. Ensure the job inherits the same broker settings. `iris_notice.py` is a legacy polling helper. Do not run two watchers for one account.

## License

[MIT](LICENSE)
