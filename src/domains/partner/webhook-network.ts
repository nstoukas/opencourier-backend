// `promises as dnsPromises`: the same module twice, answering by callback (what Node wants below) and by promise.
import { lookup, promises as dnsPromises } from 'dns'
import * as http from 'http'
import * as https from 'https'
import { isIP, LookupFunction } from 'net'
import { isPublicIp } from './public-ip'

// Row 412: a restaurant's webhook address may not lead to the server itself or to its private network. The network
// checks live here. Which IP addresses are public is in public-ip.ts, and how an address must be written is in
// webhook-address.ts.

// A URL keeps an IPv6 address in brackets: "[::1]".
function withoutBrackets(hostname: string): string {
  return hostname.replace(/^\[|\]$/g, '')
}

// At save: whether the address leads, now, to anything that is not public. A name that does not resolve now is let
// through (the restaurant's server may not be up yet); each send checks again.
export async function leadsInside(address: string): Promise<boolean> {
  const host = withoutBrackets(new URL(address).hostname)
  if (isIP(host)) return !isPublicIp(host)
  try {
    const found = await dnsPromises.lookup(host, { all: true })
    return found.some((one) => !isPublicIp(one.address))
  } catch {
    return false
  }
}

// The code of the error a refused send ends with. Its message names no address, since it may reach a log.
export const NOT_PUBLIC_ERROR_CODE = 'ERR_WEBHOOK_NOT_PUBLIC'
function notPublicError(): NodeJS.ErrnoException {
  return Object.assign(new Error('The webhook address is not public'), { code: NOT_PUBLIC_ERROR_CODE })
}

// At send, for an address written as an IP: Node connects to one without ever asking `publicLookup` below.
export function refuseInnerIp(address: string): void {
  const host = withoutBrackets(new URL(address).hostname)
  if (isIP(host) && !isPublicIp(host)) throw notPublicError()
}

// At send, for a name: Node calls this to turn the name into IP addresses and connects to exactly what it answers, so
// a name cannot be public when checked and inner when used. One inner address among them refuses them all.
const publicLookup: LookupFunction = (hostname, options, callback) => {
  lookup(hostname, { ...options, all: true }, (error, found) => {
    if (error) return callback(error, [])
    const first = found[0]
    if (!first || found.some((one) => !isPublicIp(one.address))) return callback(notPublicError(), [])
    // Node asks for all the addresses, or for one address and its family (4 or 6).
    if (options.all) callback(null, found)
    else callback(null, first.address, first.family)
  })
}

// What a production post adds to its axios request. An agent opens the connections. These are the webhooks' own, and
// keepAlive false opens a new one each time: Node's shared agent could hand over a connection that other code opened
// to an inner server, without the check. `proxy: false`: through a proxy (HTTPS_PROXY) the proxy would look the name
// up, and the check would only see the proxy.
export const PUBLIC_ONLY_REQUEST = {
  httpAgent: new http.Agent({ keepAlive: false, lookup: publicLookup }),
  httpsAgent: new https.Agent({ keepAlive: false, lookup: publicLookup }),
  proxy: false,
} as const
