import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Prisma } from '@prisma/types'
import { PICKUP_ADDRESS_COLUMNS } from 'src/domains/privacy/cleaned-copy'
import { EMAIL_PATTERN, GREEK_MOBILE_PATTERN } from 'src/domains/privacy/kept-text'
import { PrismaService } from 'src/services/prisma/prisma.service'
import {
  EMAIL_SHOULD_MATCH,
  EMAIL_SHOULD_NOT_MATCH,
  GREEK_MOBILE_SHOULD_MATCH,
  GREEK_MOBILE_SHOULD_NOT_MATCH,
} from './cleaned-copy-patterns.spec'
import { CleanedCopyRepository, ColumnInfo, hasEmptyValue, isNumber } from './cleaned-copy.repository'

// Spec 0078 (AC-27) & spec 0080 (AC-8, AC-9): the checks of CleanedCopyRepository that need no database (guards on
// table/column names and types, JavaScript regex pattern tables, migration guards for searchFold, and empty-row
// fallbacks). Every raw SQL query itself runs on a real Postgres in cleaned-copy.repository.db.spec.ts.

interface Sent {
  sql: string
  values: unknown[]
}

// A stand in for PrismaService used by the non-database guards (no write sent on refusal, empty-row fallback,
// and reading the fold expression to compare with the migration file).
class RecordingPrisma {
  sent: Sent[] = []
  answers: unknown[] = []
  findManyArgs: unknown[] = []

  private record(first: TemplateStringsArray | Prisma.Sql, values: unknown[], whenNoAnswer: unknown): unknown {
    const query = Array.isArray(first) ? Prisma.sql(first as TemplateStringsArray, ...values) : (first as Prisma.Sql)
    const oneLine = query.text.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim()
    this.sent.push({ sql: oneLine, values: query.values })
    return this.answers.length > 0 ? this.answers.shift() : whenNoAnswer
  }

  $executeRaw = async (first: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => this.record(first, values, 0)
  $queryRaw = async (first: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => this.record(first, values, [])
  courier = {
    findMany: async (args: unknown) => {
      this.findManyArgs.push(args)
      return []
    },
  }

  get last(): Sent {
    const last = this.sent[this.sent.length - 1]
    if (!last) throw new Error('Nothing was sent')
    return last
  }
}

const column = (name: string, dataType: string, nullable: boolean, table = 'Thing'): ColumnInfo => ({
  table,
  column: name,
  dataType,
  nullable,
})

describe('CleanedCopyRepository, non-database guards (spec 0078, AC-27)', () => {
  let prisma: RecordingPrisma
  let repository: CleanedCopyRepository

  beforeEach(() => {
    prisma = new RecordingPrisma()
    repository = new CleanedCopyRepository(prisma as unknown as PrismaService)
  })

  describe('addresses', () => {
    test('the register lists at least one pickup address column to protect', () => {
      expect(PICKUP_ADDRESS_COLUMNS.length).toBeGreaterThan(0)
    })
  })

  describe('clear and identifier guards', () => {
    test('a column that cannot be null and has another type throws, and nothing is sent', async () => {
      await expect(repository.clear('Thing', [column('n', 'integer', false)], undefined)).rejects.toThrow('Thing.n')
      expect(prisma.sent).toEqual([])
    })

    test('a table or column name that is not a plain name is refused', async () => {
      await expect(
        repository.clear('Thing"; DROP TABLE "User', [column('a', 'text', true)], undefined)
      ).rejects.toThrow('Not a plain name')
      await expect(repository.deleteRows('x y')).rejects.toThrow('Not a plain name')
    })
  })

  describe('former riders', () => {
    test('only deactivated riders are listed', async () => {
      await repository.findFormerRiders()
      expect(prisma.findManyArgs[0]).toMatchObject({ where: { deactivatedAt: { not: null } } })
    })
  })

  describe('the email pattern in JavaScript', () => {
    const emailPattern = new RegExp(EMAIL_PATTERN, 'i')

    test.each(EMAIL_SHOULD_MATCH)('matches the ordinary address in "%s"', (text) =>
      expect(emailPattern.test(text)).toBe(true)
    )

    test.each(EMAIL_SHOULD_NOT_MATCH)('does not match the ordinary text "%s"', (text) =>
      expect(emailPattern.test(text)).toBe(false)
    )
  })

  describe('the Greek mobile pattern in JavaScript (clause D)', () => {
    const mobilePattern = new RegExp(GREEK_MOBILE_PATTERN)

    test.each(GREEK_MOBILE_SHOULD_MATCH)('matches the Greek mobile in "%s"', (text) =>
      expect(mobilePattern.test(text)).toBe(true)
    )

    test.each(GREEK_MOBILE_SHOULD_NOT_MATCH)('does not match "%s"', (text) =>
      expect(mobilePattern.test(text)).toBe(false)
    )
  })

  describe('the folded search copy', () => {
    test('answers null, and sends nothing, for a table whose fold it does not know', async () => {
      expect(await repository.countNotRefolded('Partner', 'searchFold')).toBeNull()
      expect(prisma.sent).toEqual([])
    })
  })

  describe('the folded search copy is the whole expression of its trigger', () => {
    // The copy is checked against the expression the database's triggers use (migration 20261103060000_add_search_fold).
    // If a later migration redefines a trigger function, the first test below fails until this code is changed too.
    const MIGRATIONS = join(__dirname, '../../../prisma/migrations')
    const FOLD_MIGRATION = '20261103060000_add_search_fold'
    const oneLine = (text: string) => text.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim()

    // What the trigger function writes into searchFold, written the way the repository writes a column (no NEW.).
    function triggerExpression(functionName: string): string {
      const migration = readFileSync(join(MIGRATIONS, FOLD_MIGRATION, 'migration.sql'), 'utf8')
      const match = new RegExp(
        `FUNCTION ${functionName}\\(\\)[\\s\\S]*?NEW\\."searchFold" := ([\\s\\S]*?);\\s*RETURN NEW`
      ).exec(migration)
      if (!match) throw new Error(`${functionName} is not in the migration`)
      return oneLine((match[1] ?? '').replace(/NEW\./g, ''))
    }

    async function expressionSent(table: string): Promise<string> {
      await repository.countNotRefolded(table, 'searchFold')
      const prefix = `SELECT COUNT(*)::int AS "count" FROM "${table}" WHERE "searchFold" IS DISTINCT FROM (`
      expect(prisma.last.sql.startsWith(prefix)).toBe(true)
      expect(prisma.last.sql.endsWith(')')).toBe(true)
      return prisma.last.sql.slice(prefix.length, -1)
    }

    test('no later migration redefines the fold functions or triggers', () => {
      const others = readdirSync(MIGRATIONS, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name !== FOLD_MIGRATION)
        .filter((entry) =>
          /(delivery|courier)_search_fold|oc_search_(fold|digits)/.test(
            readFileSync(join(MIGRATIONS, entry.name, 'migration.sql'), 'utf8')
          )
        )
        .map((entry) => entry.name)
      expect(others).toEqual([])
    })

    test('Delivery: every part of the trigger, in the same order', async () => {
      expect(await expressionSent('Delivery')).toBe(triggerExpression('delivery_search_fold'))
    })

    test('Courier: every part of the trigger, in the same order', async () => {
      expect(await expressionSent('Courier')).toBe(triggerExpression('courier_search_fold'))
    })
  })

  describe('the writes leave updatedAt alone (clause G)', () => {
    test("neither goes through Prisma's own update, which would move updatedAt", async () => {
      const updates = jest.fn()
      const withModels = { ...prisma, courier: { update: updates }, deliveryEvent: { update: updates } }
      const guarded = new CleanedCopyRepository(withModels as unknown as PrismaService)

      await guarded.renameRider('courier-1', 'Former rider 36aab3a6')
      await guarded.updateEventText('ev-1', { note: '', noteErased: true }, 'x')

      expect(updates).not.toHaveBeenCalled()
    })
  })

  describe('which columns can be emptied (clause E)', () => {
    const info = (dataType: string, nullable: boolean): ColumnInfo => ({ table: 'T', column: 'c', dataType, nullable })

    test.each([
      ['a nullable column of any type', info('integer', true), true],
      ['text that cannot be null', info('text', false), true],
      ['character varying that cannot be null', info('character varying', false), true],
      ['a list that cannot be null', info('ARRAY', false), true],
      ['a number that cannot be null', info('double precision', false), false],
      ['jsonb that cannot be null', info('jsonb', false), false],
      ['a date that cannot be null', info('timestamp without time zone', false), false],
    ])('%s', (_name, columnInfo, expected) => {
      expect(hasEmptyValue(columnInfo)).toBe(expected)
    })

    test('numbers are the ones rounded, not emptied', () => {
      expect(['double precision', 'real', 'numeric'].map((type) => isNumber(info(type, false)))).toEqual([
        true,
        true,
        true,
      ])
      expect(isNumber(info('text', false))).toBe(false)
      expect(isNumber(info('integer', false))).toBe(false)
    })
  })

  describe('allOrNothing and takeRunLock (spec 0116, AC-5, AC-8)', () => {
    test('allOrNothing opens a transaction with timeout of exactly 3600000 ms (one hour) and passes a repository bound to tx', async () => {
      const txPrisma = new RecordingPrisma()
      let receivedOptions: unknown
      const outer = Object.assign(prisma, {
        $transaction: async <T>(
          work: (tx: unknown) => Promise<T>,
          options?: { timeout?: number }
        ): Promise<T> => {
          receivedOptions = options
          return work(txPrisma)
        },
      })
      const repo = new CleanedCopyRepository(outer as unknown as PrismaService)

      const result = await repo.allOrNothing(async (innerRepo) => {
        expect(innerRepo).toBeInstanceOf(CleanedCopyRepository)
        expect(innerRepo).not.toBe(repo)
        await innerRepo.deleteRows('ChatMessage')
        return 'saved-report'
      })

      expect(result).toBe('saved-report')
      // Written as the literal 3600000 (not the exported constant), so changing the constant fails this test.
      expect(receivedOptions).toEqual({ timeout: 3600000 })
      // The inner repository used txPrisma, never the outer Prisma client.
      expect(txPrisma.sent).toHaveLength(1)
      expect(prisma.sent).toHaveLength(0)
    })

    test('takeRunLock answers false when Postgres returns no row, and true when it answers taken: true', async () => {
      prisma.answers = [[]]
      expect(await repository.takeRunLock()).toBe(false)

      prisma.answers = [[{ taken: true }]]
      expect(await repository.takeRunLock()).toBe(true)

      prisma.answers = [[{ taken: false }]]
      expect(await repository.takeRunLock()).toBe(false)
    })
  })

  describe('empty inputs and empty results', () => {
    test('findCustomers asks nothing when no source is given', async () => {
      expect(await repository.findCustomers([])).toEqual([])
      expect(prisma.sent).toEqual([])
    })

    test('a count answers 0 when the database sends no row', async () => {
      prisma.answers = [[]]
      expect(await repository.countRows('Thing')).toBe(0)
    })
  })
})
