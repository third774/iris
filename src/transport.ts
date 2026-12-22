import { execFileSync } from 'node:child_process'
import { Effect } from 'effect'
import { createServer, Socket } from 'node:net'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Store } from './store.ts'
import { peerUid } from './credentials.ts'

const address = () => '\0' + (process.env.IRIS_SOCKET ?? 'iris.local.v2')
const pack = (value: unknown) => JSON.stringify(value) + '\n'
const owner = () => process.env.IRIS_OWNER ?? 'iris-a'
const asError = (cause: unknown) => cause instanceof Error ? cause : new Error(String(cause))

function reply(socket: Socket, value: unknown) {
  socket.end(pack(value))
  socket.destroySoon()
}

// Exactly one JSON line per connection. Bound bytes, not JS code units.
function readLine(socket: Socket, accept: (value: any) => void, fail: (error: Error) => void) {
  const chunks: Buffer[] = []
  let length = 0
  function data(chunk: Buffer) {
    const newline = chunk.indexOf(10)
    const part = newline < 0 ? chunk : chunk.subarray(0, newline)
    length += part.length
    if (length < 65536) {
      chunks.push(part)
      if (newline < 0) return
    }
    socket.off('data', data)
    socket.off('end', incomplete)
    try {
      if (length >= 65536) throw new Error('line too long')
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
      accept(JSON.parse(text))
    } catch (error) { fail(asError(error)) }
  }
  function incomplete() { fail(new Error('incomplete line')) }
  socket.on('data', data).once('end', incomplete)
}

export function client(q: Record<string, unknown>): Effect.Effect<any, Error> {
  return Effect.callback(resume => {
    const socket = new Socket()
    function fail(error: Error) {
      socket.destroy()
      resume(Effect.fail(error))
    }
    socket.on('error', fail)
    try {
      const expected = uid(owner())
      if (q.op !== 'watch') socket.setTimeout(5000, () => fail(new Error('request timed out')))
      socket.connect(address(), () => {
        try {
          if (peerUid(socket) !== expected) throw new Error('server is not Iris owner')
          socket.write(pack(q))
          readLine(socket, value => {
            socket.destroy()
            resume(Effect.succeed(value))
          }, fail)
        } catch (error) { fail(asError(error)) }
      })
    } catch (error) { fail(asError(error)) }
    return Effect.sync(() => { socket.destroy() })
  })
}

function uid(name: string): number {
  const output = execFileSync('/usr/bin/id', ['-u', '--', name], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000,
  }).trim()
  if (!/^\d+$/.test(output) || Number(output) >= 0xffffffff) throw new Error('invalid UID')
  return Number(output)
}

function accounts() {
  const first = owner()
  const multi = process.env.IRIS_USERS !== undefined
  const names = process.env.IRIS_USERS?.split(',').map(name => name.trim()) ??
    [first, process.env.IRIS_PEER ?? 'iris-b']
  if (names.length < 2 || names.includes('') || !names.includes(first) || new Set(names).size !== names.length) {
    throw new Error('Iris requires distinct accounts including IRIS_OWNER')
  }
  const users = [first, ...names.filter(name => name !== first)]
  const byUid = new Map(users.map(name => [uid(name), name]))
  if (byUid.size !== users.length) throw new Error('Iris accounts require distinct UIDs')
  if (byUid.get(process.getuid!()) !== first) throw new Error('broker must run as owner')
  return { users, byUid, multi }
}

function openBroker() {
  const { users, byUid, multi } = accounts()
  const root = join(process.env.HOME ?? homedir(), '.local/state/iris')
  const mask = process.umask(0o077)
  let store: Store
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    store = new Store(join(root, 'mail.db'), users, multi, process.env.IRIS_PEER)
  } finally { process.umask(mask) }

  const sockets = new Set<Socket>()
  const watchers = new Map<string, Socket>()
  let retry: NodeJS.Timeout | undefined

  // Claims advance the durable retry deadline before any wake hits the wire.
  function notify() {
    clearTimeout(retry)
    let next = Infinity
    const now = Math.floor(Date.now() / 1000)
    for (const [user, socket] of watchers) {
      if (socket.destroyed || socket.readableEnded) {
        watchers.delete(user)
        continue
      }
      try {
        const { ready, delay } = store.claim(user, now)
        if (ready) {
          watchers.delete(user)
          reply(socket, { wake: true })
        } else if (delay !== null) next = Math.min(next, delay)
      } catch {
        watchers.delete(user)
        socket.destroy()
      }
    }
    if (next !== Infinity) retry = setTimeout(notify, Math.min(next * 1000, 0x7fffffff))
  }

  const server = createServer(socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    const failed = () => reply(socket, { error: 'request failed' })
    socket.setTimeout(2000, () => {
      if (socket.writableEnded) socket.destroy()
      else failed()
    })
    let user: string | undefined
    try { user = byUid.get(peerUid(socket)) } catch { socket.destroy(); return }
    if (user === undefined) { socket.destroy(); return }
    readLine(socket, q => {
      if (socket.writableEnded) return
      if (!q || typeof q !== 'object' || Array.isArray(q)) throw new Error('invalid request')
      if (q.op === 'watch') {
        if (!store.canWatch(user)) {
          reply(socket, { error: 'registration required' })
          return
        }
        watchers.get(user)?.destroy()
        watchers.set(user, socket)
        socket.setTimeout(0)
        socket.once('data', () => socket.destroy())
        socket.once('close', () => {
          if (watchers.get(user) === socket) watchers.delete(user)
          if (!watchers.size) clearTimeout(retry)
        })
      } else reply(socket, store.handle(user, q))
      notify()
    }, failed)
  })
  return {
    run: Effect.callback<void, Error>(resume => {
      server.on('error', error => resume(Effect.fail(error)))
      try { server.listen(address(), 12) } catch (error) { resume(Effect.fail(asError(error))) }
    }),
    close() {
      clearTimeout(retry)
      server.close()
      for (const socket of sockets) socket.destroy()
      store.close()
    },
  }
}

export const serve: Effect.Effect<void, Error> = Effect.acquireUseRelease(
  Effect.try({ try: openBroker, catch: asError }),
  broker => broker.run,
  broker => Effect.sync(() => broker.close()),
)
