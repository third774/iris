import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Effect } from 'effect'
import { connect, createServer, type Socket } from 'node:net'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../src/store.ts'
import { client, serve } from '../src/transport.ts'

const { username: owner, uid } = userInfo()
const peer = uid === 0 ? 'nobody' : 'root'

function isolate(t: TestContext) {
  const saved = process.env
  const home = mkdtempSync(join(tmpdir(), 'iris-test-'))
  process.env = { ...saved, HOME: home, IRIS_OWNER: owner, IRIS_PEER: peer, IRIS_SOCKET: `iris.test.${randomUUID()}` }
  delete process.env.IRIS_USERS
  t.after(() => {
    process.env = saved
    rmSync(home, { recursive: true, force: true })
  })
  return join(home, '.local/state/iris')
}

function rpc(q: Record<string, unknown>) {
  return Effect.runPromise(client(q), { signal: AbortSignal.timeout(4000) })
}

async function listen(t: TestContext, accept: (socket: Socket) => void) {
  const server = createServer(accept)
  server.listen('\0' + process.env.IRIS_SOCKET)
  t.after(() => { server.close() })
  await once(server, 'listening')
}

async function start(t: TestContext) {
  const controller = new AbortController()
  const done = Effect.runPromiseExit(serve, { signal: controller.signal })
  t.after(async () => {
    controller.abort()
    await done
  })
  return await Promise.race([
    done.then(exit => { throw new Error(`broker stopped: ${exit}`) }),
    rpc({ op: 'ping', account: peer }),
  ])
}

test('rejects UID aliases and non-owner startup before opening state', async t => {
  const state = isolate(t)
  process.env.IRIS_USERS = `${peer},${owner},${uid}`
  await assert.rejects(Effect.runPromise(serve, { signal: AbortSignal.timeout(2000) }), /distinct/)
  process.env.IRIS_OWNER = peer
  process.env.IRIS_USERS = `${peer},${owner}`
  await assert.rejects(Effect.runPromise(serve, { signal: AbortSignal.timeout(2000) }), /owner/)
  assert.equal(existsSync(state), false)
})
test('client checks server UID before sending and ignores peer configuration', async t => {
  isolate(t)
  const requests: string[] = []
  await listen(t, socket => {
    socket.on('data', data => {
      requests.push(data.toString())
      socket.end('{"ok":true}\nignored')
    })
  })
  process.env.IRIS_OWNER = peer
  await assert.rejects(rpc({ op: 'ping' }), /owner/)
  process.env.IRIS_OWNER = owner
  process.env.IRIS_USERS = 'invalid'
  assert.deepEqual(await rpc({ op: 'ping' }), { ok: true })
  assert.deepEqual(requests, ['{"op":"ping"}\n'])
})

test('pair mode wakes immediately for mail persisted before startup', async t => {
  const root = isolate(t)
  mkdirSync(root, { recursive: true })
  const store = new Store(join(root, 'mail.db'), [owner, peer], false)
  try {
    store.handle(peer, { op: 'send', id: 'offline', text: 'hello' })
  } finally { store.close() }
  assert.deepEqual(await start(t), { as: owner, peer })
  assert.deepEqual(await rpc({ op: 'watch' }), { wake: true })
  assert.equal((await rpc({ op: 'events' }))[0].id, 'offline')
})

test('broker authenticates caller and requires registration for watch', async t => {
  isolate(t)
  process.env.IRIS_USERS = `${peer}, ${owner}`
  assert.deepEqual(await start(t), { as: owner, multi: true, handle: null })
  assert.deepEqual(await rpc({ op: 'watch', account: peer }), { error: 'registration required' })
  assert.deepEqual(await rpc({ op: 'register', handle: 'first' }), { handle: 'first' })
  assert.deepEqual(await rpc({ op: 'ping', account: peer }), { as: owner, multi: true, handle: 'first' })
})

test('watch replaces old connections and retries persisted events on a timer', async t => {
  const path = join(isolate(t), 'mail.db')
  process.env.IRIS_USERS = `${owner},${peer}`
  await start(t)
  await rpc({ op: 'register', handle: 'first' })
  const replaced = assert.rejects(rpc({ op: 'watch' }), /incomplete/)
  await rpc({ op: 'ping' })
  const wake = rpc({ op: 'watch' })
  await replaced
  const other = new Store(path, [owner, peer], true)
  try {
    other.handle(peer, { op: 'register', handle: 'second' })
    other.handle(peer, { op: 'send', to: 'first', id: 'offline', text: 'hello' })
  } finally { other.close() }
  await rpc({ op: 'ping' })
  assert.deepEqual(await wake, { wake: true })
  const db = new DatabaseSync(path)
  try {
    assert.equal(db.prepare('SELECT tries FROM events').get()?.tries, 1)
    db.exec('UPDATE events SET due=unixepoch()+1')
    assert.deepEqual(await rpc({ op: 'watch' }), { wake: true })
    assert.equal(db.prepare('SELECT tries FROM events').get()?.tries, 2)
  } finally { db.close() }
})

test('broker limits request bytes including LF and returns a generic error on idle timeout', async t => {
  isolate(t)
  process.env.IRIS_USERS = `${owner},${peer}`
  await start(t)
  const base = { op: 'ping', pad: 'é' }
  const pad = ' '.repeat(65535 - Buffer.byteLength(JSON.stringify(base)))
  assert.equal((await rpc({ ...base, pad: base.pad + pad })).as, owner)
  assert.deepEqual(await rpc({ ...base, pad: base.pad + pad + ' ' }), { error: 'request failed' })
  const socket = connect('\0' + process.env.IRIS_SOCKET)
  t.after(() => { socket.destroy() })
  socket.write('{')
  let response = ''
  socket.on('data', data => { response += data })
  await once(socket, 'end', { signal: AbortSignal.timeout(4000) })
  assert.deepEqual(JSON.parse(response), { error: 'request failed' })
})
