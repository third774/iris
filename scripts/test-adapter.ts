// Isolate the MCP layer from the socket and TLS implementations.
import { Effect } from 'effect'
import { NodeRuntime } from '@effect/platform-node'
import { adapter } from '../src/mcp.ts'
NodeRuntime.runMain(adapter(
  q => Effect.succeed(q.op === 'ping' ? {as:'test'} : {error:'not available'}),
  () => Effect.succeed({events:[{name:'iris.pending'}]})
))
