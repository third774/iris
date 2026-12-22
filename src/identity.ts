import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, lstatSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { isAbsolute, join } from 'node:path'

const digest = (s:string) => createHash('sha256').update(s).digest('hex')
const valid = (value:unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
function directory(name:string) {
  const path=process.env[name]
  if (!path || !isAbsolute(path)) throw new Error(`Set ${name} to an absolute directory`)
  return path
}
export const brokerDir = () => directory('IRIS_BROKER_DIR')
export const profileDir = () => directory('IRIS_PROFILE_DIR')
function privateDir(path:string) {
  const info=lstatSync(path)
  if (!info.isDirectory() || info.mode & 0o077) throw new Error('Expected private Iris directory')
}
export function init(root:string) {
  mkdirSync(root,{mode:0o700})
  mkdirSync(join(root,'grants'),{mode:0o700})
  execFileSync('/usr/bin/openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1',
    '-nodes','-days','825','-subj','/CN=iris.local','-addext','subjectAltName=DNS:iris.local',
    '-keyout',join(root,'server.key'),'-out',join(root,'server.pem')],{stdio:'ignore'})
}
export function issue(root:string, path:string) {
  privateDir(root)
  const ca=readFileSync(join(root,'server.pem'),'utf8')
  mkdirSync(path,{mode:0o700})
  const token=randomBytes(32).toString('hex')
  const id=digest(token)
  const options={mode:0o600,flag:'wx',flush:true} as const
  writeFileSync(join(path,'identity.json'),JSON.stringify({token,ca}),options)
  writeFileSync(join(root,'grants',id),'',options)
  return id
}
export function profile(path=profileDir()):{token:string;ca:string} {
  privateDir(path)
  const file=join(path,'identity.json')
  const info=lstatSync(file)
  if (!info.isFile() || info.mode & 0o077) throw new Error('Expected private Iris credential')
  const {token,ca}=JSON.parse(readFileSync(file,'utf8'))
  if (!valid(token) || typeof ca!=='string' || !ca.includes('BEGIN CERTIFICATE')) throw new Error('Invalid credential')
  return {token,ca}
}
export function fileBinding(root:string,id:string) {
  if (!valid(id)) return null
  const file=join(root,'grants',id)
  const info=lstatSync(file,{throwIfNoEntry:false})
  if (!info) return null
  if (!info.isFile()) throw new Error('Invalid grant file')
  return readFileSync(file,'utf8')
}
export function binding(root:string,id:string) {
  if (!valid(id)) return null
  const path=join(root,'enrollment.db')
  if (lstatSync(path,{throwIfNoEntry:false})) {
    const db=new DatabaseSync(path,{readOnly:true})
    try {
      // Brokers predating transactional approvals may have only the pending table.
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='approvals'").get()) {
        const row=db.prepare('SELECT handle,revoked FROM approvals WHERE id=?').get(id)
        if (row) return row.revoked===0 && typeof row.handle==='string' && row.handle ? row.handle : null
      }
    } finally { db.close() }
  }
  return fileBinding(root,id)
}
export function allowed(root:string,id:string) {
  return binding(root,id)!==null
}
export function grant(root:string, token:unknown) {
  if (!valid(token)) throw new Error('Unauthorized')
  const id=digest(token)
  if (!allowed(root,id)) throw new Error('Unauthorized')
  return id
}
export function serverKeys(root:string) {
  privateDir(root)
  return {key:readFileSync(join(root,'server.key')),cert:readFileSync(join(root,'server.pem'))}
}
