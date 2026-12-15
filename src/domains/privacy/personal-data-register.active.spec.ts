// Spec 0078 (AC-29): the guard that keeps the personal data register complete. It fails when a database column is
// not in the register, is in it twice, or is in it but no longer in the database; and when the customer eraser and
// the register disagree on what a customer's details are. Adding a column means adding its name to the register.
import * as fs from 'fs'
import * as path from 'path'
import { Prisma } from '@prisma/types'
import { ERASED_DELIVERY_VALUES, ERASED_QUOTE_VALUES } from './customer-erasing'
import { PERSONAL_DATA_REGISTER, TableRegister } from './personal-data-register'

const SCHEMA = fs.readFileSync(path.resolve(__dirname, '../../../prisma/schema.prisma'), 'utf8')

// Columns typed `Unsupported(...)` (map shapes) are missing from Prisma's own list, so they are read from the schema.
function unsupportedColumns(schema: string): string[] {
  const found: string[] = []
  let table = ''
  for (const line of schema.split('\n')) {
    const model = /^model (\w+) \{/.exec(line)
    if (model) table = model[1] ?? ''
    const column = /^\s+(\w+)\s+Unsupported\(/.exec(line)
    if (column) found.push(`${table}.${column[1]}`)
  }
  return found
}

// Every column of every table, as `Table.column`. A field of kind 'object' is a relation, not a column.
function databaseColumns(): string[] {
  const listed = Prisma.dmmf.datamodel.models.flatMap((model) =>
    model.fields.filter((field) => field.kind !== 'object').map((field) => `${model.name}.${field.name}`)
  )
  return [...listed, ...unsupportedColumns(SCHEMA)]
}

function registerColumns(register: Record<string, TableRegister>): string[] {
  return Object.entries(register).flatMap(([table, kinds]) =>
    Object.values(kinds).flatMap((columns) => columns.map((column) => `${table}.${column}`))
  )
}

// What is wrong with a register for these columns: each list is empty when nothing is.
function registerGaps(columns: string[], register: Record<string, TableRegister>) {
  const listed = registerColumns(register)
  return {
    missing: columns.filter((column) => !listed.includes(column)),
    stale: listed.filter((column) => !columns.includes(column)),
    twice: listed.filter((column, index) => listed.indexOf(column) !== index),
  }
}

describe('The personal data register (spec 0078, AC-29)', () => {
  it('reads the real database columns, the ones Prisma cannot read included', () => {
    // A guard that silently reads nothing passes for the wrong reason.
    const columns = databaseColumns()
    expect(columns.length).toBeGreaterThan(500)
    expect(columns).toContain('Delivery.dropoffPhoneNumber')
    expect(columns).toContain('Courier.currentLocation')
    expect(columns).toContain('CourierSetting.deliveryPolygon')
  })

  it('lists every column exactly once, and nothing that is gone', () => {
    expect(registerGaps(databaseColumns(), PERSONAL_DATA_REGISTER)).toEqual({ missing: [], stale: [], twice: [] })
  })

  it('names a new column that was not listed, one that is gone, and one listed twice', () => {
    const columns = ['Partner.name', 'Partner.vatNumber']
    const register = { Partner: { RESTAURANT: ['name', 'fax'], RECORD: ['name'] } }
    expect(registerGaps(columns, register)).toEqual({
      missing: ['Partner.vatNumber'],
      stale: ['Partner.fax'],
      twice: ['Partner.name'],
    })
  })

  it("the eraser blanks exactly the customer's columns of a delivery and its quote", () => {
    // `dropoffLocationId` is not blanked: it moves to a row holding only the neighbourhood.
    const blanked = (columns: readonly string[] = []) => columns.filter((c) => c !== 'dropoffLocationId').sort()
    expect(Object.keys(ERASED_DELIVERY_VALUES).sort()).toEqual(blanked(PERSONAL_DATA_REGISTER.Delivery.CUSTOMER))
    expect(Object.keys(ERASED_QUOTE_VALUES).sort()).toEqual(blanked(PERSONAL_DATA_REGISTER.DeliveryQuote.CUSTOMER))
  })
})
