import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createConnection, createServer, Socket } from 'node:net'
import { peerUid } from '../src/credentials.ts'

test('kernel identifies both endpoints, unconnected descriptors rejected', async () => {
  assert.throws(() => peerUid(new Socket()))
  const path = '\0iris.test.' + process.pid
  const server = createServer(s => { assert.equal(peerUid(s), process.getuid!()); s.end() })
  await new Promise<void>((resolve,reject) => server.once('error',reject).listen(path,resolve))
  try {
    await new Promise<void>((resolve,reject) => {
      const s = createConnection(path, () => { assert.equal(peerUid(s), process.getuid!()); s.resume() })
      s.once('end',resolve).once('error',reject)
    })
  } finally { server.close() }
})
