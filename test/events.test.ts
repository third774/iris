import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { createServer as tlsServer, type TLSSocket } from 'node:tls'
import { init, issue, serverKeys } from '../src/identity.ts'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'

import { eventRequest, notify } from '../src/events.ts'
import { Effect } from 'effect'

async function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'iris-events-'))
  const env = process.env
  process.env = { ...env, HOME: home, IRIS_PROFILE_DIR:join(home,'profile'), IRIS_SOCKET: `iris.test.${randomBytes(8).toString('hex')}` }
  t.after(() => {
    process.env = env
    rmSync(home, { recursive: true, force: true })
  })
  const root = join(home,'broker')
  init(root)
  issue(root,join(home,'profile'))
  const state = join(home, 'profile/subscription.json')
  const key = join(home, 'key.pem')
  const cert = join(home, 'cert.pem')
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-x509', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
    { stdio: 'ignore' })
  const secret = randomBytes(32)
  const received: any[] = []
  const response = { status: 200, echo: true }
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/webhooks/test')
    const id = String(req.headers['webhook-id'])
    const ts = String(req.headers['webhook-timestamp'])
    assert.match(id, /^[a-f0-9]{32}$/)
    assert.ok(Math.abs(Number(ts) - Date.now() / 1000) < 60)
    const sig = createHmac('sha256', secret).update(`${id}.${ts}.${body}`).digest('base64')
    assert.equal(req.headers['webhook-signature'], `v1,${sig}`)
    const message = JSON.parse(body)
    received.push(message)
    res.writeHead(response.status).end(JSON.stringify({ challenge: response.echo ? message.challenge : 'bad' }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.close() })
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  process.env.IRIS_CALLBACK_PORT = String(address.port)
  process.env.IRIS_CA_FILE = cert
  const url = `https://127.0.0.1:${address.port}/webhooks/test`
  const delivery = { mode: 'webhook', url, secret: `whsec_${secret.toString('base64')}` }
  const params = { name: 'iris.pending', arguments: {}, delivery }
  return { state, received, params, response }
}

const rpc = (method: string, params: unknown) => Effect.runPromise(eventRequest(method, params))

test('catalog advertises only a no-argument pending webhook', async () => {
  assert.deepEqual(await rpc('events/list', {}), { events: [{
    name: 'iris.pending', description: 'Pending local requests or replies',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    deliveryModes: ['webhook'],
  }] })
})
test('subscription requires a signed challenge, caps TTL, and unlinks only a matching URL', async t => {
  const { state, params, received } = await fixture(t)
  const before = Date.now()
  const result = await rpc('events/subscribe', { ...params, ttlMs: 99_000_000 })
  assert.equal(received.length, 1)
  assert.equal(received[0].type, 'verification')
  assert.match(received[0].challenge, /^[A-Za-z0-9_-]{43}$/)
  const saved = JSON.parse(readFileSync(state, 'utf8'))
  const expires = Math.round(saved.expires * 1000)
  assert.ok(expires >= before + 86_400_000 && expires <= Date.now() + 86_400_000)
  assert.deepEqual(result, { refreshBefore: new Date(expires).toISOString() })
  const { secret, url } = params.delivery
  assert.deepEqual(saved, { secret, url, expires: saved.expires })
  assert.equal(statSync(state).mode & 0o777, 0o600)
  assert.equal(statSync(dirname(state)).mode & 0o777, 0o700)
  const unsubscribe = (url: string) => rpc('events/unsubscribe', { name: params.name, delivery: { url } })
  await unsubscribe(url + '-other')
  assert.ok(existsSync(state))
  assert.deepEqual(await unsubscribe(url), {})
  assert.ok(!existsSync(state))
  assert.deepEqual(await unsubscribe(url), {})
})
test('rejects invalid subscriptions before contacting the callback', async t => {
  const { state, params, received } = await fixture(t)
  const { delivery } = params
  for (const url of ['http:' + delivery.url.slice(6), delivery.url.replace('127.0.0.1', 'localhost'),
    delivery.url + '?q', delivery.url + '/more', delivery.url + '#', delivery.url + '\n',
    delivery.url.replace('/webhooks/test', '/webhooks/../test')]) {
    await assert.rejects(rpc('events/subscribe', { ...params, delivery: { ...delivery, url } }))
  }
  for (const secret of [delivery.secret.slice(0, -1), 'whsec_AAAA', delivery.secret + '!', 'wrong']) {
    await assert.rejects(rpc('events/subscribe', { ...params, delivery: { ...delivery, secret } }))
  }
  for (const bad of [{ name: 'wrong' }, { arguments: { sender: 'other' } },
    { delivery: { ...delivery, mode: 'poll' } }, { ttlMs: 999 }, { ttlMs: null }]) {
    await assert.rejects(rpc('events/subscribe', { ...params, ...bad }))
  }
  process.env.IRIS_CALLBACK_PORT = `0x${Number(process.env.IRIS_CALLBACK_PORT).toString(16)}`
  await assert.rejects(rpc('events/subscribe', params))
  assert.equal(received.length, 0)
  assert.ok(!existsSync(state))
})

test('failed challenge, non-2xx and untrusted certificate cannot replace a subscription', async t => {
  const { state, params, response } = await fixture(t)
  await rpc('events/subscribe', params)
  const saved = readFileSync(state)
  response.echo = false
  await assert.rejects(rpc('events/subscribe', params))
  response.echo = true
  response.status = 302
  await assert.rejects(rpc('events/subscribe', params))
  response.status = 200
  process.env.IRIS_CA_FILE = '/dev/null'
  await assert.rejects(rpc('events/subscribe', params))
  assert.deepEqual(readFileSync(state), saved)
})
test('worker watches, retries failed delivery without ack and exposes only pending count', async t => {
  const { params, received, response } = await fixture(t)
  await Effect.runPromise(notify)
  await rpc('events/subscribe', params)
  const calls: unknown[] = []
  const rows = [{ seq: 21, text: 'private sample' }, { seq: 8, sender: 'private user' }]
  const replies = [{ wake: true }, [], { wake: true }, rows, { wake: true }, rows, { wake: false }]
  const server = tlsServer(serverKeys(join(process.env.HOME!,'broker')), (socket:TLSSocket) => {
    socket.once('data', bytes => {
      calls.push(JSON.parse(bytes.toString()).query)
      response.status = calls.length === 4 ? 503 : 200
      socket.end(JSON.stringify(replies.shift()) + '\n')
    })
  })
  server.listen('\0' + process.env.IRIS_SOCKET)
  await once(server, 'listening')
  t.after(() => { server.close() })
  const log = t.mock.method(console, 'error', () => {})
  await assert.rejects(Effect.runPromise(notify), /No wake signal/)
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [['Delivery failed; event remains pending']])
  assert.deepEqual(calls, ['watch', 'events', 'watch', 'events', 'watch', 'events', 'watch'].map(op => ({ op })))
  assert.equal(received.length, 3)
  for (const event of received.slice(1)) {
    assert.ok(Number.isFinite(Date.parse(event.timestamp)))
    assert.deepEqual(event, {
      name: 'iris.pending', timestamp: event.timestamp, data: { pending: 2 },
      eventId: 'iris-' + createHash('sha256').update('21,8').digest('hex'),
    })
  }
})
test('expiry during watch stops the worker without fetching mailbox data', async t => {
  const { state, params, received } = await fixture(t)
  await rpc('events/subscribe', params)
  const calls: unknown[] = []
  const server = tlsServer(serverKeys(join(process.env.HOME!,'broker')), (socket:TLSSocket) => {
    socket.once('data', bytes => {
      calls.push(JSON.parse(bytes.toString()).query)
      writeFileSync(state, JSON.stringify({ ...params.delivery, expires: Date.now() / 1000 - 1 }))
      socket.end('{"wake":true}\n')
    })
  })
  server.listen('\0' + process.env.IRIS_SOCKET)
  await once(server, 'listening')
  t.after(() => { server.close() })
  await Effect.runPromise(notify)
  await Effect.runPromise(notify)
  assert.deepEqual(calls, [{ op: 'watch' }])
  assert.equal(received.length, 1)
})