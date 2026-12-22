import { createHash, createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'
import { client } from './transport.ts'

const name = 'iris.pending'
const day = 86_400_000
const state = () => join(process.env.HOME || homedir(), '.local/state/iris-mcp/subscription.json')
const invalid = () => new Error('Invalid request or unavailable local endpoint')

type Delivery = { url: string; secret: string }
type Subscription = Delivery & { expires: number }

function readSubscription(): Subscription | undefined {
  const file = state()
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined
}

function save(subscription: Subscription) {
  const file = state()
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.${randomBytes(16).toString('hex')}`
  try {
    writeFileSync(temp, JSON.stringify(subscription), { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
}

function endpoint(url: string) {
  const raw = process.env.IRIS_CALLBACK_PORT ?? ''
  if (!/^[0-9]+$/.test(raw)) throw invalid()
  const port = Number(raw)
  const origin = `https://127.0.0.1:${port}`
  if (!Number.isInteger(port) || port < 1024 || port > 65535 || typeof url !== 'string' ||
      !url.startsWith(origin) || !/^\/webhooks\/[A-Za-z0-9_-]+$/.test(url.slice(origin.length))) throw invalid()
  return { host: '127.0.0.1', port, path: url.slice(origin.length) }
}

async function post({ url, secret }: Delivery, message: object, signal: AbortSignal): Promise<string> {
  const target = endpoint(url)
  if (typeof secret !== 'string' || !/^whsec_[A-Za-z0-9+/]{43}=$/.test(secret)) throw invalid()
  const key = Buffer.from(secret.slice(6), 'base64')
  const body = JSON.stringify(message)
  const id = randomBytes(16).toString('hex')
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64')
  const ca = readFileSync(process.env.IRIS_CA_FILE ?? '')
  return new Promise((resolve, reject) => {
    const req = request({
      ...target, method: 'POST', ca, rejectUnauthorized: true, agent: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: {
        'Content-Type': 'application/json', 'webhook-id': id,
        'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}`,
      },
    }, res => {
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
        res.destroy()
        reject(invalid())
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      res.on('error', reject)
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 8192) res.destroy(invalid())
        else chunks.push(chunk)
      })
      res.on('end', () => resolve(Buffer.concat(chunks).toString()))
    })
    req.on('error', reject)
    req.end(body)
  })
}

async function subscription(method: string, params: any, signal: AbortSignal) {
  const args = params.arguments
  if (params.name !== name || (args != null && (typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length))) throw invalid()
  const { url, secret, mode } = params.delivery
  endpoint(url)
  if (method === 'events/unsubscribe') {
    if (readSubscription()?.url === url) rmSync(state(), { force: true })
    return {}
  }
  const { ttlMs = day } = params
  if (typeof ttlMs !== 'number' && !(typeof ttlMs === 'string' && /^\d+$/.test(ttlMs))) throw invalid()
  const ttl = Math.min(Number(ttlMs), day)
  if (mode !== 'webhook' || !Number.isInteger(ttl) || ttl < 1000) throw invalid()
  const challenge = randomBytes(32).toString('base64url')
  const reply = await post({ url, secret }, { type: 'verification', challenge }, signal)
  if (JSON.parse(reply).challenge !== challenge) throw invalid()
  const expires = Date.now() + ttl
  save({ url, secret, expires: expires / 1000 })
  return { refreshBefore: new Date(expires).toISOString() }
}

export function eventRequest(method: string, params: any): Effect.Effect<unknown, Error> {
  if (method === 'events/list') {
    return Effect.succeed({ events: [{
      name, description: 'Pending local requests or replies',
      inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
      deliveryModes: ['webhook'],
    }] })
  }
  if (method === 'events/subscribe' || method === 'events/unsubscribe') {
    return Effect.tryPromise({ try: signal => subscription(method, params, signal), catch: invalid })
  }
  return Effect.fail(new Error('Method not found'))
}
const active = Effect.try({
  try: () => {
    const current = readSubscription()
    if (current && !Number.isFinite(current.expires)) throw invalid()
    return current && current.expires > Date.now() / 1000 ? current : undefined
  },
  catch: invalid,
})

const deliver = Effect.gen(function* () {
  // A subscription may have expired, changed or been removed during watch.
  const current = yield* active
  if (!current) return
  const rows = yield* client({ op: 'events' })
  if (!Array.isArray(rows) || !rows.every(row => Number.isSafeInteger(row?.seq))) {
    return yield* Effect.fail(invalid())
  }
  if (!rows.length) return
  const batch = rows.map(row => row.seq).join(',')
  const event = {
    name, eventId: 'iris-' + createHash('sha256').update(batch).digest('hex'),
    timestamp: new Date().toISOString(), data: { pending: rows.length },
  }
  yield* Effect.tryPromise({ try: signal => post(current, event, signal), catch: invalid })
})

export const notify: Effect.Effect<void, Error> = Effect.gen(function* () {
  while (yield* active) {
    const wake = yield* client({ op: 'watch' })
    if (wake?.wake !== true || Object.keys(wake).length !== 1) {
      return yield* Effect.fail(new Error('No wake signal'))
    }
    yield* deliver.pipe(Effect.catch(() => Effect.sync(() => {
      console.error('Delivery failed; event remains pending')
    })))
  }
})
