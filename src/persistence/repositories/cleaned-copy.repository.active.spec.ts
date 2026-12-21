import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { Prisma } from '@prisma/types'
import { ADMIN_CODE_PATTERN, PICKUP_ADDRESS_COLUMNS } from 'src/domains/privacy/cleaned-copy'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { EMAIL_PATTERN, GREEK_MOBILE_PATTERN } from 'src/domains/privacy/kept-text'
import { CleanedCopyRepository, ColumnInfo, hasEmptyValue, isNumber } from './cleaned-copy.repository'

// Spec 0078 (row 46 slice 5), AC-27: the SQL of the cleaned copy. No test here reaches Postgres, so none of them proves
// that a statement RUNS: that was proven once on a throwaway copy of the database (verify.md, slice 5). What these
// pin is what each statement says, so that a clause taken out (the pickup exclusion, the COALESCE, one event
// condition) fails a test instead of passing unnoticed. They read the rendered SQL text and its values.

interface Sent {
  sql: string
  values: unknown[]
}

// A stand in for PrismaService that keeps every raw statement it is sent and answers with what the test sets.
class RecordingPrisma {
  sent: Sent[] = []
  answers: unknown[] = []
  findManyArgs: unknown[] = []

  private record(first: TemplateStringsArray | Prisma.Sql, values: unknown[], whenNoAnswer: unknown): unknown {
    // A template (a tagged call) is a list of strings; a statement built beforehand arrives as one Prisma.Sql.
    const query = Array.isArray(first) ? Prisma.sql(first as TemplateStringsArray, ...values) : (first as Prisma.Sql)
    // `text` numbers the values ($1, $2, ...). One line, so the layout of the statement does not matter.
    const oneLine = query.text.replace(/\s+/g, ' ').replace(/\( /g, '(').replace(/ \)/g, ')').trim()
    this.sent.push({ sql: oneLine, values: query.values })
    return this.answers.length > 0 ? this.answers.shift() : whenNoAnswer
  }

  // A write answers how many rows it changed, a read answers its rows.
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

describe('CleanedCopyRepository, the SQL (spec 0078, AC-27)', () => {
  let prisma: RecordingPrisma
  let repository: CleanedCopyRepository

  beforeEach(() => {
    prisma = new RecordingPrisma()
    repository = new CleanedCopyRepository(prisma as unknown as PrismaService)
  })

  describe('addresses', () => {
    const address = [
      column('addressLine1', 'text', false, 'Location'),
      column('latitude', 'double precision', false, 'Location'),
    ]

    test('the register lists at least one pickup address column to protect', () => {
      expect(PICKUP_ADDRESS_COLUMNS.length).toBeGreaterThan(0)
    })

    test.each([
      ['makeAreaOnly', () => repository.makeAreaOnly(address)],
      ['countAddressesLeft', () => repository.countAddressesLeft(address)],
    ])('%s leaves out every pickup address, skipping empty ones so NOT IN can match', async (_name, run) => {
      await run()
      const { sql } = prisma.last
      expect(sql).toContain('"id" NOT IN (')
      for (const [table, pickupColumn] of PICKUP_ADDRESS_COLUMNS) {
        expect(sql).toContain(`SELECT "${pickupColumn}" FROM "${table}" WHERE "${pickupColumn}" IS NOT NULL`)
      }
    })

    test('makeAreaOnly blanks text, rounds the point to two decimals, and sets isAreaOnly', async () => {
      await repository.makeAreaOnly(address)
      const { sql } = prisma.last
      expect(sql).toContain(`"addressLine1" = ''`)
      expect(sql).toContain('"latitude" = round("latitude"::numeric, 2)::double precision')
      expect(sql).toContain('"isAreaOnly" = true')
    })

    test('makeAreaOnly writes rows still holding text, unrounded point or isAreaOnly false, keeping pickup addresses excluded inside brackets', async () => {
      await repository.makeAreaOnly(address)
      // OR NOT "isAreaOnly" sits inside the brackets after AND, so pickup addresses stay excluded and a second run writes none.
      expect(prisma.last.sql).toContain(
        `) AND ("addressLine1" IS DISTINCT FROM '' OR "latitude" IS DISTINCT FROM round("latitude"::numeric, 2)::double precision OR NOT "isAreaOnly")`
      )
    })

    test('makeAreaOnly and countAddressesLeft ask the exact same WHERE condition (including nullable addressLine1)', async () => {
      const nullableAddress = [
        column('addressLine1', 'text', true, 'Location'),
        column('latitude', 'double precision', false, 'Location'),
      ]
      await repository.makeAreaOnly(nullableAddress)
      const updateWhere = prisma.last.sql.slice(prisma.last.sql.indexOf(' WHERE '))
      await repository.countAddressesLeft(nullableAddress)
      const checkWhere = prisma.last.sql.slice(prisma.last.sql.indexOf(' WHERE '))

      expect(updateWhere).toBe(checkWhere)
      expect(updateWhere).toContain(
        `) AND ("addressLine1" IS DISTINCT FROM NULL OR "latitude" IS DISTINCT FROM round("latitude"::numeric, 2)::double precision OR NOT "isAreaOnly")`
      )
    })

    test('countAddressesLeft counts a row not marked area only, as well as one still holding text or a point', async () => {
      await repository.countAddressesLeft(address)
      expect(prisma.last.sql).toContain('OR NOT "isAreaOnly")')
      expect(prisma.last.sql).toContain(`"addressLine1" IS DISTINCT FROM ''`)
    })
  })

  describe('clear', () => {
    test('empties each column with the right empty value: NULL, text, and list', async () => {
      await repository.clear(
        'Thing',
        [
          column('a', 'text', true),
          column('b', 'text', false),
          column('c', 'character varying', false),
          column('d', 'ARRAY', false),
        ],
        undefined
      )
      expect(prisma.last.sql).toContain(`SET "a" = NULL, "b" = '', "c" = '', "d" = '{}'`)
    })

    test('a column that cannot be null and has another type throws, and nothing is sent', async () => {
      await expect(repository.clear('Thing', [column('n', 'integer', false)], undefined)).rejects.toThrow('Thing.n')
      expect(prisma.sent).toEqual([])
    })

    test('a marker already set is kept (COALESCE), and a row with no marker yet is still written', async () => {
      await repository.clear('Thing', [column('a', 'text', true)], 'personalErasedAt')
      const { sql } = prisma.last
      expect(sql).toContain('"personalErasedAt" = COALESCE("personalErasedAt", now())')
      expect(sql).toContain('OR "personalErasedAt" IS NULL')
    })

    test('without a marker no marker is written', async () => {
      await repository.clear('Thing', [column('a', 'text', true)], undefined)
      expect(prisma.last.sql).not.toContain('COALESCE')
    })

    test('writes only rows still holding something in any column, so a second run writes none', async () => {
      await repository.clear('Thing', [column('a', 'text', true), column('b', 'text', false)], undefined)
      expect(prisma.last.sql).toContain(`WHERE "a" IS DISTINCT FROM NULL OR "b" IS DISTINCT FROM ''`)
    })

    test('a table or column name that is not a plain name is refused', async () => {
      await expect(
        repository.clear('Thing"; DROP TABLE "User', [column('a', 'text', true)], undefined)
      ).rejects.toThrow('Not a plain name')
      await expect(repository.deleteRows('x y')).rejects.toThrow('Not a plain name')
    })
  })

  describe('former riders and admin labels', () => {
    test('only deactivated riders are listed', async () => {
      await repository.findFormerRiders()
      expect(prisma.findManyArgs[0]).toMatchObject({ where: { deactivatedAt: { not: null } } })
    })

    test('admin labels: only values that are not a code yet are listed and replaced', async () => {
      await repository.findAdminLabels('PartnerBill', 'billedByLabel')
      expect(prisma.last.sql).toContain(`"billedByLabel" IS NOT NULL AND "billedByLabel" !~ $1`)
      expect(prisma.last.values).toEqual([ADMIN_CODE_PATTERN])
      await repository.countNotAdminCode('PartnerBill', 'billedByLabel')
      expect(prisma.last.sql).toContain(`"billedByLabel" IS NOT NULL AND "billedByLabel" !~ $1`)
      expect(prisma.last.values).toEqual([ADMIN_CODE_PATTERN])
    })

    test('replaceAdminLabel changes only the rows holding that label, to the code', async () => {
      await repository.replaceAdminLabel('PartnerBill', 'billedByLabel', 'Eleni', 'Admin 0a1b2c3d')
      expect(prisma.last.sql).toContain('SET "billedByLabel" = $1 WHERE "billedByLabel" = $2')
      expect(prisma.last.values).toEqual(['Admin 0a1b2c3d', 'Eleni'])
    })
  })

  describe('events still holding something', () => {
    // Both the writer and the check use the same condition, so each is asked.
    const askedBoth = async () => {
      await repository.findEventsToClean(null, 10)
      const finder = prisma.last
      await repository.countEventTextLeft()
      return [finder, prisma.last]
    }

    test('covers a note, a from, a to, an admin that is not a code, and a sentence with no code', async () => {
      for (const { sql, values } of await askedBoth()) {
        // An empty code counts as no code (clause F): the sentence of both goes.
        expect(sql).toContain(`COALESCE("messageCode", '') = '' AND COALESCE("message", '') <> ''`)
        expect(sql).toContain(`COALESCE("messageCode", '') <> '' AND (`)
        expect(sql).toContain(`COALESCE("messageParams"->>'note', '') <> ''`)
        expect(sql).toContain(`COALESCE("messageParams"->>'from', '') <> ''`)
        expect(sql).toContain(`COALESCE("messageParams"->>'to', '') <> ''`)
        expect(sql).toContain(`"messageParams"->>'admin' IS NOT NULL AND "messageParams"->>'admin' !~ $`)
        expect(values).toContain(ADMIN_CODE_PATTERN)
      }
    })

    test('an empty string counts as clean, and so does a missing key: each is compared as COALESCE(x, "") <> ""', async () => {
      for (const { sql } of await askedBoth()) {
        // Every personal key is looked at through COALESCE and a not equal to the empty text, never IS NOT NULL alone.
        expect(sql.match(/COALESCE\("messageParams"->>'(note|from|to)', ''\) <> ''/g)).toHaveLength(3)
      }
    })

    test('the events come in id order after the last one read, in batches', async () => {
      await repository.findEventsToClean('event-0500', 1000)
      expect(prisma.last.sql).toContain(') AND "id" > $2 ORDER BY "id" LIMIT $3')
      // The first value is the admin code pattern inside the condition, which is wrapped so its ORs stay inside.
      expect(prisma.last.values).toEqual([ADMIN_CODE_PATTERN, 'event-0500', 1000])
      await repository.findEventsToClean(null, 1000)
      expect(prisma.last.sql).not.toContain('"id" >')
    })
  })

  describe('the email check', () => {
    const emailPattern = async () => {
      await repository.countEmails('Delivery', 'orderReference')
      const [pattern] = prisma.last.values as string[]
      // The database's `~*` is case blind.
      return new RegExp(pattern ?? '', 'i')
    }

    test('is a case blind match on the column read as text', async () => {
      await repository.countEmails('Delivery', 'orderReference')
      expect(prisma.last.sql).toContain(`WHERE "orderReference"::text ~* $1`)
    })

    test.each([
      'eleni@example.gr',
      'ELENI.Papadaki+tips@mail.example.co.uk',
      'order for a.b-c_d@sub.example.com please',
    ])('matches the ordinary address in "%s"', async (text) => expect((await emailPattern()).test(text)).toBe(true))

    test.each([
      'N-1042',
      'Iasonos 12, Volos 38221',
      'ring @ the door',
      '@example.gr',
      'someone@localhost',
      '+306912345678',
    ])('does not match the ordinary text "%s"', async (text) => expect((await emailPattern()).test(text)).toBe(false))
  })

  describe('the folded search copy', () => {
    test('answers null, and sends nothing, for a table whose fold it does not know', async () => {
      expect(await repository.countNotRefolded('Partner', 'searchFold')).toBeNull()
      expect(prisma.sent).toEqual([])
    })

    test.each(['Delivery', 'Courier'])(
      '%s: counts the rows whose copy differs from the fold of its own columns',
      async (table) => {
        prisma.answers = [[{ count: 3 }]]
        expect(await repository.countNotRefolded(table, 'searchFold')).toBe(3)
        expect(prisma.last.sql).toContain(`"searchFold" IS DISTINCT FROM (oc_search_fold(`)
      }
    )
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

  describe('the Greek mobile check (clause D)', () => {
    test('the database is asked the very same mobile and email patterns the code uses (clause C6)', async () => {
      await repository.countMobiles('Delivery', 'pickupBusinessName')
      expect(prisma.last.values).toEqual([GREEK_MOBILE_PATTERN])
      await repository.countEmails('Delivery', 'pickupBusinessName')
      expect(prisma.last.values).toEqual([EMAIL_PATTERN])
    })

    const mobilePattern = async () => {
      await repository.countMobiles('Delivery', 'pickupBusinessName')
      const [pattern] = prisma.last.values as string[]
      return new RegExp(pattern ?? '')
    }

    test('counts the rows of the column, read as text, that match the pattern', async () => {
      await repository.countMobiles('Delivery', 'pickupBusinessName')
      expect(prisma.last.sql).toContain('FROM "Delivery" WHERE "pickupBusinessName"::text ~ $1')
    })

    test.each([
      '6987654321',
      '+30 698 765 4321',
      '0030 6987654321',
      '30-698-765-4321',
      'call 698 7654321 now',
      '691-234-5678',
      '\u03876987654321',
    ])('matches the Greek mobile in "%s"', async (text) => expect((await mobilePattern()).test(text)).toBe(true))

    test.each([
      '2421012345',
      '5987654321',
      '16987654321',
      '69876543210',
      '698765432',
      'N-1042',
      '18/12/2026',
      '\u03866987654321',
      '6987654321\u0386',
    ])('does not match "%s"', async (text) => expect((await mobilePattern()).test(text)).toBe(false))
  })

  describe('the writes leave updatedAt alone (clause G)', () => {
    test('renaming a former rider is one raw UPDATE of the two names and nothing else', async () => {
      await repository.renameRider('courier-1', 'Former rider 36aab3a6')

      expect(prisma.last.sql).toBe(`UPDATE "Courier" SET "firstName" = $1, "lastName" = '' WHERE "id" = $2`)
      expect(prisma.last.values).toEqual(['Former rider 36aab3a6', 'courier-1'])
      expect(prisma.last.sql).not.toContain('updatedAt')
    })

    test('updating an event is one raw UPDATE of the two text columns and nothing else', async () => {
      await repository.updateEventText('ev-1', { note: '', noteErased: true }, 'Reassigned')

      expect(prisma.last.sql).toBe(
        `UPDATE "DeliveryEvent" SET "messageParams" = $1::jsonb, "message" = $2 WHERE "id" = $3`
      )
      expect(prisma.last.values).toEqual([JSON.stringify({ note: '', noteErased: true }), 'Reassigned', 'ev-1'])
      expect(prisma.last.sql).not.toContain('updatedAt')
    })

    test('an event without params gets NULL, not the text "null"', async () => {
      await repository.updateEventText('ev-1', null, '')

      expect(prisma.last.sql).toContain('"messageParams" = NULL')
      expect(prisma.last.values).toEqual(['', 'ev-1'])
    })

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

  describe('the questions asked before the first write (clause C, SQL only)', () => {
    test('findCustomers asks nothing when no source is given', async () => {
      expect(await repository.findCustomers([])).toEqual([])
      expect(prisma.sent).toEqual([])
    })

    test("findCustomers reads each source's name and phone once, as text, joined with UNION", async () => {
      await repository.findCustomers([
        { table: 'Delivery', name: 'dropoffName', phone: 'dropoffPhoneNumber' },
        { table: 'DataRequest', phone: 'phone' },
      ])

      expect(prisma.last.sql).toBe(
        'SELECT "dropoffName"::text AS "name", "dropoffPhoneNumber"::text AS "phone" FROM "Delivery" UNION ' +
          'SELECT NULL::text AS "name", "phone"::text AS "phone" FROM "DataRequest"'
      )
    })

    test('findRestaurantNames asks each distinct name in Partner and answers the names as text', async () => {
      prisma.answers = [[{ name: 'Nosh' }, { name: 'Grill House' }]]

      expect(await repository.findRestaurantNames()).toEqual(['Nosh', 'Grill House'])
      expect(prisma.last.sql).toBe('SELECT DISTINCT "name" FROM "Partner"')
    })

    test('findKeptText reads a reference of the delivery itself with the name on that same row, in id order', async () => {
      await repository.findKeptText({ table: 'Delivery', column: 'orderReference', onItsDelivery: true }, 'd-5', 1000)

      expect(prisma.last.sql).toContain('"orderReference" AS "text"')
      expect(prisma.last.sql).toContain('"dropoffName" AS "customer"')
      expect(prisma.last.sql).toContain(`WHERE COALESCE("orderReference", '') <> '' AND "id" > $`)
      expect(prisma.last.sql).toContain('ORDER BY "id" LIMIT $')
      expect(prisma.last.values).toEqual(['d-5', 1000])
    })

    test('findKeptText of an item name has no customer: only full names are looked for there', async () => {
      await repository.findKeptText({ table: 'ProductReport', column: 'itemName' }, null, 1000)

      expect(prisma.last.sql).toContain('NULL::text AS "customer"')
      expect(prisma.last.sql).not.toContain('dropoffName')
    })

    test('findKeptText reads one value of a Json column with ->>', async () => {
      await repository.findKeptText({ table: 'DeliveryEvent', column: 'messageParams', param: 'itemName' }, null, 50)

      expect(prisma.last.sql).toContain('"messageParams"->>$1 AS "text"')
      expect(prisma.last.sql).toContain('NULL::text AS "customer"')
      expect(prisma.last.sql).not.toContain('"id" >')
    })

    test('replaceKeptText sets every row holding exactly this text, by text and not by row', async () => {
      await repository.replaceKeptText({ table: 'Delivery', column: 'orderReference' }, 'Eleni #12', 'Ref 8b310a23')

      expect(prisma.last.sql).toBe('UPDATE "Delivery" SET "orderReference" = $1 WHERE "orderReference" = $2')
      expect(prisma.last.values).toEqual(['Ref 8b310a23', 'Eleni #12'])
    })

    test('findEventsHolding reads the events whose one value is exactly this text', async () => {
      await repository.findEventsHolding('itemName', 'Pizza Eleni Papadaki')

      expect(prisma.last.sql).toContain(`FROM "DeliveryEvent" WHERE "messageParams"->>$1 = $2 ORDER BY "id"`)
      expect(prisma.last.values).toEqual(['itemName', 'Pizza Eleni Papadaki'])
    })
  })

  describe('columns', () => {
    test("leaves out Prisma's own migrations table and views, and reads nullable as a boolean", async () => {
      prisma.answers = [
        [
          { table: 'A', column: 'x', dataType: 'text', nullable: 'YES' },
          { table: 'A', column: 'y', dataType: 'integer', nullable: 'NO' },
        ],
      ]

      const columns = await repository.columns()

      expect(prisma.last.sql).toContain(`c.table_name <> '_prisma_migrations'`)
      expect(prisma.last.sql).toContain(`t.table_type = 'BASE TABLE'`)
      expect(prisma.last.sql).toContain(`c.table_schema = 'public'`)
      expect(columns).toEqual([
        { table: 'A', column: 'x', dataType: 'text', nullable: true },
        { table: 'A', column: 'y', dataType: 'integer', nullable: false },
      ])
    })
  })

  describe('the other checks', () => {
    test('countNotCleared counts the rows where the column is not its empty value', async () => {
      await repository.countNotCleared('Thing', column('a', 'text', false))
      expect(prisma.last.sql).toContain(`WHERE "a" IS DISTINCT FROM ''`)
    })

    test('countMarkerMissing counts the rows whose marker is empty', async () => {
      await repository.countMarkerMissing('Thing', 'personalErasedAt')
      expect(prisma.last.sql).toContain('WHERE "personalErasedAt" IS NULL')
    })

    test('a count answers 0 when the database sends no row', async () => {
      prisma.answers = [[]]
      expect(await repository.countRows('Thing')).toBe(0)
    })
  })
})
