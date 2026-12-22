import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, readFileSync, statSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { init, issue, grant, profile } from '../src/identity.ts'

test('individual permissions, no account list or secret in grant database', t => {
  const dir = mkdtempSync(join(tmpdir(),'iris-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const root = join(dir,'broker'), one=join(dir,'one'), two=join(dir,'two')
  init(root)
  assert.throws(()=>init(root))
  issue(root,one); issue(root,two)
  assert.throws(()=>issue(root,one))
  const a=profile(one), b=profile(two)
  assert.notEqual(a.token,b.token)
  assert.notEqual(grant(root,a.token),grant(root,b.token))
  assert.throws(()=>grant(root,'0'.repeat(64)))
  assert.throws(()=>grant(root,'../other'))
  assert.equal(statSync(join(one,'identity.json')).mode & 0o777,0o600)
  assert.ok(!readdirSync(join(root,'grants')).includes(a.token))
  assert.ok(!readFileSync(join(root,'grants',grant(root,a.token)),'utf8').includes(a.token))
})
