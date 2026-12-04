import { ExecutionContext } from '@nestjs/common'
import { ThrottlerOptions } from '@nestjs/throttler'
import { AUTH_ROUTE_THROTTLE, REQUEST_LIMIT } from 'src/constants'
import { AuthedRequest } from 'src/core/models/AuthedRequest'

// Spec 0065 (row 206): what a request limit counts. Every key carries its kind (`user:`, `ip:`, `account:`), so a user id
// can never be mistaken for an address. The limit numbers live in src/constants.ts.

// The metadata key `@CountByAccount()` sets on the seven public sign in and reset routes.
export const COUNT_BY_ACCOUNT = 'count-by-account'

// The name of the second count, the one per account (the first is the throttler library's `default`).
export const ACCOUNT_THROTTLER = 'account'

// The caller's address. With `trust proxy` set (main.ts, TRUST_PROXY), Express has already taken it from
// X-Forwarded-For, believing only trusted hops; otherwise it is the socket's own address.
export const addressOf = (req: AuthedRequest): string => req.ip || req.socket.remoteAddress || 'unknown'

// The throttler library hands a tracker the request as a plain object (`Record<string, unknown>`, "an object with any
// keys"), so the trackers take that and read it as the request it is.
// `as unknown as` tells TypeScript to read the plain object as the request type, which is what it is at run time.
const asRequest = (req: Record<string, unknown>): AuthedRequest => req as unknown as AuthedRequest

export const addressTracker = (req: Record<string, unknown>): string => `ip:${addressOf(asRequest(req))}`

// The ordinary count: the signed in user (AuthMiddleware set `currentUser` before any guard, from a bearer, a refresh
// token or an API key), else the caller's address. A request with an expired or unknown credential never gets here:
// the middleware answers 401 first.
export const userOrAddressTracker = (req: Record<string, unknown>): string => {
  const user = asRequest(req).currentUser
  return user?.id ? `user:${user.id}` : addressTracker(req)
}

// The account a sign in or reset names: its `email`, trimmed and lower case, or null when there is none to count.
export const accountEmail = (body: unknown): string | null => {
  if (!body || typeof body !== 'object') return null
  const email = (body as { email?: unknown }).email
  if (typeof email !== 'string') return null
  const key = email.trim().toLowerCase()
  return key === '' ? null : key
}

// The second count: that account from that address, so a caller elsewhere can never use up the account's own count.
export const accountTracker = (req: Record<string, unknown>): string =>
  `account:${accountEmail(asRequest(req).body)}|${addressOf(asRequest(req))}`

// The account count runs only on routes marked with `@CountByAccount()` and only when the body names an email.
export const skipAccountCount = (context: ExecutionContext): boolean => {
  if (Reflect.getMetadata(COUNT_BY_ACCOUNT, context.getHandler()) !== true) return true
  const req = context.switchToHttp().getRequest<AuthedRequest>()
  return accountEmail(req.body) === null
}

// The two counts, as the app registers them (app.module.ts) and the tests read them (row 206 review: one list, so a
// test cannot pass against a copy). Listed in this order with the same ttl, so the throttler library, which sorts by
// ttl, checks the address first; keep both ttls equal.
export const REQUEST_LIMIT_THROTTLERS: ThrottlerOptions[] = [
  { name: 'default', ...REQUEST_LIMIT },
  {
    name: ACCOUNT_THROTTLER,
    ...AUTH_ROUTE_THROTTLE.account,
    getTracker: accountTracker,
    skipIf: skipAccountCount,
  },
]
