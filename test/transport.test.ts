import assert from 'node:assert/strict'
import { randomUUID, X509Certificate } from 'node:crypto'
import { execFileSync } from 'node:child_process'

test('self enrollment pins broker, needs exact operator approval, then survives restart',async t=>{
  const {root,b}=isolate(t)
  const stop=await start(t)
  const pin=new X509Certificate(profile().ca).fingerprint256
  process.env.IRIS_PROFILE_DIR=b
  process.env.IRIS_BROKER_PIN='wrong'
  await assert.rejects(rpc({op:'ping'}),/pin mismatch/)
  process.env.IRIS_BROKER_PIN=pin
  assert.equal((await rpc({op:'ping'})).handle,null)
  const q={op:'register',handle:'beta'}
  const pending=await rpc(q)
  assert.equal(pending.state,'pending')
  assert.match(pending.id,/^[a-f0-9]{64}$/)
  assert.deepEqual(await rpc(q),pending)
  assert.ok((await rpc({op:'peers'})).error)
  await stop()
  const approve=(name:string)=>execFileSync(process.execPath,['src/main.ts','approve',pending.id,name],{stdio:'pipe'})
  assert.throws(()=>approve('wrong'))
  approve('beta')
  process.env.IRIS_PROFILE_DIR=join(root,'../a')
  await start(t)
  process.env.IRIS_PROFILE_DIR=b
  assert.ok((await rpc({op:'register',handle:'wrong'})).error)
  assert.deepEqual(await rpc(q),{handle:'beta'})
  assert.equal((await rpc({op:'ping'})).handle,'beta')
})
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Effect } from 'effect'
import { connect } from 'node:tls'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { init, issue, profile } from '../src/identity.ts'
import { client, serve } from '../src/transport.ts'

function isolate(t:TestContext) {
  const saved=process.env
  const dir=mkdtempSync(join(tmpdir(),'iris-test-'))
  const root=join(dir,'broker'), a=join(dir,'a'), b=join(dir,'b')
  process.env={...saved,HOME:dir,IRIS_BROKER_DIR:root,IRIS_PROFILE_DIR:a,IRIS_SOCKET:`iris.test.${randomUUID()}`}
  init(root)
  issue(root,a)
  t.after(()=>{ process.env=saved; rmSync(dir,{recursive:true,force:true}) })
  return {root,a,b,dir}
}
function rpc(q:Record<string,unknown>) {
  return Effect.runPromise(client(q),{signal:AbortSignal.timeout(4500)})
}
async function start(t:TestContext) {
  const c=new AbortController()
  const done=Effect.runPromiseExit(serve,{signal:c.signal})
  const stop=async()=>{c.abort();await done}
  t.after(stop)
  await Promise.race([done.then(exit=>{throw new Error(`Broker failed ${exit}`)}),rpc({op:'ping'})])
  return stop
}

test('same account: distinct credentials, dynamic registration, spoof rejection and durable restart',async t=>{
  const {root,a,b}=isolate(t)
  const stop=await start(t)
  assert.deepEqual(await rpc({op:'watch'}),{error:'registration required'})
  assert.deepEqual(await rpc({op:'register',handle:'alpha'}),{handle:'alpha'})
  const id=issue(root,b)
  process.env.IRIS_PROFILE_DIR=b
  assert.ok((await rpc({op:'register',handle:'ALPHA'})).error)
  assert.deepEqual(await rpc({op:'register',handle:'beta'}),{handle:'beta'})
  assert.deepEqual(await rpc({op:'send',to:'alpha',id:'same',text:'hello',account:'alpha'}),{state:'queued',to:'alpha',id:'same'})
  assert.deepEqual(await rpc({op:'inbox'}),[])
  await stop()
  process.env.IRIS_PROFILE_DIR=a
  await start(t)
  assert.deepEqual(await rpc({op:'watch'}),{wake:true})
  assert.equal((await rpc({op:'inbox'}))[0].sender,'beta')
  assert.equal((await rpc({op:'reply',sender:'beta',id:'same',text:'ok'})).state,'answered')
  process.env.IRIS_PROFILE_DIR=b
  assert.equal((await rpc({op:'status',id:'same'})).answer,'ok')
  unlinkSync(join(root,'grants',id))
  assert.ok((await rpc({op:'inbox'})).error)
  assert.ok((await rpc({op:'register',handle:'replacement'})).error)
})

test('another broker cannot receive a profile credential',async t=>{
  const {dir}=isolate(t)
  await start(t)
  const other=join(dir,'other'), profilePath=join(dir,'different')
  init(other);issue(other,profilePath)
  process.env.IRIS_PROFILE_DIR=profilePath
  await assert.rejects(rpc({op:'ping'}),/certificate|self.signed/i)
})

test('watch replacement and timed redelivery remain scoped',async t=>{
  const {root,a,b}=isolate(t)
  issue(root,b)
  await start(t)
  await rpc({op:'register',handle:'alpha'})
  const replaced=assert.rejects(rpc({op:'watch'}),/incomplete|closed/)
  await rpc({op:'ping'})
  const wake=rpc({op:'watch'})
  await replaced
  process.env.IRIS_PROFILE_DIR=b
  await rpc({op:'register',handle:'beta'})
  await rpc({op:'send',to:'alpha',id:'wake',text:'hi'})
  assert.deepEqual(await wake,{wake:true})
  process.env.IRIS_PROFILE_DIR=a
  const db=new DatabaseSync(join(root,'mail.db'))
  try {
    assert.equal(db.prepare('SELECT tries FROM events').get()?.tries,1)
    db.exec('UPDATE events SET due=unixepoch()+1')
    assert.deepEqual(await rpc({op:'watch'}),{wake:true})
    assert.equal(db.prepare('SELECT tries FROM events').get()?.tries,2)
  } finally {db.close()}
})

test('unauthenticated and oversized requests fail, idle connections time out',async t=>{
  isolate(t); await start(t)
  assert.ok((await rpc({op:'ping',pad:'x'.repeat(65536)})).error)
  for (const payload of ['{"op":"ping"}\n','{']) {
    const socket=connect({path:'\0'+process.env.IRIS_SOCKET,ca:profile().ca,servername:'iris.local'})
    socket.write(payload)
    let response=''
    socket.on('data',data=>{response+=data})
    await once(socket,'end',{signal:AbortSignal.timeout(4000)})
    assert.deepEqual(JSON.parse(response),{error:'request failed'})
  }
})
