import { decode } from 'jsonwebtoken'

// Spec 0117: a rider's tokens carry `loginId`, the id of their `CourierLogin` row. Tokens of restaurants and of the
// dashboard, and riders' tokens from before spec 0117, have none.
export function loginIdOf(payload: unknown): string | null {
  const loginId = (payload as { loginId?: unknown } | null)?.loginId
  return typeof loginId === 'string' && loginId !== '' ? loginId : null
}

// The same, straight from a token. `decode` only reads and checks no signature, so call this only on a token that was
// verified just before.
export function loginIdOfVerifiedToken(token: string): string | null {
  return loginIdOf(decode(token))
}

// Whether a request goes to the riders' API, whose tokens must name a sign in. Capitals count the same, because Express
// routes them the same. Not tied to the start: a client may send the whole address ("GET http://host/api/courier/…").
export function isRiderRoute(originalUrl: string): boolean {
  return /^[^?]*\/api\/courier\//i.test(originalUrl)
}
