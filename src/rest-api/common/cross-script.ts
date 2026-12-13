import { Prisma } from '@prisma/types'

// Row 261: the rider search across scripts. A name can be stored in Greek ("Σοφία") and typed in
// Latin ("sofia"), or the other way round. Spec 0025's fold leaves each script as it is, so neither
// finds the other. This file turns folded text (lower case, no accents, every sigma as σ: the output
// of `foldSearchText`, and what the rider's folded search column holds) into a rough Latin "sound
// key", so both spellings of a name end up as the same letters:
//
//   "σοφια" → "sovia"      "sofia" → "sovia"
//   "χρηστος" → "hristos"  "christos" → "hristos"
//   "γιαννης" → "gianis"   "giannis" → "gianis"
//
// It is a search aid, not a transliteration standard: it only has to give both spellings of a common
// Greek name the same key. Some rare spellings still miss ("Yannis", "Demetrios").
//
// The rule is one ordered list of plain text replacements, then doubled letters made single. The
// same list builds the TypeScript function and the SQL expression the database runs on the folded
// search column, so the two cannot drift apart.

// Each pair is [from, to], applied in this order to the whole text. Order matters: the Greek pairs of
// two letters come before the single letters, and the Latin pairs of two letters before the single
// Latin letters they contain.
export const CROSS_SCRIPT_STEPS: ReadonlyArray<readonly [string, string]> = [
  // Greek letter pairs that sound as one.
  ['ου', 'u'],
  ['αυ', 'av'],
  ['ευ', 'ev'],
  ['μπ', 'b'],
  ['ντ', 'd'],
  ['γκ', 'g'],
  ['γγ', 'g'],
  // Greek letters, each to its usual Latin spelling.
  ['α', 'a'],
  ['β', 'v'],
  ['γ', 'g'],
  ['δ', 'd'],
  ['ε', 'e'],
  ['ζ', 'z'],
  ['η', 'i'],
  ['θ', 'th'],
  ['ι', 'i'],
  ['κ', 'k'],
  ['λ', 'l'],
  ['μ', 'm'],
  ['ν', 'n'],
  ['ξ', 'ks'],
  ['ο', 'o'],
  ['π', 'p'],
  ['ρ', 'r'],
  ['σ', 's'],
  ['τ', 't'],
  ['υ', 'i'],
  ['φ', 'f'],
  ['χ', 'h'],
  ['ψ', 'ps'],
  ['ω', 'o'],
  // Latin spellings of the same sounds, made one. These run on the Greek letters' output too, which
  // is what makes the two scripts meet.
  ['ou', 'u'],
  ['yi', 'gi'],
  ['ph', 'f'],
  ['ch', 'h'],
  ['kh', 'h'],
  ['ck', 'k'],
  ['mp', 'b'],
  ['nt', 'd'],
  ['gk', 'g'],
  ['ng', 'g'],
  ['ei', 'i'],
  ['x', 'ks'],
  ['c', 'k'],
  ['q', 'k'],
  ['w', 'o'],
  ['y', 'i'],
  ['f', 'v'],
]

// A run of the same Latin letter ("nn", "ss", "ll") becomes one, so "Ιωάννης" and "Ioanis" meet.
// Letters only: a phone's digits keep their repeats. The JavaScript and PostgreSQL patterns are the
// same rule; `\1` means "the letter just matched".
const DOUBLED_LETTER_JS = /([a-z])\1+/g
const DOUBLED_LETTER_SQL = '([a-z])\\1+'

// The key of folded text (run `foldSearchText` first). Pure, so a test can check each name.
export function crossScriptKey(folded: string): string {
  let key = folded
  for (const [from, to] of CROSS_SCRIPT_STEPS) key = key.split(from).join(to)
  return key.replace(DOUBLED_LETTER_JS, '$1')
}

// Row 261 review: what an admin types is often a name cut short, and a cut can fall inside a letter
// pair. "konstan" gives the key "konstan", but "Κωνσταντίνος" gives "konstadinos" (the "nt" became
// "d"), so the cut word finds nothing in the other script. These are the unfinished starts of every
// letter pair in the list above ("ν" of "ντ", "o" of "ou", "m" of "mp"), worked out from the list
// itself so a new pair is covered without another edit here.
const PAIR_STARTS: ReadonlySet<string> = (() => {
  const starts = new Set<string>()
  for (const [from] of CROSS_SCRIPT_STEPS) {
    for (let length = 1; length < from.length; length++) starts.add(from.slice(0, length))
  }
  return starts
})()

// The keys to look for when a person typed `folded` as a search word (run `foldSearchText` first).
// Always the word's own key; and when the word ends on the start of a letter pair, also the key of the
// word without that unfinished start ("konstan" → "konsta"), so a half typed pair still finds the
// name. A rider matches if their key holds any of these. The stored side keeps `crossScriptKey`
// (and its SQL twin below) unchanged, so the two sides stay the same rule.
export function crossScriptQueryKeys(folded: string): string[] {
  const keys = [crossScriptKey(folded)]
  for (const start of PAIR_STARTS) {
    if (folded.length <= start.length || !folded.endsWith(start)) continue
    const key = crossScriptKey(folded.slice(0, -start.length))
    if (!keys.includes(key)) keys.push(key)
  }
  return keys
}

// The same key worked out by the database, for a column or expression that already holds folded
// text (the rider's folded search column). PostgreSQL's `replace` is a plain text replacement, like
// `split().join()`, so nesting one per step in the same order gives the same result. Every value goes
// in as a query parameter. A test cannot run this SQL (none here touches a database); the build
// compared it with `crossScriptKey` on 35 names against PostgreSQL by hand.
export function crossScriptKeySql(folded: Prisma.Sql): Prisma.Sql {
  let expression = folded
  for (const [from, to] of CROSS_SCRIPT_STEPS) expression = Prisma.sql`replace(${expression}, ${from}, ${to})`
  return Prisma.sql`regexp_replace(${expression}, ${DOUBLED_LETTER_SQL}, '\\1', 'g')`
}
