import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync, lstatSync } from 'node:fs'
import { binding, fileBinding, profileDir } from './identity.ts'

const handleOK=(name:unknown):name is string=>typeof name==='string' && /^[A-Za-z0-9_-]{1,32}$/.test(name)
const idOK=(id:unknown):id is string=>typeof id==='string' && /^[a-f0-9]{64}$/.test(id)
export function bootstrap(cert:Buffer,pin:string) {
  const ca=new X509Certificate(cert)
  if(ca.fingerprint256!==pin) throw new Error('Broker pin mismatch')
  const dir=profileDir()
  mkdirSync(dir,{mode:0o700,recursive:true})
  const info=lstatSync(dir)
  if(!info.isDirectory() || info.mode & 0o077) throw new Error('Private directory required')
  const file=join(dir,'identity.json')
  if(!existsSync(file)) writeFileSync(file,JSON.stringify({token:randomBytes(32).toString('hex'),ca:ca.toString()}),{flag:'wx',mode:0o600,flush:true})
}
function queue<T>(root:string,run:(db:DatabaseSync)=>T) {
  const db=new DatabaseSync(join(root,'enrollment.db'))
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY,handle TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY,handle TEXT NOT NULL CHECK(length(handle)>0),revoked INTEGER NOT NULL DEFAULT 0);
      BEGIN IMMEDIATE; DELETE FROM pending WHERE expires<=unixepoch()`)
    const value=run(db)
    db.exec('COMMIT')
    return value
  } finally { db.close() }
}
export function requestAdmission(root:string,token:unknown,q:Record<string,unknown>,available:(id:string,name:string)=>boolean) {
  if(!idOK(token)) throw new Error('Invalid credential')
  if(q.op==='ping') return {handle:null,multi:true,state:'not admitted'}
  if(q.op!=='register'||!handleOK(q.handle)) throw new Error('Not admitted')
  const handle=q.handle
  const id=createHash('sha256').update(token).digest('hex')
  if(!available(id,handle)) throw new Error('Registration unavailable')
  return queue(root,db=>{
    if(db.prepare('SELECT 1 FROM approvals WHERE id=?').get(id) || fileBinding(root,id)!==null) throw new Error('Registration unavailable')
    const row=db.prepare('SELECT handle FROM pending WHERE id=?').get(id)
    if(row && row.handle!==handle) throw new Error('Different pending handle')
    if(!row) {
      if(Number(db.prepare('SELECT count(*) AS n FROM pending').get()?.n)>=128) throw new Error('Queue full')
      db.prepare('INSERT INTO pending VALUES(?,?,unixepoch()+1800)').run(id,handle)
    }
    return {state:'pending',id,handle}
  })
}
export function pending(root:string) {
  return queue(root,db=>db.prepare('SELECT id,handle,expires FROM pending ORDER BY expires').all())
}
export function decide(root:string,id:unknown,handle:unknown,approve:boolean) {
  if(!idOK(id)||!handleOK(handle)) throw new Error('Expected request ID and handle')
  return queue(root,db=>{
    if(!db.prepare('DELETE FROM pending WHERE id=? AND handle=?').run(id,handle).changes) throw new Error('No matching pending request')
    if(approve) {
      if(fileBinding(root,id)!==null) throw new Error('Existing grant')
      db.prepare('INSERT INTO approvals(id,handle) VALUES(?,?)').run(id,handle)
    }
    return approve?'Approved':'Declined'
  })
}
export function revoke(root:string,id:unknown,handle:unknown) {
  if(!idOK(id)||!handleOK(handle)) throw new Error('Expected request ID and handle')
  return queue(root,db=>{
    if(!db.prepare('UPDATE approvals SET revoked=1 WHERE id=? AND handle=? AND revoked=0').run(id,handle).changes) throw new Error('No matching active approval')
    return 'Revoked'
  })
}
export function checkBinding(root:string,id:string,name:unknown) {
  const handle=binding(root,id)
  if(handle===null) throw new Error('Unauthorized')
  if(handle && handle!==name) throw new Error('Handle does not match approval')
}
