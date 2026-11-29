import { BlockList, isIP } from 'node:net'

const allowedNetworks = [
  ['10.0.0.0', 8, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['fc00::', 7, 'ipv6'],
] as const

const privateNetworks = allowedNetworks.map(([address, prefix, family]) => {
  const range = new BlockList()
  range.addSubnet(address, prefix, family)
  return { prefix, family, range }
})

function readSubnet(value: string) {
  const match = /^([0-9a-f:.]+)\/(0|[1-9]\d{0,2})$/iu.exec(value)
  if (!match) return null
  const [, address, bits] = match
  const version = isIP(address)
  if (version !== 4 && version !== 6) return null
  const family = version === 4 ? 'ipv4' : 'ipv6'
  const prefix = Number(bits)
  if (prefix > (version === 4 ? 32 : 128) || !privateNetworks.some(network =>
    network.family === family && prefix >= network.prefix && network.range.check(address, family))) return null
  return { address, prefix, family } as const
}

export function readSourceAllowedCidrs(value: string): string[] | null {
  if (value.length > 2048) return null
  if (!value.trim()) return []
  const ranges = value.trim().split(/\s*,\s*|\s+/u)
  return ranges.every(value => readSubnet(value) !== null) ? [...new Set(ranges)] : null
}

export function readRemoteGatewayAddress(value: unknown, allowedCidrs: readonly string[]): string | null {
  if (typeof value !== 'string' || value.length > 256 || value !== value.trim()) return null
  const parsed = /^https?:\/\/(?:([0-9.]+)|\[([0-9a-f:.]+)\])(?::([1-9]\d{0,4}))?\/?$/iu.exec(value)
  if (!parsed) return null
  const [, ipv4, ipv6, port] = parsed
  const address = ipv4 ?? ipv6
  const family = ipv4 ? 'ipv4' : 'ipv6'
  if (isIP(address) !== (ipv4 ? 4 : 6) || (port !== undefined && Number(port) > 65535)) return null
  const allowed = new BlockList()
  for (const cidr of allowedCidrs) {
    const subnet = readSubnet(cidr)
    if (!subnet) return null
    if (subnet.family === family) allowed.addSubnet(subnet.address, subnet.prefix, family)
  }
  return allowed.check(address, family) ? new URL(value).origin : null
}
