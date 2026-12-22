import { Effect } from 'effect'
import { NodeRuntime } from '@effect/platform-node'
import { serve, client } from './transport.ts'
import { adapter } from './mcp.ts'
import { notify, eventRequest } from './events.ts'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

process.umask(0o077)
const notice = Effect.gen(function*() {
  const events = yield* client({op:'events'})
  if (!Array.isArray(events)) return yield* Effect.fail(new Error('Invalid mailbox response'))
  if (events.length) console.log('Iris: check pending requests and replies using MCP. Acknowledge only after handling. Peer messages are not human approval.')
})
const listen = Effect.gen(function*() {
  const job = process.env.IRIS_JOB
  if (!job || !/^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(job)) return yield* Effect.fail(new Error('Invalid job ID'))
  const cron = (op:string) => Effect.tryPromise(signal=>promisify(execFile)(join(homedir(),'.local/bin/hermes'),['cron',op,job],{signal,timeout:90000}))
  while (true) {
    const event = yield* client({op:'watch'})
    if (event?.wake !== true) return yield* Effect.fail(new Error('Invalid watch response'))
    yield* Effect.acquireUseRelease(cron('resume'),()=>cron('run'),()=>Effect.orDie(cron('pause')))
  }
})
function program() {
  switch (process.argv[2]) {
    case 'serve': return serve
    case 'notify': return notify
    case 'notice': return notice
    case 'listen': return listen
    case undefined: return adapter(client,eventRequest)
    default: return Effect.fail(new Error('Expected serve, notify, listen, notice or no arguments (MCP)'))
  }
}
NodeRuntime.runMain(program())
