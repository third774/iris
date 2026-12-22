// Fixture for check_hermes.py. Never open a configured live database.
import { Store } from '../src/store.ts'
import { join } from 'node:path'
import { mkdirSync } from 'node:fs'
const dir = join(process.argv[2],'.local/state/iris')
mkdirSync(dir,{mode:0o700})
const users = process.env.IRIS_USERS?.split(',') ?? [process.env.IRIS_OWNER!,process.env.IRIS_PEER!]
const multi = !!process.env.IRIS_USERS
const db = new Store(join(dir,'mail.db'),users,multi)
try {
  if (multi) users.forEach((user,i)=>db.handle(user,{op:'register',handle:['local','first','second'][i]}))
  const result = db.handle(users[1],{op:'send', id:'sample', text:'private sample', ...(multi?{to:'local'}:{})})
  if ((result as {state:string}).state !== 'queued') throw new Error('Test seed failed')
} finally { db.close() }
