import { expect, test } from 'bun:test'
import manifest from '../../package.json'
import { readOptions, readGatewayUrl } from '../../src/options.ts'

test('fresh and newly configured centers follow the local host gateway until one is selected explicitly', () => {
  expect(readOptions(manifest.magpie.options)).toMatchObject({ sourceAllowedCidrs: [], timeZone: 'Asia/Shanghai' })
  expect(readOptions({}, '127.0.0.1:4510')?.gateway.href).toBe('http://127.0.0.1:4510/')
  expect(readOptions({}, '[::1]:4510')?.gateway.href).toBe('http://[::1]:4510/')
  for (const invalid of ['0.0.0.0:4510', 'remote.example:4510', '127.0.0.1:4510/foo']) {
    expect(readOptions({}, invalid)?.gateway.href).toBe('http://127.0.0.1:3425/')
  }
  const center = { enabled: true, collectionMode: 'native', role: 'center' }
  expect(readOptions(center, '127.0.0.1:4510')?.gateway.href).toBe('http://127.0.0.1:4510/')
  expect(readOptions({ ...center, centerGatewayUrl: 'http://127.0.0.1:4525' }, '127.0.0.1:4510')?.gateway.port).toBe('4525')
  expect(readOptions({ enabled: false })).toBe(null)
})

test('explicitly enabled center settings use a loopback gateway and configurable private ranges', () => {
  const options = { collectionMode: 'native', role: 'center', enabled: true }
  expect(readOptions({ enabled: true, role: 'center', ingestPort: 3494 })).toBeNull()
  expect(readOptions({ ...options, collectionMode: 'pull' })).toBeNull()
  expect(readOptions({ ...options, enabled: false })).toBeNull()
  expect(readOptions(options)).toMatchObject({ timeoutMs: 30_000, sourceAllowedCidrs: [], timeZone: 'Asia/Shanghai' })
  expect(readOptions(options)?.gateway.href).toBe('http://127.0.0.1:3425/')
  expect(readOptions({ ...options, centerGatewayUrl: 'https://[::1]:4525', requestTimeoutSec: 120 })?.timeoutMs).toBe(120_000)
  expect(() => readOptions({ ...options, centerGatewayUrl: 'https://remote.example' })).toThrow('gateway_not_loopback')
  expect(() => readOptions({ ...options, centerGatewayUrl: 'http://127.0.0.1/path' })).toThrow('invalid_centerGatewayUrl')
  expect(readOptions({ ...options, sourceAllowedCidrs: '10.99.0.0/24, fd00::/64' })?.sourceAllowedCidrs)
    .toEqual(['10.99.0.0/24', 'fd00::/64'])
  expect(() => readOptions({ ...options, sourceAllowedCidrs: '0.0.0.0/0' })).toThrow('invalid_sourceAllowedCidrs')
  expect(() => readOptions({ ...options, timeZone: '+08:00' })).toThrow('invalid_timeZone')
  expect(() => readOptions({ ...options, requestTimeoutSec: 0 })).toThrow('invalid_requestTimeoutSec')
  expect(() => readOptions({ ...options, requestTimeoutSec: '30' })).toThrow('invalid_requestTimeoutSec')
  expect(() => readOptions({ ...options, configRevision: 'invalid' })).toThrow('invalid_config_revision')
  expect(() => readOptions({ ...options, enabled: 'true' })).toThrow('invalid_enabled')
})

test('upgrades previous center options and ignores obsolete listener fields', () => {
  const options = { collectionMode: 'push', role: 'center', enabled: true, ingestHost: '0.0.0.0', ingestPort: 4494 }
  expect(readOptions(options)).toMatchObject({ sourceAllowedCidrs: [], timeZone: 'Asia/Shanghai' })
  expect(readOptions({ ...options, ingestPort: 'invalid' }, '127.0.0.1:4510')?.gateway.href).toBe('http://127.0.0.1:4510/')
  expect(readOptions({ ...options, role: 'sender' })).toBeNull()
  expect(() => readOptions({ ...options, collectionMode: 'otlp', role: 'sender' })).toThrow('invalid_role')
})

test('gateway roots permit HTTP and HTTPS authority syntax and reject extra URL components', () => {
  expect(readGatewayUrl('HTTP://Example.COM:3425/')?.href).toBe('http://example.com:3425/')
  expect(readGatewayUrl('https://[::1]:3425')?.href).toBe('https://[::1]:3425/')
  for (const url of ['ftp://test.example/', 'http://test.example?', 'https://test.example/#', 'http://fixture@test.example',
    'http://@test.example', 'http://test.example/other/..', 'http://test.example\\/', 'http://test.example/\n', null]) {
    expect(readGatewayUrl(url)).toBeUndefined()
  }
})
