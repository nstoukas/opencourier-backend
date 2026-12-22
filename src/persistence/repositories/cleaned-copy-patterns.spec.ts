// Shared pattern tables used by both cleaned-copy.repository.active.spec.ts (JavaScript RegExp) and
// cleaned-copy.repository.db.spec.ts (real Postgres ~* and ~ through countEmails and countMobiles).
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

export const GREEK_MOBILE_SHOULD_MATCH = [
  '6987654321',
  '+30 698 765 4321',
  '0030 6987654321',
  '30-698-765-4321',
  'call 698 7654321 now',
  '691-234-5678',
  '\u03876987654321',
]

export const GREEK_MOBILE_SHOULD_NOT_MATCH = [
  '2421012345',
  '5987654321',
  '16987654321',
  '69876543210',
  '698765432',
  'N-1042',
  '18/12/2026',
  '\u03866987654321',
  '6987654321\u0386',
]
