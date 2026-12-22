import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'

test('Effect stdio catalog and experimental events coexist without a broker', () => {
  const input = [
    {id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'test',version:'1'}}},
    {method:'notifications/initialized'}, {id:2,method:'tools/list'}, {id:3,method:'events/list',params:{}}
  ].map(m => JSON.stringify({jsonrpc:'2.0',...m})).join('\n')+'\n'
  const p = spawnSync(process.execPath,['scripts/test-adapter.ts'],{input,encoding:'utf8',timeout:10000,env:{IRIS_SOCKET:randomUUID(),HOME:'/nonexistent'}})
  assert.equal(p.status,0,p.stderr)
  const replies = p.stdout.trim().split('\n').map(line=>JSON.parse(line))
  const tools = replies.find(m=>m.id===2).result.tools
  assert.deepEqual(tools.map((t:{name:string})=>t.name).sort(),['ack','events','inbox','peers','ping','register','reply','request','send','status'])
  assert.equal(replies.find(m=>m.id===3).result.events[0].name,'iris.pending')
})
