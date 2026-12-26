import { createHmac, randomBytes } from 'crypto'

// Spec 0116: the short codes of the cleaned copy (`Ref 1a2b3c4d`, `POLICY_1A2B3C4D`, `Admin 1a2b3c4d`). A code made from
// the text alone could be guessed: try every Greek mobile until one gives the same code. So a random secret is mixed in.
// It lives only in memory, for one run, and must never be saved, printed or sent to the database.

// Made once in each run, and gone when the run ends.
export function newSecret(): Buffer {
  return randomBytes(32)
}

// A type that allows only these three words.
export type CodeKind = 'Ref' | 'POLICY' | 'Admin'

// HMAC is a hash that also needs a secret: without it, nobody can check a guess. The kind is mixed in, so an admin's
// login typed as an order reference does not get the same characters as the admin's own code.
export function secretCode(kind: CodeKind, value: string, secret: Buffer): string {
  return createHmac('sha256', secret).update(`${kind}:${value}`, 'utf8').digest('hex').slice(0, 8)
}
