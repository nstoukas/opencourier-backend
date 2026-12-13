import { Prisma } from '@prisma/types'
import {
  CROSS_SCRIPT_STEPS,
  crossScriptKey,
  crossScriptKeySql,
  crossScriptQueryKeys,
} from './cross-script'
import { foldSearchText } from './search-fold'

// Row 261: rider search matches across Greek and Latin scripts.
// `crossScriptKey` turns folded text into a rough Latin sound key; `crossScriptQueryKeys` also tolerates
// a search cut inside a letter pair (R1); `crossScriptKeySql` builds the matching PostgreSQL expression (R2).

// A small recursive evaluator for the PostgreSQL expression built by `crossScriptKeySql`, so tests can
// verify that the SQL expression and `crossScriptKey` agree without connecting to a database (R2).
// Supports: `?` and `$1..$n` parameter placeholders, single-quoted SQL string literals,
// `replace(text, from, to)` (plain text replacement), and `regexp_replace(text, pattern, replacement, flags)`.
function evaluateCrossScriptSql(query: Prisma.Sql): string {
  const sql = query.sql
  const values = query.values
  let pos = 0
  let nextQuestionIndex = 0

  function skipSpaces(): void {
    while (pos < sql.length && /\s/.test(sql[pos]!)) pos++
  }

  function expectChar(expected: string): void {
    skipSpaces()
    if (sql[pos] !== expected) {
      throw new Error(`Expected '${expected}' at offset ${pos}, got '${sql.slice(pos, pos + 20)}'`)
    }
    pos++
  }

  function readStringLiteral(): string {
    expectChar("'")
    let out = ''
    while (pos < sql.length) {
      const ch = sql[pos]!
      if (ch === "'") {
        // PostgreSQL escapes a single quote inside a string literal by doubling it ('').
        if (sql[pos + 1] === "'") {
          out += "'"
          pos += 2
          continue
        }
        pos++
        return out
      }
      out += ch
      pos++
    }
    throw new Error('Unterminated SQL string literal')
  }

  function readIdentifier(): string {
    skipSpaces()
    const start = pos
    while (pos < sql.length && /[a-zA-Z0-9_]/.test(sql[pos]!)) pos++
    return sql.slice(start, pos)
  }

  function readArgs(expectedCount: number): string[] {
    expectChar('(')
    const args: string[] = []
    for (let i = 0; i < expectedCount; i++) {
      if (i > 0) expectChar(',')
      args.push(parseExpr())
    }
    expectChar(')')
    return args
  }

  function parseExpr(): string {
    skipSpaces()
    const ch = sql[pos]

    if (ch === '?') {
      pos++
      if (nextQuestionIndex >= values.length) {
        throw new Error(`Missing value for placeholder #${nextQuestionIndex}`)
      }
      const value = values[nextQuestionIndex++]
      if (typeof value !== 'string') {
        throw new Error(`Expected string parameter at #${nextQuestionIndex - 1}, got ${typeof value}`)
      }
      return value
    }

    if (ch === '$') {
      pos++
      const start = pos
      while (pos < sql.length && /[0-9]/.test(sql[pos]!)) pos++
      const index = Number(sql.slice(start, pos)) - 1
      if (!Number.isInteger(index) || index < 0 || index >= values.length) {
        throw new Error(`Invalid positional parameter $${index + 1}`)
      }
      const value = values[index]
      if (typeof value !== 'string') {
        throw new Error(`Expected string parameter at $${index + 1}, got ${typeof value}`)
      }
      return value
    }

    if (ch === "'") {
      return readStringLiteral()
    }

    const fnName = readIdentifier().toLowerCase()
    if (fnName === 'replace') {
      const [input, from, to] = readArgs(3)
      // PostgreSQL replace(a, from, to) replaces every occurrence of `from` as plain text (not regex).
      return input!.split(from!).join(to!)
    }

    if (fnName === 'regexp_replace') {
      const [input, pattern, replacement, flags] = readArgs(4)
      if (flags !== 'g' && flags !== '') {
        throw new Error(`Unsupported regexp_replace flags: '${flags}'`)
      }
      // PostgreSQL backreferences (\1..\9) correspond to JavaScript ($1..$9).
      const jsReplacement = replacement!.replace(/\\([1-9])/g, '$$$1')
      return input!.replace(new RegExp(pattern!, flags), jsReplacement)
    }

    throw new Error(`Unexpected SQL token '${fnName}' at offset ${pos}`)
  }

  const result = parseExpr()
  skipSpaces()
  if (pos !== sql.length) {
    throw new Error(`Unexpected trailing SQL at offset ${pos}: '${sql.slice(pos)}'`)
  }
  if (nextQuestionIndex > 0 && nextQuestionIndex !== values.length) {
    throw new Error(`Unconsumed SQL values: used ${nextQuestionIndex} of ${values.length}`)
  }
  return result
}

describe('cross-script (row 261)', () => {
  describe('crossScriptKey — Done when clause 1 ("a Greek or Latin spelling finds the other")', () => {
    // Each pair of spellings (folded first, as the search pipeline does) must give the same key.
    test.each([
      ['σοφία', 'Sofia'],
      ['Σοφία', 'sofia'],
      ['χρηστος', 'christos'],
      ['Χρήστος', 'Christos'],
      ['γιαννης', 'giannis'],
      ['Γιάννης', 'Giannis'],
      ['Γιάννης', 'Gianis'],
      ['αντωνης', 'antonis'],
      ['Αντώνης', 'Antonis'],
      ['φιλιππος', 'philippos'],
      ['Φίλιππος', 'Philippos'],
      ['Φίλιππος', 'Filippos'],
      ['κωνσταντινος', 'konstantinos'],
      ['Κωνσταντίνος', 'Konstantinos'],
      ['Κωνσταντίνος', 'Constantinos'],
      ['ιωαννης', 'ioanis'],
      ['Ιωάννης', 'Ioanis'],
      ['Ιωάννης', 'Ioannis'],
      ['Παπαδόπουλος', 'Papadopoulos'],
      ['Ευθύμιος', 'Efthymios'],
      ['Ευαγγελία', 'Evaggelia'],
      ['Ευαγγελία', 'Evangelia'],
      ['Αγγελική', 'Angeliki'],
      ['Αγγελική', 'Aggeliki'],
      ['Μπάμπης', 'Babis'],
      ['Μπάμπης', 'Mpampis'],
      ['Αλεξίου', 'Alexiou'],
      ['Μιχάλης', 'Michalis'],
      ['Αυγερινός', 'Avgerinos'],
      ['Ανθή', 'Anthi'],
      ['Ψαράς', 'Psaras'],
    ])('"%s" and "%s" produce the same cross-script key', (greek, latin) => {
      const greekKey = crossScriptKey(foldSearchText(greek))
      const latinKey = crossScriptKey(foldSearchText(latin))
      expect(greekKey).toBe(latinKey)
      expect(greekKey.length).toBeGreaterThan(0)
    })

    test('distinct names do not collapse to the same key', () => {
      expect(crossScriptKey(foldSearchText('Σοφία'))).not.toBe(crossScriptKey(foldSearchText('Νίκος')))
      expect(crossScriptKey(foldSearchText('Χρήστος'))).not.toBe(crossScriptKey(foldSearchText('Αντώνης')))
    })

    test('Greek digraphs are replaced before single letters (ου -> u, αυ -> av, ευ -> ev)', () => {
      // If `ο` ran before `ου`, `παπαδοπουλοσ` would turn `ου` into `oi` instead of `u`.
      expect(crossScriptKey('παπαδοπουλοσ')).toBe('papadopulos')
      expect(crossScriptKey('παπαδοπουλοσ')).toBe(crossScriptKey('papadopoulos'))
      expect(crossScriptKey('αυ')).toBe('av')
      expect(crossScriptKey('ευ')).toBe('ev')
    })

    test('digits keep their repeats while doubled Latin letters collapse to one', () => {
      expect(crossScriptKey('6900112233')).toBe('6900112233')
      expect(crossScriptKey('+302421010009')).toBe('+302421010009')
      expect(crossScriptKey('aabbcc112200')).toBe('abk112200')
    })

    test('empty string produces empty string', () => {
      expect(crossScriptKey('')).toBe('')
    })
  })

  describe('crossScriptQueryKeys — Ruling R1 (search cut inside a letter pair)', () => {
    // For every reviewer cut point, at least one key returned by crossScriptQueryKeys must appear
    // inside the other script's whole name key.
    test.each([
      ['konstan', 'Κωνσταντίνος'],
      ['konstan', 'Konstantinos'],
      ['κωνσταν', 'Konstantinos'],
      ['κωνσταν', 'Κωνσταντίνος'],
      ['papadopo', 'Παπαδόπουλος'],
      ['evan', 'Ευαγγελία'],
      ['alexio', 'Αλεξίου'],
      ['an', 'Αντώνης'],
      ['an', 'Αγγελική'],
      ['μπαμ', 'Babis'],
      ['mic', 'Μιχάλης'],
    ])('cut query "%s" has at least one key contained in "%s"', (cutQuery, fullName) => {
      const foldedQuery = foldSearchText(cutQuery)
      const queryKeys = crossScriptQueryKeys(foldedQuery)
      const fullKey = crossScriptKey(foldSearchText(fullName))

      expect(queryKeys.some((key) => fullKey.includes(key))).toBe(true)
      // Also confirm this cut genuinely needed the extra key (the own key alone misses the other script).
      expect(queryKeys.length).toBeGreaterThan(1)
    })

    test('the word’s own crossScriptKey is always the first key', () => {
      for (const word of ['konstan', 'κωνσταν', 'papadopo', 'sofia', 'σοφια', 'μπαμ', 'mic', '6900112233']) {
        const folded = foldSearchText(word)
        const keys = crossScriptQueryKeys(folded)
        expect(keys[0]).toBe(crossScriptKey(folded))
      }
    })

    test('a word that does not end on a pair start returns exactly one key', () => {
      // None of 'a', 's', 'σ', 't', 'r', 'd', 'b', 'ι', 'η' starts a multi-letter step in CROSS_SCRIPT_STEPS.
      for (const word of ['sofia', 'nikos', 'babis', 'νικοσ', 'χρηστοσ', 'γιαννησ', '6900112233']) {
        const keys = crossScriptQueryKeys(word)
        expect(keys).toEqual([crossScriptKey(word)])
      }
    })

    test('a single-letter word on a pair start stays one key and never emits an empty key', () => {
      for (const letter of ['c', 'n', 'o', 'm', 'ν', 'ο', 'μ']) {
        const keys = crossScriptQueryKeys(letter)
        expect(keys).toEqual([crossScriptKey(letter)])
        expect(keys).not.toContain('')
      }
    })

    test('does not return duplicate keys when dropping a trailing pair start gives the same key', () => {
      // 'gg' -> key 'g'; dropping trailing 'g' gives 'g' -> key 'g' (deduplicated).
      expect(crossScriptQueryKeys('gg')).toEqual(['g'])
    })

    test('empty string returns [""]', () => {
      expect(crossScriptQueryKeys('')).toEqual([''])
    })
  })

  describe('crossScriptKeySql — Ruling R2 (SQL shape and agreement with TypeScript)', () => {
    test('SQL shape: one replace( per step, values in step order then doubled-letter regex, ends in regexp_replace', () => {
      const built = crossScriptKeySql(Prisma.sql`"searchFold"`)

      // Exactly one `replace(` per entry of CROSS_SCRIPT_STEPS.
      const replaceMatches = built.sql.match(/replace\(/g) ?? []
      // Note: `regexp_replace(` also ends with `replace(`, so count plain `replace(` separately.
      const plainReplaceMatches = built.sql.match(/(?<![a-z_])replace\(/g) ?? []
      expect(plainReplaceMatches).toHaveLength(CROSS_SCRIPT_STEPS.length)
      expect(replaceMatches).toHaveLength(CROSS_SCRIPT_STEPS.length + 1)

      // Values are every [from, to] pair in CROSS_SCRIPT_STEPS order, followed by the doubled-letter regex.
      const expectedStepValues = CROSS_SCRIPT_STEPS.flatMap(([from, to]) => [from, to])
      expect(built.values).toHaveLength(expectedStepValues.length + 1)
      expect(built.values.slice(0, expectedStepValues.length)).toEqual(expectedStepValues)
      expect(built.values[expectedStepValues.length]).toBe('([a-z])\\1+')

      // Outer call is regexp_replace(..., ?, '\1', 'g').
      expect(built.sql.startsWith('regexp_replace(')).toBe(true)
      expect(built.sql.endsWith(", ?, '\\1', 'g')")).toBe(true)
      expect(built.sql).toContain('"searchFold"')
    })

    test('evaluated SQL expression agrees with crossScriptKey on folded Greek, Latin and phone strings', () => {
      const foldedNames = [
        // The Done when pairs (Greek + Latin)
        'σοφια',
        'sofia',
        'χρηστοσ',
        'christos',
        'γιαννησ',
        'giannis',
        'αντωνησ',
        'antonis',
        'φιλιπποσ',
        'philippos',
        'κωνσταντινοσ',
        'konstantinos',
        'constantinos',
        'ιωαννησ',
        'ioanis',
        'ioannis',
        // Doubled letters and digraphs across both scripts
        'αγγελικη',
        'aggeliki',
        'angeliki',
        'παπαδοπουλοσ',
        'papadopoulos',
        'ευαγγελια',
        'evangelia',
        'αλεξιου',
        'alexiou',
        'μπαμπησ',
        'babis',
        'ευθυμιοσ',
        'efthymios',
        'μιχαλησ',
        'michalis',
        // Phone numbers with repeated digits (must stay intact)
        '6900112233',
        '+302421010009',
      ]

      expect(foldedNames.length).toBeGreaterThanOrEqual(20)

      for (const name of foldedNames) {
        const sqlQuery = crossScriptKeySql(Prisma.sql`${name}`)
        const sqlResult = evaluateCrossScriptSql(sqlQuery)
        const tsResult = crossScriptKey(name)
        expect(sqlResult).toBe(tsResult)
      }
    })
  })
})
