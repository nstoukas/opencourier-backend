// Shared pattern tables used by kept-text.active.spec.ts, cleaned-copy.repository.active.spec.ts (JavaScript RegExp)
// and cleaned-copy.repository.db.spec.ts (real Postgres ~* and ~ through countEmails and countMobiles).
// Ends in .spec.ts with no tests of its own so neither Jest config runs it directly.

export const EMAIL_SHOULD_MATCH = [
  'eleni@example.gr',
  'ELENI@EXAMPLE.GR',
  'ELENI.Papadaki+tips@mail.example.co.uk',
  'order for a.b-c_d@sub.example.com please',
]

export const EMAIL_SHOULD_NOT_MATCH = [
  'N-1042',
  'Iasonos 12, Volos 38221',
  'ring @ the door',
  '@example.gr',
  'someone@localhost',
  '+306912345678',
]

// Row 429: extra boundary and local-part cases that pin the lookbehind EMAIL_PATTERN to match the exact same texts
// as the older pattern `[a-z0-9._%+-]+@[a-z0-9.-]+[.][a-z]{2,}` (case-insensitive), in both JS and Postgres `~*`.
// Each allowed non-letter character before `@` appears immediately before `@` too, so dropping any one from the
// character class fails even when another character follows it elsewhere.
export const EMAIL_BOUNDARY_SHOULD_MATCH = [
  // At the start and the end of text (and after a space).
  'eleni@example.gr is the contact',
  'contact eleni@example.gr',
  // After brackets, colon, slash, a Greek letter, or a second `@`.
  '(eleni@example.gr)',
  '<eleni@example.gr>',
  '[eleni@example.gr]',
  'email:eleni@example.gr',
  'order/eleni@example.gr',
  'Μαρίαeleni@example.gr',
  '@eleni@example.gr',
  'foo@eleni@example.gr',
  'a@b@c.gr',
  // Dots, plus, percent, dash, underscore and digits before `@` (both inside and right before `@`).
  'user.name@example.gr',
  'user.@example.gr',
  'user+tag@example.gr',
  'user+@example.gr',
  'user%20@example.gr',
  'user%@example.gr',
  'user-name@example.gr',
  'user-@example.gr',
  'user_name@example.gr',
  'user_@example.gr',
  '0@example.gr',
  // Mixed and uppercase with punctuation.
  'User+Tag@Example.GR',
  'ORDER:USER@EXAMPLE.ORG',
]

export const EMAIL_BOUNDARY_SHOULD_NOT_MATCH = [
  '',
  'eleni@example.g',
  'eleni@example.12',
  'eleni@example.',
  'eleni @example.gr',
  'eleni@ example.gr',
  '@@example.gr',
  'μαρία@example.gr',
  'eleni@example.γρ',
  'eleni@my_domain.gr',
  '!@example.gr',
  '/@example.gr',
  ':@example.gr',
  '(@example.gr',
]

// Spec 0115 (AC-3): the seven ways found before this change, which must all stay found.
export const PREVIOUS_SEVEN_WAYS = [
  '6912345678',
  '691 2345678',
  '691 234 5678',
  '6912 345 678',
  '6912 345678',
  '69 12345678',
  '69 12 34 56 78',
]

// Spec 0115 (AC-1, AC-3): country code prefixes that may stand in front of a Greek mobile.
export const COUNTRY_CODE_PREFIXES = ['+30 ', '0030 ', '30 ', '+30']

// Spec 0115 (AC-1): every text of the spec's *Found* table. Every special space and dash is written as a \u escape.
export const SPEC_0115_FOUND = [
  // Spaces
  '694 123 45 67',
  '694 12 34 567',
  '694 12 345 67',
  '694 1234 567',
  '6941 23 45 67',
  '69412 34567',
  '69 4123 4567',
  '69 412 345 67',
  '694  123  4567',
  // Dashes and dots
  '694-123-45-67',
  '694.123.45.67',
  '694-123 45 67',
  '694-12-34-567',
  '694-1234-567',
  '69412-34567',
  '6941-23-45-67',
  '6941 23-45-67',
  '6912-12-31-99',
  // Brackets and slash
  '(694) 1234567',
  '(694)1234567',
  '(694) 123 4567',
  '(694) 1234 567',
  '(694) 12 345 67',
  '(694)  1234567',
  '+30 (694) 123 45 67',
  '694/1234567',
  '694/123-45-67',
  '(691) 234.5678',
  // Pasted: U+00A0 (NBSP), tab, U+2009 (thin space), U+202F (narrow NBSP), U+2010..U+2013 (hyphen to en dash)
  '694\u00a0123\u00a04567',
  '694\t123\t4567',
  '694\u2009123\u20094567',
  '694\u202f123\u202f4567',
  '694\u2010123\u20104567',
  '694\u2011123\u20114567',
  '694\u2012123\u20124567',
  '694\u2013123\u20134567',
  // Stuck to Greek (U+0386 is Ά)
  'Νίκος6941234567',
  '6941234567Νίκος',
  '\u03866912345678',
  // Accented Latin letter is not in A-Za-z, so Café6941234567 is found too
  'Caf\u00e96941234567',
  // Accepted wrong hits
  '6912 18 12 26',
  '69 18 12 2026',
  '6912 12 2026',
  '694 1 12 2026',
  '6941 2345 67 89',
  '69 18-12-26 10:30',
]

// Spec 0115 (AC-2): every text of the spec's *Not found* table. Special characters are written as escapes.
export const SPEC_0115_NOT_FOUND = [
  // An order number and a date
  '#6912 18/12/26',
  '6912 18-12-26',
  '6912 18.12.2026',
  '6912-18-12-26',
  '6912-26-12-18',
  '69 18-12-2026',
  '69-18-12-2026',
  '69-2026-12-18',
  '69 2026-12-18',
  '69-2026-1218',
  '694/1-12-2026',
  // Longer numbers
  '16912345678',
  '69123456789',
  '123456912345678123',
  '6941 2345 6789',
  // Web addresses
  'https://x.gr/img/694/1234567.jpg',
  '694/1234567/2',
  'https://x.gr/img/30694/1234567.jpg',
  'x.gr/img/+30694/1234567.jpg',
  'x.gr/img/0030 694/1234567.jpg',
  // Ids and words
  'ck6912345678ab',
  'tel6941234567',
  '694_123_4567',
  // Decimals and prices
  '39.6912345678',
  '69.12345678',
  '694.1234567',
  '69,50 100 200',
  // Too few digits
  '6912 382 21',
  '694 12:30',
  // Not usual, left out on purpose (line break, U+2014 em dash, U+2212 minus)
  '694, 1234567',
  '694 - 1234567',
  '694 / 1234567',
  '6941/234567',
  '69-4123-4567',
  '694\n1234567',
  '694\n123\n4567',
  '694\u2014123\u20144567',
  '694\u2212123\u22124567',
]

// Spec 0115 (AC-1, AC-2): the 4-2-2-2 date rule at its edges and in each order alone.
export const DATE_RULE_FOUND = [
  '6941-32-12-45',
  '6941-31-13-26',
  // Day 00 and month 00 are not valid dates (year 45 cannot be a day in the other order).
  '6941-00-12-45',
  '6941-18-00-45',
]
// Years 00 and 45 cannot be a day of a month, so these only read as a date in one order (day-first or year-first).
export const DATE_RULE_NOT_FOUND = [
  '6941-31-12-26',
  '6941-26-12-31',
  '6912-18-12-45',
  '6912 18-12-00',
  '6912-45-12-18',
  '6912 00-12-18',
  // Day 31 in one order only (year 45 cannot be a day), pinning 3[01] in both date orders.
  '6941-31-12-45',
  '6941-45-12-31',
]

// Spec 0115 (AC-1, AC-3): texts that each pin one line or character class of GREEK_MOBILE_PATTERN alone.
export const PATTERN_LINE_FOUND = [
  // One-gap 3, 7 with a dash (AC-3)
  '691-2345678',
  // One-gap 4, 6 with a dash (AC-3)
  '6912-345678',
  // One-gap 2, 8 with a dash (AC-3)
  '69-12345678',
  // Two-gap 4, 3, 3 with dashes (AC-3)
  '6912-345-678',
  // Two-gap 4, 3, 3 with dots (AC-3)
  '6912.345.678',
  // Three-gap 3, 2, 3, 2 with dashes
  '694-12-345-67',
  // 2, 2, 3 cut after a bracket (LAST_SEVEN)
  '(694) 12-34-567',
  // 0030 country code glued with no separator
  '00306941234567',
  // Any-split spaces way (2, 4, 4) with U+00A0 (NBSP)
  '69\u00a04123\u00a04567',
  // Any-split spaces way (2, 4, 4) with tab
  '69\t4123\t4567',
  // Any-split spaces way (2, 4, 4) with U+2009 (thin space)
  '69\u20094123\u20094567',
  // Any-split spaces way (2, 4, 4) with U+202F (narrow NBSP)
  '69\u202f4123\u202f4567',
  // Any-split spaces way after a bracket (2, 3, 2) with U+00A0 (NBSP)
  '(694)\u00a012\u00a0345\u00a067',
  // One-gap 3, 7 with U+2010 (hyphen) in SPACE_OR_DASH
  '694\u20101234567',
  // One-gap 3, 7 with U+2011 (non-breaking hyphen) in SPACE_OR_DASH
  '694\u20111234567',
  // One-gap 3, 7 with U+2012 (figure dash) in SPACE_OR_DASH
  '694\u20121234567',
  // One-gap 3, 7 with U+2013 (en dash) in SPACE_OR_DASH
  '694\u20131234567',
  // Slash way with glued +30 country code (no leading slash)
  '+30694/1234567',
  // Slash way with glued 30 country code (no leading slash)
  '30694/1234567',
  // Slash way with 0030 country code and space (no leading slash)
  '0030 694/1234567',
  // Two-gap 3, 3, 4 with a special space beside a dash, pinning each special space in SEPARATOR
  '694\u00a0123-4567',
  '694\t123-4567',
  '694\u2009123-4567',
  '694\u202f123-4567',
]

// Spec 0115 (AC-2): exclusions that pin signs kept out of SEPARATOR and SPACE_OR_DASH.
export const PATTERN_LINE_NOT_FOUND = [
  // Slash is not a general separator in SEPARATOR (only allowed right after the first three digits)
  '694/123/4567',
  // Comma with no space is not a separator (one gap pins SPACE_OR_DASH; two gaps pin SEPARATOR)
  '694,1234567',
  '694,123,4567',
]

// Spec 0115 (AC-7): short pieces repeated 100,000 times to verify neither JavaScript nor Postgres slows down.
// The first two repeat into a valid ten-digit match immediately; the last two never match and scan the whole text.
export const LONG_REPEATED_PIECES: readonly { piece: string; matches: boolean }[] = [
  { piece: '69 ', matches: true },
  { piece: '694-12-', matches: true },
  { piece: '6941-23-45-', matches: false },
  { piece: '69 4 1 2 3 4 5 6 ', matches: false },
]

export const GREEK_MOBILE_SHOULD_MATCH = [
  // Existing entries that must stay found (AC-3).
  '6987654321',
  '+30 698 765 4321',
  '0030 6987654321',
  '30-698-765-4321',
  'call 698 7654321 now',
  '691-234-5678',
  '\u03876987654321',
  // Moved from NOT_MATCH under spec 0115: a number touching an accented Greek capital (U+0386, U+0388, U+038F) is found.
  '\u03866987654321',
  '6987654321\u0386',
  '\u03886912345678',
  '6912345678\u038f',
  ...PREVIOUS_SEVEN_WAYS,
  ...SPEC_0115_FOUND,
  ...DATE_RULE_FOUND,
  ...PATTERN_LINE_FOUND,
]

export const GREEK_MOBILE_SHOULD_NOT_MATCH = [
  '2421012345',
  '5987654321',
  '16987654321',
  '69876543210',
  '698765432',
  'N-1042',
  '18/12/2026',
  // A number touching a Latin letter on either side stays not found.
  'a6987654321',
  'Z6987654321',
  '6987654321a',
  '6987654321Z',
  // One-gap dot splits stay not found (beside 69.12345678 and 694.1234567 in SPEC_0115_NOT_FOUND).
  '6941.234567',
  '69412.34567',
  ...SPEC_0115_NOT_FOUND,
  ...DATE_RULE_NOT_FOUND,
  ...PATTERN_LINE_NOT_FOUND,
]
