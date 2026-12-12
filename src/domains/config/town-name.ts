// Spec 0072 (AC-6): the town riders see as the drop off area when no neighbourhood is known ("Βόλος"). A
// representative types it in Greek on Instance configuration; readers in English get it in Latin letters.

// The longest town name saved. It reaches riders' lock screens, so it is kept short (the only control, since only
// admins can set it).
export const TOWN_NAME_MAX_LENGTH = 60

// Coded TOWN_NAME_TOO_LONG (error-sentences.ts), so the admin page can say it in the reader's language.
export const TOWN_NAME_TOO_LONG_MESSAGE = `The town name can be at most ${TOWN_NAME_MAX_LENGTH} characters.`

// The town name as it will be stored: trimmed, '' clears it. Null when it is too long, which the save refuses.
// Counted in characters as a person sees them (`[...text]`), so a Greek letter counts once.
// Row 236 review: a line break inside the name (a pasted "Βόλος\nΜαγνησίας"), with any spaces around it, becomes one
// space, so a lock screen line never breaks in two. The regular expression matches a run of line break characters
// (\r, \n and the two Unicode line and paragraph separators) and the blanks beside them.
export function normalizeTownName(typed: string): string | null {
  const trimmed = typed.replace(/\s*[\r\n\u2028\u2029]+\s*/g, ' ').trim()
  return [...trimmed].length > TOWN_NAME_MAX_LENGTH ? null : trimmed
}
