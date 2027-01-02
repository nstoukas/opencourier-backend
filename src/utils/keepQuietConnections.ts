import type { Server } from 'http'

// How long the server keeps a connection open after its last request.
// The phone keeps connections to use them again, and only checks one that has been quiet for 10 seconds or more.
// Node closes a quiet connection after about 5, so between the two the phone sent on a closed one: a complaint with a
// photo failed with "no connection", because a photo cannot be sent a second time by itself (row 448).
// So this must stay well above 10 seconds. Behind a host's proxy it is the proxy that talks to the phone: then this
// must be longer than the proxy's own quiet time, or the same fault moves between the proxy and us (row 45).
export const QUIET_CONNECTION_MS = 65_000

export function keepQuietConnections(server: Server): void {
  server.keepAliveTimeout = QUIET_CONNECTION_MS
}
