import { BlockList, isIP } from 'net'

// Row 412: which IP addresses are on the public internet, so a webhook can be kept off the inner ones.

// Node's BlockList holds ranges of addresses and answers whether one address is inside any of them.
// The number after each address is how many of its first bits name the range: 8 for 10.x.x.x, 16 for 192.168.x.x.
const NOT_PUBLIC_V4 = new BlockList()
NOT_PUBLIC_V4.addSubnet('0.0.0.0', 8) // "this machine"
NOT_PUBLIC_V4.addSubnet('10.0.0.0', 8) // private
NOT_PUBLIC_V4.addSubnet('100.64.0.0', 10) // a carrier's inner network
NOT_PUBLIC_V4.addSubnet('127.0.0.0', 8) // loopback: the server itself
NOT_PUBLIC_V4.addSubnet('169.254.0.0', 16) // link local, with the cloud's metadata at 169.254.169.254
NOT_PUBLIC_V4.addSubnet('172.16.0.0', 12) // private (Docker's networks too)
NOT_PUBLIC_V4.addSubnet('192.0.0.0', 24) // reserved
NOT_PUBLIC_V4.addSubnet('192.0.2.0', 24) // documentation
NOT_PUBLIC_V4.addSubnet('192.88.99.0', 24) // reserved (old 6to4 relays)
NOT_PUBLIC_V4.addSubnet('192.168.0.0', 16) // private
NOT_PUBLIC_V4.addSubnet('198.18.0.0', 15) // network tests
NOT_PUBLIC_V4.addSubnet('198.51.100.0', 24) // documentation
NOT_PUBLIC_V4.addSubnet('203.0.113.0', 24) // documentation
NOT_PUBLIC_V4.addSubnet('224.0.0.0', 4) // multicast
NOT_PUBLIC_V4.addSubnet('240.0.0.0', 4) // reserved, and broadcast

// IPv6 the other way round: only 2000::/3 is public at all, so ::, ::1, fc00::/7, fe80::/10 and multicast fall out by
// themselves. These are the parts of it that are not public.
const PUBLIC_V6 = new BlockList()
PUBLIC_V6.addSubnet('2000::', 3, 'ipv6')
const NOT_PUBLIC_V6 = new BlockList()
NOT_PUBLIC_V6.addSubnet('2001::', 23, 'ipv6') // reserved for protocols (Teredo and others)
NOT_PUBLIC_V6.addSubnet('2001:db8::', 32, 'ipv6') // documentation
NOT_PUBLIC_V6.addSubnet('3fff::', 20, 'ipv6') // documentation

// Whether an IP address is on the public internet. Anything that is not an IP address is not.
export function isPublicIp(ip: string): boolean {
  if (isIP(ip) === 4) return !NOT_PUBLIC_V4.check(ip)
  // A `%` names a network card (fe80::1%eth0), which only an inner address needs.
  if (isIP(ip) !== 6 || ip.includes('%')) return false
  const inside = ipv4Inside(ip)
  if (inside) return !NOT_PUBLIC_V4.check(inside)
  return PUBLIC_V6.check(ip, 'ipv6') && !NOT_PUBLIC_V6.check(ip, 'ipv6')
}

// The IPv4 address some IPv6 forms carry inside them, or null. A message to such an address ends at the IPv4 one.
function ipv4Inside(ip: string): string | null {
  const groups = ipv6Groups(ip)
  const start = groups.slice(0, 6).join(':')
  if (start === '0:0:0:0:0:ffff') return ipv4Of(groups[6], groups[7]) // mapped: ::ffff:10.0.0.1
  if (start === '64:ff9b:0:0:0:0') return ipv4Of(groups[6], groups[7]) // NAT64
  if (groups[0] === '2002') return ipv4Of(groups[1], groups[2]) // 6to4
  return null
}

// The eight groups of an IPv6 address: "::1" gives 0,0,0,0,0,0,0,1. URL first writes it in its one short form,
// in brackets, which `slice(1, -1)` takes off.
function ipv6Groups(ip: string): string[] {
  const short = new URL(`http://[${ip}]`).hostname.slice(1, -1)
  // `= ''`: used when there is no "::", so nothing stands after it.
  const [before = '', after = ''] = short.split('::')
  const left = before === '' ? [] : before.split(':')
  const right = after === '' ? [] : after.split(':')
  const zeros = Array<string>(8 - left.length - right.length).fill('0')
  return [...left, ...zeros, ...right]
}

// Two groups of 16 bits, written as the four numbers of an IPv4 address: "a00" and "1" give 10.0.0.1.
function ipv4Of(high = '0', low = '0'): string {
  const [a, b] = [parseInt(high, 16), parseInt(low, 16)]
  return [Math.floor(a / 256), a % 256, Math.floor(b / 256), b % 256].join('.')
}
