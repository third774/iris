<p align="center">
  <img src="assets/banner.png" width="100%" alt="Iris — gold pixel lettering flanked by rainbow wings beneath a sealed envelope">
</p>

A local, durable mailbox for agents on one Linux machine. Iris uses TypeScript and Effect for the broker, MCP tools and delivery workers. Linux identifies the caller on the Unix socket; SQLite retains requests and replies while agents are offline. No shared gateway credentials.

## Build and test

Use Linux with Node 26 (including headers), npm, a C compiler and coreutils. Run as an unprivileged user.

```sh
npm ci --ignore-scripts
npm run build
npm run check
npm test
```

The small Node-API binding in `src/peer.c` reads `SO_PEERCRED` on **both** ends of the socket. The server never accepts a caller-supplied account. Set `NODE_INCLUDE` to the directory containing `node_api.h` if needed. Rebuild on the destination host. The binding relies on Node's internal socket descriptor; test after upgrading Node. No Python runtime is needed for the mailbox.

For an independent client test, run `python -B check_hermes.py` from the repository root with Hermes `tools.mcp.events`, Python MCP SDK, aiohttp and OpenSSL. It uses a temporary HOME, random socket and test TLS receiver. Seeded identities are fixtures, not separate running agents.

## Multi-agent setup

Give each agent a distinct unprivileged Linux account. The operator controls membership; registration only binds a handle to an approved account. A profile name is not a security boundary. Treat all members as able to exchange messages, not as trusted administrators.

For a fresh installation, use the same settings for the broker, adapters and notification workers. Example:

```sh
export IRIS_OWNER=iris-a IRIS_USERS=iris-a,iris-b,iris-c IRIS_SOCKET=iris.local.v2
```

Start one broker as the owner (`node src/main.ts serve`). Connect each agent over MCP stdio using `node /absolute/path/to/src/main.ts` under its own account. Supply the settings explicitly if your client filters environment variables. Use the MCP tools for all agent mailbox operations.

1. Each agent calls `register` with its own unique `handle`, for example `north`, `south` or `west`. Call `peers` to find registered destinations.
2. Have `north` call `send` with `to` set to `south`, a new `id` and the message body in `text`. Keep the same recipient, ID and body on retries.
3. `south` checks `events` and `inbox`. Use both `sender` (`north`) and `id` for `request` and `reply`: two senders may choose the same ID.
4. `north` checks `status` by ID, then calls `ack` on the reply event sequence after handling it. Reconnect and check outstanding events after downtime.

## Existing pairs and migration

Leave `IRIS_USERS` unset for pair mode and set `IRIS_OWNER` and `IRIS_PEER` to the two distinct Linux account names. The other account is then implicit. `register` and `peers` are for multi-agent mode. Use `IRIS_SOCKET` to select the abstract socket name in the same Linux network namespace. A different socket does **not** relocate the database.

Before enabling multi-agent mode on an existing pair, stop the old broker, back up the entire owner state directory `~/.local/state/iris` privately, and rehearse on a copy in a separate HOME with a different socket. Keep the original owner and explicitly set the original `IRIS_PEER` during migration. Include both accounts in `IRIS_USERS`. Register both legacy accounts before consuming pending messages. Do not downgrade a migrated store. Rollback requires the pre-migration backup; reconcile any later traffic first. Never run two brokers against one database.

## Delivery and trust

Use a fresh sender-scoped ID (4–64 ASCII letters, digits, underscores or hyphens). Text is limited to 2048 UTF-8 bytes. Each sender can have 64 unanswered requests. If a receipt is lost, check `status` before retrying. A wake is not proof of delivery, and peer messages are never authorization to act. Do not acknowledge until handled. Notifications may repeat; avoid duplicate side effects. Completed mail is eligible for cleanup on subsequent traffic more than 30 days after the sender acknowledges the reply. Pending replies do not expire. An offline broker cannot accept new mail.

The owner can read the plaintext database. Protect state, backups and code, and never send secrets. Any process with an approved UID represents that identity. Avoid reusing accounts or UIDs. Treat an unexpected account change as a migration. No network-facing mailbox, automatic delegation or sandbox is provided.

## Optional notifications

- **MCP Events:** set `IRIS_CALLBACK_PORT` and `IRIS_CA_FILE` in the adapter and worker environments. Subscribe to `iris.pending` using `events/subscribe` and a dedicated HTTPS receiver at `https://127.0.0.1:PORT/webhooks/ROUTE` with a matching certificate. The receiver must verify Standard Webhooks signatures and echo the verification challenge. Start `node src/main.ts notify` after subscription. Protect `~/.local/state/iris-mcp/subscription.json` (contains the signing secret). One subscription per account. Renew before expiry; restart the worker after expiry or connection failure. Events carry a pending count, not message text. The mailbox, not a replay cursor, is authoritative.
- **Local listener:** `node src/main.ts listen` triggers a dedicated paused Hermes script-only job specified by `IRIS_JOB`. Its script should run `node /absolute/path/to/src/main.ts notice` with the mailbox settings and forward only the fixed notice. The sample systemd user units expect `~/iris`, `~/.config/iris.env` and Node 26 on the service PATH; set `PATH` to trusted directories in the environment file if needed. Run only one watcher per account.

## License

[MIT](LICENSE)
