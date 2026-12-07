import { expect, test } from 'bun:test'
import manifest from '../../package.json'
import { readOptions, readGatewayUrl } from '../../src/options.ts'

const center = { schema: 2, enabled: true, role: 'center', center: {}, configRevision: crypto.randomUUID() }

test('fresh installation and unrecognized config schemas wait for a role', () => {
  expect(readOptions(manifest.magpie.options)).toBeNull()
  expect(readOptions({ ...center, schema: 99 })).toBeNull()
  expect(readOptions({ ...center, enabled: false })).toBeNull()
})

test('center separates the loopback gateway from the private receiver', () => {
  expect(readOptions(center, '127.0.0.1:4510')?.gateway.href).toBe('http://127.0.0.1:4510/')
  expect(readOptions(center, '[::1]:4510')?.gateway.href).toBe('http://[::1]:4510/')
  expect(readOptions(center, '0.0.0.0:4510')?.gateway.href).toBe('http://127.0.0.1:3425/')
  expect(readOptions(center)).not.toHaveProperty('ingestPort')
  expect(readOptions({ ...center, center: { ingestHost: '192.168.0.100', ingestPort: 3426, sourceAllowedCidrs: '192.168.0.0/24' } }))
    .toMatchObject({ role: 'center', ingestHost: '192.168.0.100', ingestPort: 3426, sourceAllowedCidrs: ['192.168.0.0/24'] })
  expect(readOptions({ ...center, center: { ingestHost: '192.168.0.100', ingestPort: 3426, sourceAllowedCidrs: '192.168.0.0/24' } }, '127.0.0.1:4510'))
    .toMatchObject({ ingestPort: 3426, gateway: new URL('http://127.0.0.1:4510/') })
  for (const [draft, issue] of [
    [{ centerGatewayUrl: 'https://remote.example' }, 'gateway_not_loopback'],
    [{ centerGatewayUrl: 'http://127.0.0.1/path' }, 'invalid_centerGatewayUrl'],
    [{ sourceAllowedCidrs: '0.0.0.0/0' }, 'invalid_sourceAllowedCidrs'],
    [{ ingestHost: '192.168.0.100' }, 'invalid_sourceAllowedCidrs'],
    [{ ingestHost: '192.168.0.100', sourceAllowedCidrs: '192.168.0.0/24' }, 'invalid_ingest_port'],
    [{ ingestHost: '0.0.0.0' }, 'invalid_ingest_host'],
    [{ ingestPort: 65536 }, 'invalid_ingest_port'],
    [{ requestTimeoutSec: '30' }, 'invalid_requestTimeoutSec'],
    [{ timeZone: '+08:00' }, 'invalid_timeZone'],
  ] as const) expect(() => readOptions({ ...center, center: draft })).toThrow(issue)
})

test('source configuration specifies a local file name and uses the actual host gateway', () => {
  const enrollmentFile = `${'a'.repeat(64)}.json`
  const options = { ...center, role: 'source', source: { enrollmentFile } }
  const waiting = readOptions({ ...options, source: {} }, '[::1]:4310')
  expect(waiting).toMatchObject({ role: 'source', timeoutMs: 30_000 })
  expect(waiting).not.toHaveProperty('enrollmentFile')
  expect(readOptions(options, '[::1]:4310')).toMatchObject({ role: 'source', enrollmentFile, timeoutMs: 30_000 })
  expect(readOptions(options, '[::1]:4310')?.gateway.href).toBe('http://[::1]:4310/')
  for (const enrollmentFile of ['', null, '../secret.json', '/test.json', 'C:\\test.json', 'aux.json', 'a.json:stream']) {
    expect(() => readOptions({ ...options, source: { enrollmentFile } })).toThrow('invalid_enrollment_file')
  }
})

test('gateway roots permit HTTP and HTTPS authority syntax and reject extra URL components', () => {
  expect(readGatewayUrl('HTTP://Example.COM:3425/')?.href).toBe('http://example.com:3425/')
  expect(readGatewayUrl('https://[::1]:3425')?.href).toBe('https://[::1]:3425/')
  for (const url of ['ftp://test.example/', 'http://test.example?', 'https://test.example/#', 'http://fixture@test.example',
    'http://@test.example', 'http://test.example/other/..', 'http://test.example\\/', 'http://test.example/\n', null]) {
    expect(readGatewayUrl(url)).toBeUndefined()
  }
})
