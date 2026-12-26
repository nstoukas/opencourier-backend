import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'

// Spec 0080 (AC-10): the raw SQL no test has ever run on a real Postgres, in one list that may only get shorter.
//
// Did this test fail because of your change? Then:
//  - You added or removed a raw call: change `calls` in the file's line. A new call needs a test beside it, in
//    `<same name>.db.spec.ts` (run by `yarn test:db`), and never raises `untested`.
//  - You wrote such a test for an old call: lower that file's `untested`, and UNTESTED_IN_ALL with it.
//  - A new file with raw SQL gets a line of its own. A file with none left loses its line.
//
// Limit (row 304): this list counts calls, not queries. A new query sent through an existing call (a helper such as
// `count()` in `cleaned-copy.repository.ts`, or a new `Prisma.sql` piece) changes no number here and still needs its
// own database test.

interface RawSql {
  // Raw calls in the file.
  calls: number
  // How many of them no database test runs yet.
  untested: number
}

// Every `untested` below, added up. It may only go down.
const UNTESTED_IN_ALL = 45

const RAW_SQL: Record<string, RawSql> = {
  'persistence/repositories/case-text-erasure.repository.ts': { calls: 3, untested: 3 },
  'persistence/repositories/chat.repository.ts': { calls: 4, untested: 3 },
  'persistence/repositories/cleaned-copy.repository.ts': { calls: 16, untested: 0 },
  'persistence/repositories/courier-account.repository.ts': { calls: 4, untested: 3 },
  'persistence/repositories/courier.repository.ts': { calls: 17, untested: 0 },
  'persistence/repositories/customer-erasure.repository.ts': { calls: 3, untested: 0 },
  'persistence/repositories/dashboard-login.repository.ts': { calls: 1, untested: 0 },
  'persistence/repositories/data-request.repository.ts': { calls: 3, untested: 3 },
  'persistence/repositories/data-subject.repository.ts': { calls: 6, untested: 6 },
  'persistence/repositories/delivery.repository.ts': { calls: 9, untested: 5 },
  'persistence/repositories/dispatch-board.repository.ts': { calls: 1, untested: 1 },
  'persistence/repositories/dispatch-stop.repository.ts': { calls: 1, untested: 1 },
  'persistence/repositories/former-people-erasure.repository.ts': { calls: 4, untested: 4 },
  'persistence/repositories/location-note.repository.ts': { calls: 1, untested: 1 },
  'persistence/repositories/location.repository.ts': { calls: 2, untested: 0 },
  'persistence/repositories/old-records-erasure.repository.ts': { calls: 2, untested: 2 },
  'persistence/repositories/partner-availability-change.repository.ts': { calls: 1, untested: 1 },
  'persistence/repositories/partner-charge.repository.ts': { calls: 1, untested: 0 },
  'persistence/repositories/partner-webhook-message.repository.ts': { calls: 3, untested: 0 },
  'persistence/repositories/partner.repository.ts': { calls: 1, untested: 0 },
  'persistence/repositories/saved-customer.repository.ts': { calls: 5, untested: 0 },
  'persistence/repositories/shift-booking.repository.ts': { calls: 2, untested: 2 },
  'persistence/repositories/sos-incident.repository.ts': { calls: 3, untested: 3 },
  'persistence/repositories/time-worked.repository.ts': { calls: 1, untested: 1 },
  'persistence/repositories/unused-quote-erasure.repository.ts': { calls: 3, untested: 3 },
  'persistence/repositories/user.repository.ts': { calls: 1, untested: 0 },
  'persistence/repositories/weather-supplement.repository.ts': { calls: 1, untested: 0 },
  'persistence/settings-lock.ts': { calls: 1, untested: 1 },
  'rest-api/health/health.service.ts': { calls: 1, untested: 1 },
  'services/prisma/utc-prisma-client.ts': { calls: 1, untested: 0 },
  'services/split-request/split-request.service.ts': { calls: 1, untested: 1 },
}

const SRC = path.resolve(__dirname, '..')
const RAW_NAMES = new Set(['$queryRaw', '$queryRawUnsafe', '$executeRaw', '$executeRawUnsafe'])

// How often a source text uses one of the raw names. Read as code by TypeScript's own parser, so a comment about
// `$queryRaw` counts for nothing. `prisma['$queryRaw']` holds the name as a text, so texts count too.
function rawCallsIn(text: string): number {
  const visit = (node: ts.Node): number => {
    let count = (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && RAW_NAMES.has(node.text) ? 1 : 0
    ts.forEachChild(node, (child) => {
      count += visit(child)
    })
    return count
  }
  return visit(ts.createSourceFile('source.ts', text, ts.ScriptTarget.ES2020))
}

// Every source file, as a path under src/ with forward slashes. The seeds run by hand on dev, so they are left out.
function sourceFiles(dir = SRC): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return full === path.join(SRC, 'db-seeds') ? [] : sourceFiles(full)
    return /\.ts$/.test(entry.name) && !entry.name.endsWith('.spec.ts')
      ? [path.relative(SRC, full).split(path.sep).join('/')]
      : []
  })
}

// What is wrong with the list, one sentence each, so a failure says what to do. Empty means it is true.
function problems(list: Record<string, RawSql>, callsIn: Map<string, number>, hasTest: (file: string) => boolean) {
  const found: string[] = []
  for (const [file, calls] of callsIn) {
    if (!list[file]) found.push(`${file} has ${calls} raw calls and is not on the list`)
  }
  for (const [file, line] of Object.entries(list)) {
    found.push(...callProblems(file, line.calls, callsIn.get(file) ?? 0))
    found.push(...untestedProblems(file, line, hasTest(file)))
  }
  return found
}

function callProblems(file: string, listed: number, real: number): string[] {
  if (real === 0) return [`${file} has no raw call: take it off the list`]
  return real === listed ? [] : [`${file} has ${real} raw calls, the list says ${listed}`]
}

function untestedProblems(file: string, { calls, untested }: RawSql, hasTest: boolean): string[] {
  if (!hasTest) return untested === calls ? [] : [`${file} has no .db.spec.ts beside it, so all are untested`]
  return untested >= 0 && untested < calls ? [] : [`${file} has a .db.spec.ts, so fewer than all are untested`]
}

function hasDatabaseTest(file: string): boolean {
  return fs.existsSync(path.join(SRC, file.replace(/\.ts$/, '.db.spec.ts')))
}

describe('raw SQL with no test on a real Postgres (spec 0080, AC-10)', () => {
  test('the list is true', () => {
    const callsIn = new Map(
      sourceFiles()
        .map((file): [string, number] => [file, rawCallsIn(fs.readFileSync(path.join(SRC, file), 'utf8'))])
        .filter(([, calls]) => calls > 0)
    )
    expect(problems(RAW_SQL, callsIn, hasDatabaseTest)).toEqual([])
  })

  test('the sum is the debt in one number, and it may only go down', () => {
    const sum = Object.values(RAW_SQL).reduce((total, { untested }) => total + untested, 0)
    expect(sum).toBe(UNTESTED_IN_ALL)
  })
})

// The guard's own test: a guard that finds nothing anywhere would pass too.
describe('what the guard catches', () => {
  test('counts every way to make a raw call, and no comment', () => {
    expect(
      rawCallsIn(`
        // this.prisma.$queryRaw in a comment
        /* $executeRaw too */
        await this.prisma.$queryRaw<Row[]>\`SELECT 1\`
        await tx.$executeRaw(sql)
        await prisma.$queryRawUnsafe('SELECT 1')
        await prisma['$executeRawUnsafe']('SELECT 1')
        const { $queryRaw } = prisma
      `)
    ).toBe(5)
  })

  const untestedFile = { 'a.ts': { calls: 2, untested: 2 } }
  const testedFile = { 'a.ts': { calls: 2, untested: 0 } }

  test.each([
    ['nothing, when the list is true', untestedFile, { 'a.ts': 2 }, false, 0],
    ['nothing, when every call is tested', testedFile, { 'a.ts': 2 }, true, 0],
    ['a new file', untestedFile, { 'a.ts': 2, 'b.ts': 1 }, false, 1],
    ['a file with no raw call left', untestedFile, {}, false, 1],
    ['a call added', untestedFile, { 'a.ts': 3 }, false, 1],
    ['a file said to be tested with no test beside it', testedFile, { 'a.ts': 2 }, false, 1],
    ['a database test that covers none of the calls', untestedFile, { 'a.ts': 2 }, true, 1],
  ])('finds %s', (_what, list, calls, hasTest, count) => {
    expect(problems(list, new Map(Object.entries(calls)), () => hasTest)).toHaveLength(count)
  })
})
