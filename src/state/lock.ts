import { createHash } from 'node:crypto'
import { createServer } from 'node:net'
import { StateError } from './errors.ts'

// The OS releases this reservation when the Magpie Bun process exits.
export function tryAcquireRoleLock(directory: string): Promise<{ release(): void } | undefined> {
  const canonical = process.platform === 'win32' ? directory.toLowerCase() : directory
  const port = 49_152 + createHash('sha256').update(canonical).digest().readUInt16BE() % 16_384
  const server = createServer(socket => socket.destroy())
  return new Promise((resolve, reject) => {
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EADDRINUSE') resolve(undefined)
      else reject(new StateError('lock_unavailable'))
    })
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      server.unref()
      resolve({ release: () => server.close() })
    })
  })
}
