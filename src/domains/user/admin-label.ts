import { BadRequestException } from '@nestjs/common'

// Row 268: the one rule for naming an admin in an audit or history line. Their display name when they set one,
// else the spec 0036 rule (email, else username, else the id). Every answer that names an acting admin by a
// single label uses this, so the dashboard reads the same name everywhere.
export type AdminLabelSource = {
  id: string
  email: string | null
  username: string | null
  // Optional (`?`) so a caller that only has the login fields still compiles; it then gets the login.
  displayName?: string | null
}

export function adminLabel(user: AdminLabelSource): string {
  // `||` (not `??`): a name that is only spaces counts as not set.
  return user.displayName?.trim() || user.email || user.username || user.id
}

// The fields a query selects to name an admin with `adminLabel`, so every select stays the same.
export const ADMIN_LABEL_SELECT = { id: true, email: true, username: true, displayName: true } as const

// The admin's display name as an answer sends it beside a login field: null when not set (row 268).
export function displayNameOf(user: { displayName?: string | null } | null | undefined): string | null {
  return user?.displayName?.trim() || null
}

// Row 268: the longest display name an admin can set (the column is VARCHAR(60)).
export const ADMIN_DISPLAY_NAME_MAX = 60
// The refusal a person reads; its code is ADMIN_DISPLAY_NAME_LENGTH (src/localization/error-sentences.ts).
export const ADMIN_DISPLAY_NAME_LENGTH_MESSAGE = 'Write your name in 60 characters or fewer.'

// The display name as it is stored: spaces at both ends trimmed, an empty name stored as null (so the
// login shows again). A name longer than the limit is refused with the sentence above (400).
export function storedDisplayName(sent: string | null): string | null {
  const trimmed = (sent ?? '').trim()
  if (trimmed.length > ADMIN_DISPLAY_NAME_MAX) throw new BadRequestException(ADMIN_DISPLAY_NAME_LENGTH_MESSAGE)
  return trimmed === '' ? null : trimmed
}
