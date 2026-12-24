import { BadRequestException } from '@nestjs/common'

// Row 268: the one rule for naming an admin in an audit or history line. The login is the spec 0036 rule (email,
// else username, else the id); when the admin set a display name it goes first, with the login after it in
// brackets: "Maria (maria@coop.gr)". The name alone is free text anyone can pick, so the login keeps every line
// tied to one account whatever the name becomes (review ruling, binding value 1). Every answer that names an
// acting admin by a single label, and every text stored with one (bill labels, event texts), uses this.
export type AdminLabelSource = {
  id: string
  email: string | null
  username: string | null
  // Optional (`?`) so a caller that only has the login fields still compiles; it then gets the login.
  displayName?: string | null
}

export function adminLabel(user: AdminLabelSource): string {
  // `||` (not `??`): an empty email or username counts as not set, so the next one is used.
  const login = user.email || user.username || user.id
  // `??`: the login is never empty here, so the answer is never null; this only satisfies the type.
  return withDisplayName(user, login) ?? login
}

// Greek alphabetical order by label, capitals or not, for `sort`.
export function byLabelInGreek(a: { label: string }, b: { label: string }): number {
  return a.label.localeCompare(b.label, 'el', { sensitivity: 'base' })
}

// The "Name (login)" shape for a place that picks its login its own way (the chat sender, spec 0034: username,
// else email). The login alone when no name is set; null when there is neither.
export function withDisplayName(user: { displayName?: string | null }, login: string | null): string | null {
  const name = displayNameOf(user)
  if (!name) return login
  // A template literal (backticks) puts values inside a text with `${...}`.
  return login ? `${name} (${login})` : name
}

// The fields a query selects to name an admin with `adminLabel`, so every select stays the same.
export const ADMIN_LABEL_SELECT = { id: true, email: true, username: true, displayName: true } as const

// The admin's display name as an answer sends it beside a login field: null when not set (row 268). A name that
// is only spaces counts as not set. Only admins can set a name (the route is admins only), so for a restaurant
// or a rider this is always null.
export function displayNameOf(user: { displayName?: string | null } | null | undefined): string | null {
  return user?.displayName?.trim() || null
}

// Row 268: the longest display name an admin can set (the column is VARCHAR(60)).
export const ADMIN_DISPLAY_NAME_MAX = 60
// The refusal a person reads; its code is ADMIN_DISPLAY_NAME_LENGTH (src/localization/error-sentences.ts).
export const ADMIN_DISPLAY_NAME_LENGTH_MESSAGE = 'Write your name in 60 characters or fewer.'

// The refusal when the body leaves `displayName` out: a typo in the field name must not clear the name with a
// 200 (review ruling). Its code is ADMIN_DISPLAY_NAME_MISSING (src/localization/error-sentences.ts).
export const ADMIN_DISPLAY_NAME_MISSING_MESSAGE = 'Send a name, or an empty one to clear it.'

// The display name as it is stored: line breaks and runs of spaces folded to one space (as row 263 does for a
// stop's reason), spaces at both ends trimmed, an empty name stored as null (so the login shows alone again).
// A name longer than the limit is refused with the sentence above (400).
export function storedDisplayName(sent: string | null): string | null {
  // `\s+` matches any run of spaces, tabs or line breaks; `g` replaces every run, not only the first.
  const trimmed = (sent ?? '').replace(/\s+/g, ' ').trim()
  if (trimmed.length > ADMIN_DISPLAY_NAME_MAX) throw new BadRequestException(ADMIN_DISPLAY_NAME_LENGTH_MESSAGE)
  return trimmed === '' ? null : trimmed
}
