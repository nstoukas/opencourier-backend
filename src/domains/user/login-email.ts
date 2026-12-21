import * as errors from 'src/errors'
import { isUniqueConstraintError } from 'src/prisma.util'

// What the check below needs of the user service: one method, so a test can hand in a small stand in.
interface EmailLookup {
  findUserWithEmailIgnoringCase(email: string): Promise<unknown>
}

// A new login email an admin typed for a rider or a restaurant, ready to save: trimmed, lower cased, and no other login's
// in any spelling (409). Null when none was given.
export async function freeLoginEmail(users: EmailLookup, email: string | null | undefined): Promise<string | null> {
  const newEmail = typeof email === 'string' && email.trim() !== '' ? email.trim().toLowerCase() : null
  if (newEmail && (await users.findUserWithEmailIgnoringCase(newEmail))) throw new errors.CourierEmailTakenException()
  return newEmail
}

// Two admins giving the same email at once both pass the check above; the unique index in the database stops the second.
// True for that error, so it is answered in the same words.
export function isEmailTakenError(error: unknown): boolean {
  if (!(error instanceof Error) || !isUniqueConstraintError(error)) return false
  return String((error as { meta?: { target?: unknown } }).meta?.target ?? '').includes('email')
}
