import { readTimeZone } from './center/time.ts'
import { isPrivateAddress, readSourceAllowedCidrs } from './gateway/address.ts'
import { isRecord } from './center/http.ts'
import { readRevision } from './sync/protocol.ts'

export class OptionsFailure extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export function readConfigRevision(value: unknown): string | null {
  return readRevision(value)
}

export function readGatewayUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string' || !/^https?:\/\/[^/?#@\\\s\u0000-\u001f\u007f]+\/?$/iu.test(value)) return
  try {
    const url = new URL(value)
    if (url.href === `${url.origin}/`) return url
  } catch {}
}

export function isLoopback(url: URL): boolean {
  return url.hostname === '127.0.0.1' || url.hostname === '[::1]'
}

export type GatewayOptions = { gateway: URL; timeoutMs: number }
export type CenterOptions = GatewayOptions & {
  role: 'center'; sourceAllowedCidrs: string[]; timeZone: string; ingestHost: string; ingestPort?: number; reportUrl?: URL
}
export type SourceOptions = GatewayOptions & { role: 'source'; enrollmentFile?: string }
export type RoleOptions = CenterOptions | SourceOptions

export function readPrivateOrigin(value: unknown): URL | undefined {
  const url = readGatewayUrl(value)
  return url && isPrivateAddress(url.hostname.replace(/^\[|\]$/gu, '')) ? url : undefined
}

export function reportAddress(origin: URL): string {
  const port = origin.port || (origin.protocol === 'https:' ? '443' : '80')
  return `${origin.protocol}//${origin.hostname}:${port}`
}

export function readEnrollmentFile(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9a-f]{64}\.json$/u.test(value) ? value : null
}

export function readOptions(options: Record<string, unknown>, hostAddress?: string): RoleOptions | null {
  if (options.schema !== 2 || options.enabled !== true) return null
  const { role } = options
  if (role !== 'center' && role !== 'source') throw new OptionsFailure('invalid_role')
  if (!readConfigRevision(options.configRevision)) throw new OptionsFailure('invalid_config_revision')
  const config = options[role]
  if (!isRecord(config)) throw new OptionsFailure('invalid_options')
  const hostGateway = hostAddress ? readGatewayUrl(`http://${hostAddress}`) : undefined
  const defaultGateway = hostGateway && isLoopback(hostGateway) ? hostGateway.href : 'http://127.0.0.1:3425'
  const { centerGatewayUrl = defaultGateway, requestTimeoutSec = 30, timeZone = 'Asia/Shanghai' } = config
  const gateway = readGatewayUrl(role === 'center' ? centerGatewayUrl : defaultGateway)
  if (!gateway) throw new OptionsFailure('invalid_centerGatewayUrl')
  if (!isLoopback(gateway)) throw new OptionsFailure('gateway_not_loopback')
  if (typeof requestTimeoutSec !== 'number' || !Number.isInteger(requestTimeoutSec)
    || requestTimeoutSec < 1 || requestTimeoutSec > 120) {
    throw new OptionsFailure('invalid_requestTimeoutSec')
  }
  const timeoutMs = requestTimeoutSec * 1_000
  if (role === 'source') {
    if (config.enrollmentFile === undefined) return { role, gateway, timeoutMs }
    const enrollmentFile = readEnrollmentFile(config.enrollmentFile)
    if (!enrollmentFile) throw new OptionsFailure('invalid_enrollment_file')
    return { role, gateway, timeoutMs, enrollmentFile }
  }
  const zone = readTimeZone(timeZone)
  if (!zone) throw new OptionsFailure('invalid_timeZone')
  const allowed = config.sourceAllowedCidrs === undefined ? []
    : typeof config.sourceAllowedCidrs === 'string' ? readSourceAllowedCidrs(config.sourceAllowedCidrs) : null
  if (!allowed) throw new OptionsFailure('invalid_sourceAllowedCidrs')
  const { ingestHost = '', ingestPort } = config
  if (typeof ingestHost !== 'string' || (ingestHost !== '' && !isPrivateAddress(ingestHost))) {
    throw new OptionsFailure('invalid_ingest_host')
  }
  if (ingestHost && !allowed.length) throw new OptionsFailure('invalid_sourceAllowedCidrs')
  if ((ingestPort !== undefined || ingestHost) && (typeof ingestPort !== 'number' || !Number.isInteger(ingestPort) || ingestPort < 1 || ingestPort > 65535)) {
    throw new OptionsFailure('invalid_ingest_port')
  }
  const reportUrl = config.reportUrl ? readPrivateOrigin(config.reportUrl) : undefined
  if (config.reportUrl && (!reportUrl || !ingestHost)) throw new OptionsFailure('invalid_report_url')
  return { role, gateway, timeoutMs, sourceAllowedCidrs: allowed, timeZone: zone, ingestHost,
    ...(typeof ingestPort === 'number' ? { ingestPort } : {}), reportUrl }
}
