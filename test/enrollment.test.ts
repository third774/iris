import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { checkBinding, decide, pending, requestAdmission } from '../src/enrollment.ts'
import { allowed, grant } from '../src/identity.ts'

function fixture(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'iris-enrollment-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  mkdirSync(join(root,'grants'))
  const token='a'.repeat(64), handle='beta'
  const id=createHash('sha256').update(token).digest('hex')
  const request=()=>requestAdmission(root,token,{op:'register',handle},()=>true)
  return {root,id,token,handle,request}
}

for(const retry of [false,true]) test(`failed approval COMMIT permits ${retry?'retry':'decline'} without leaking access`,t=>{
  const {root,id,token,handle,request}=fixture(t)
  request()
  const exec=DatabaseSync.prototype.exec
  const mock=t.mock.method(DatabaseSync.prototype,'exec',function(this:DatabaseSync,sql:string){
    if(sql==='COMMIT') throw new Error('forced commit failure')
    return exec.call(this,sql)
  })
  try {
    assert.throws(()=>decide(root,id,handle,true),/forced commit failure/)
  } finally { mock.mock.restore() }
  assert.deepEqual(pending(root).map(row=>row.id),[id])
  assert.throws(()=>grant(root,token),/Unauthorized/)
  assert.equal(allowed(root,id),false)
  assert.equal(decide(root,id,handle,retry),retry?'Approved':'Declined')
  assert.deepEqual(pending(root),[])
  assert.equal(allowed(root,id),retry)
  if(retry) {
    assert.equal(grant(root,token),id)
    checkBinding(root,id,handle)
    assert.throws(()=>checkBinding(root,id,'Beta'))
  }
  assert.deepEqual(readdirSync(join(root,'grants')),[])
})

test('revoke requires exact approval and prevents re-enrollment or file fallback',t=>{
  const {root,id,token,handle,request}=fixture(t)
  request()
  decide(root,id,handle,true)
  const revoke=(name:string)=>execFileSync(process.execPath,['src/main.ts','revoke',id,name],{
    env:{IRIS_BROKER_DIR:root},stdio:'pipe'
  })
  assert.throws(()=>revoke('Beta'))
  assert.equal(grant(root,token),id)
  assert.throws(request,/unavailable/)
  revoke(handle)
  writeFileSync(join(root,'grants',id),'')
  assert.equal(allowed(root,id),false)
  assert.throws(()=>grant(root,token),/Unauthorized/)
  assert.throws(()=>checkBinding(root,id,handle),/Unauthorized/)
  assert.throws(request,/unavailable/)
  assert.throws(()=>decide(root,id,handle,true))
})

for(const name of ['', 'beta']) test(`file grant (${name||'issued'}) remains revocable after schema upgrade`,t=>{
  const {root,id,token,handle}=fixture(t)
  const file=join(root,'grants',id)
  writeFileSync(file,name)
  const db=new DatabaseSync(join(root,'enrollment.db'))
  db.exec('CREATE TABLE pending(id TEXT PRIMARY KEY,handle TEXT NOT NULL,expires INTEGER NOT NULL)')
  db.close()
  assert.equal(grant(root,token),id)
  pending(root)
  assert.equal(grant(root,token),id)
  checkBinding(root,id,handle)
  if(name) assert.throws(()=>checkBinding(root,id,'other'))
  else checkBinding(root,id,'other')
  unlinkSync(file)
  pending(root)
  assert.throws(()=>grant(root,token),/Unauthorized/)
  assert.throws(()=>checkBinding(root,id,handle),/Unauthorized/)
})
