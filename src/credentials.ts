import { createRequire } from 'node:module'
import type { Socket } from 'node:net'

const lookup: (fd:number) => number = createRequire(import.meta.url)('../build/peer.node')
export function peerUid(socket: Socket): number {
  // Node's private descriptor accessor is isolated here. Fail closed on API changes.
  const fd = (socket as Socket & { _handle?: {fd?: number} })._handle?.fd
  if (typeof fd !== 'number' || !Number.isInteger(fd) || fd < 0 || fd > 0x7fffffff) {
    throw new Error('No socket descriptor')
  }
  return lookup(fd)
}
