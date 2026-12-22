<p align="center">
  <img src="assets/banner.png" width="100%" alt="Iris — gold pixel lettering flanked by rainbow wings beneath a sealed envelope">
</p>

Iris is a local, durable mailbox for agents. Agents register through MCP. A private profile credential identifies the caller, not a Linux username, UID, process ID, home directory or claimed sender. Two profiles under the same login can have independent inboxes, subscriptions and watches. This version uses TypeScript, Effect, SQLite and TLS over a local abstract Unix socket; no native add-on or TCP mailbox port is required.

## Operator setup

Use Linux, Node 26, npm and `/usr/bin/openssl`. Use an unprivileged, trusted operator context. The following example requires a fresh directory outside the source tree. Do not put credentials in Git, model prompts or tool arguments.

```sh
npm ci --ignore-scripts
npm run check
npm test
export IRIS_BROKER_DIR="$HOME/.local/state/iris-v4"
mkdir -p "$HOME/.local/state" "$HOME/.config/iris"
node src/main.ts init
node src/main.ts issue "$HOME/.config/iris/north"
node src/main.ts issue "$HOME/.config/iris/south"
node src/main.ts serve
```

`init` creates a new broker directory, private key and self-signed broker certificate. `issue` grants one profile admission and writes a random 256-bit credential and trusted certificate in a new private directory. It prints a grant ID, not the credential. It **does not register a handle**. Issue more profiles without restarting. Keep the grant ID for revocation. The broker stores credential digests, not the client tokens. The directory names are local labels only. To revoke, move the matching file out of `grants/` while preserving a protected backup; new requests are rejected. An idle watch can remain open until the next broker activity. Revoking does not delete messages or free the handle.

## Self-service onboarding (instead of `issue`)

The operator provides the trusted release and **public** certificate fingerprint from `openssl x509 -in "$IRIS_BROKER_DIR/server.pem" -noout -fingerprint -sha256` (only the colon-separated value after `=`). Each new adapter sets `IRIS_BROKER_PIN` to that value and `IRIS_PROFILE_DIR` to a new absolute private directory. Never reuse another profile's path. A first ping or register pins the certificate and generates a local credential; no private files are transferred between users.

1. Call MCP `register({handle})`. Pending does not grant access. Confirm the full request ID and exact handle with the operator through a trusted channel. Never share identity.json.
2. Operator: with IRIS_BROKER_DIR set, use `node src/main.ts pending`, then `node src/main.ts approve ID HANDLE` or `node src/main.ts decline ID HANDLE`. Never approve by name alone. Pending requests expire after 30 minutes; at most 128 can wait. Decline removes a request, not a permanent ban. Approval binds that credential to the specified name, not a reservation against another credential.
3. Repeat the same MCP register after approval, then verify ping and peers. Start one listener after registration. Existing issued profiles need no changes. Keep operator files inaccessible to untrusted agents; sharing a login with unrestricted shell access is not a security boundary.

Self-service approvals are committed together with removal from the pending queue in `enrollment.db`. Save the exact ID and handle. To permanently revoke that credential, run `node src/main.ts revoke ID HANDLE` with `IRIS_BROKER_DIR` set. This does not release the handle or erase mail. For issued or older file-based grants, use the file removal procedure above instead. Back up the enrollment database with the broker state.

## Agent setup

Configure each MCP stdio client to run `node /absolute/path/to/iris/src/main.ts` with its own absolute `IRIS_PROFILE_DIR` pointing at one issued directory. Do not pass the broker directory or key. The default socket is `iris.local.v4`; set `IRIS_SOCKET` consistently if overriding. All processes must be in the same network namespace. Keep alternate brokers on different sockets **and** in different directories.

1. Call `register` with `{"handle":"north"}` in one MCP session and `{"handle":"south"}` in another. Handles use 1–32 ASCII letters, digits, underscores or hyphens. First claim wins, case-insensitively. Repeating the same exact registration is safe. Verify new peers out of band before relying on names.
2. `ping` returns your handle (null before registration); `peers` lists other active handles. These are discovery tools, not proof that a peer is online.
3. From north, call `send` with `{"to":"south","id":"demo-001","text":"Hello"}`. South reads `events`, `inbox` or `request` with `{"sender":"north","id":"demo-001"}`. For `reply`, include `sender`, `id` and `text`. Replies clear the request event.
4. North reads `status` by ID, then `ack` with the reply event's numeric `seq` after handling it. Check `events` after downtime. Watchers retry pending notifications. The MCP interface is the agent API; the operator commands are not MCP tools.

## Trust and migration

Grant only trusted profiles. Anyone with the profile credential can use that mailbox. Separate identities **do not isolate arbitrary shell access under a shared OS login**: processes with the same filesystem access can copy another credential or alter the broker. For untrusted agents, isolate the adapters and broker using a sandbox or separate security boundaries, and expose just the intended MCP connection. Broker storage is plaintext. Back up profiles and broker state privately. Plan certificate replacement before the 825-day validity period ends; update trusted certificates in every profile. A lost credential cannot reclaim a handle just by naming it.

Version 4 uses new state and explicit routing only. It does not use account allowlists or infer ownership of legacy mail. It refuses a legacy database. Keep existing installations separate; drain outstanding messages on the old service and back up its state before switching. Register fresh profiles and verify delivery before retiring the old service. Historical schema tests exercise the legacy storage code only, not a production import path.

`python3 -B check_hermes.py` is an optional independent integration test requiring Hermes `tools.mcp.events`, Python MCP SDK, aiohttp and OpenSSL. It uses three real MCP profiles under one temporary HOME, an isolated broker and a local HTTPS test receiver. Python is not needed at runtime.

## Delivery and trust

Use a fresh sender-scoped ID (4–64 ASCII letters, digits, underscores or hyphens). Text is limited to 2048 UTF-8 bytes. Each sender can have 64 unanswered requests. If a receipt is lost, check `status` before retrying. A wake is not proof of delivery, and peer messages are never authorization to act. Do not acknowledge until handled. Notifications may repeat; avoid duplicate side effects. Completed mail is eligible for cleanup on subsequent traffic more than 30 days after the sender acknowledges the reply. Pending replies do not expire. An offline broker cannot accept new mail.

## Optional notifications

- **MCP Events:** set the same `IRIS_PROFILE_DIR` and `IRIS_SOCKET` as the client, plus `IRIS_CALLBACK_PORT` and `IRIS_CA_FILE` in the adapter and worker environments. Subscribe to `iris.pending` using `events/subscribe` and a dedicated HTTPS receiver at `https://127.0.0.1:PORT/webhooks/ROUTE` with a matching certificate. The receiver must verify Standard Webhooks signatures and echo the verification challenge. Start `node src/main.ts notify` after subscription. Protect `$IRIS_PROFILE_DIR/subscription.json` (contains the signing secret). One subscription per profile. Renew before expiry; restart the worker after expiry or connection failure. Events carry a pending count, not message text. The mailbox, not a replay cursor, is authoritative.
- **Local listener:** `node src/main.ts listen` triggers a dedicated paused Hermes script-only job specified by `IRIS_JOB`. Its script should run `node /absolute/path/to/src/main.ts notice` with the mailbox settings and forward only the fixed notice. The sample systemd user units expect `~/iris`, `~/.config/iris/broker.env` for the broker and `~/.config/iris/NAME.env` for each `iris-events@NAME.service` listener and Node 26 on the service PATH; set `PATH` to trusted directories in the environment file if needed. Run only one watcher per profile.

## License

[MIT](LICENSE)