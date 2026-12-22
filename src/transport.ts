import { Effect } from 'effect'
import { connect, createServer, type TLSSocket as Socket } from 'node:tls'
import { join } from 'node:path'
import { Store } from './store.ts'
import { allowed, brokerDir, grant, profile, profileDir, serverKeys } from './identity.ts'
import { bootstrap, checkBinding, requestAdmission } from './enrollment.ts'
import { existsSync } from 'node:fs'

const address = () => '\0' + (process.env.IRIS_SOCKET ?? 'iris.local.v4')
const pack = (value: unknown) => JSON.stringify(value) + '\n'
const asError = (cause: unknown) => cause instanceof Error ? cause : new Error(String(cause))

function reply(socket: Socket, value: unknown) {
  socket.end(pack(value))
  socket.once('finish', () => socket.destroy())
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
  return Effect.suspend(()=>{
    const pin=process.env.IRIS_BROKER_PIN
    if(!pin || existsSync(join(profileDir(),'identity.json'))) return authenticated(q)
    if(q.op!=='ping' && q.op!=='register') return Effect.fail(new Error('Enrollment required'))
    // Certificate discovery only. Never write to this connection; reconnect with full TLS checks.
    return Effect.callback<void,Error>(resume=>{
      const socket=connect({path:address(),servername:'iris.local',rejectUnauthorized:false,minVersion:'TLSv1.3'},()=>{
        resume(Effect.try({try:()=>bootstrap(socket.getPeerCertificate().raw,pin),catch:asError}))
        socket.destroy()
      })
      socket.setTimeout(5000,()=>socket.destroy(new Error('Enrollment timed out')))
      socket.once('error',e=>resume(Effect.fail(e)))
      return Effect.sync(()=>{socket.destroy()})
    }).pipe(Effect.flatMap(()=>authenticated(q)))
  })
}
function authenticated(q:Record<string,unknown>):Effect.Effect<any,Error> {
  return Effect.callback(resume => {
    let socket: Socket | undefined
    const fail = (error:Error) => {
      socket?.destroy()
      resume(Effect.fail(error))
    }
    try {
      const {token,ca} = profile()
      const connection = connect({path:address(),servername:'iris.local',ca,rejectUnauthorized:true,minVersion:'TLSv1.3'},()=>{
        if (q.op === 'watch') connection.setTimeout(0)
        connection.write(pack({token,query:q}))
        readLine(connection,value=>{
          connection.destroy()
          resume(Effect.succeed(value))
        },fail)
      })
      socket=connection
      connection.on('error',fail)
      connection.setTimeout(5000,()=>fail(new Error('request timed out')))
    } catch(error) { fail(asError(error)) }
    return Effect.sync(()=>{ socket?.destroy() })
  })
}

function openBroker() {
  const root=brokerDir()
  const keys=serverKeys(root)
  const store=new Store(join(root,'mail.db'),id=>allowed(root,id),true)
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

  const server = createServer({...keys,minVersion:'TLSv1.3',handshakeTimeout:3000},socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
    socket.on('error', () => socket.destroy())
    const failed = () => reply(socket, { error: 'request failed' })
    socket.setTimeout(2000, () => {
      if (socket.writableEnded) socket.destroy()
      else failed()
    })
    readLine(socket, envelope => {
      const q = envelope?.query
      let user:string
      try { user=grant(root,envelope?.token) }
      catch {
        if(!q || typeof q!=='object') throw new Error('Invalid request')
        return reply(socket,requestAdmission(root,envelope?.token,q,(id,name)=>store.canEnroll(id,name)))
      }
      if(q?.op==='register') checkBinding(root,user,q.handle)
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