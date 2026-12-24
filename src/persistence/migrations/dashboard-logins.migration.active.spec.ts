import * as fs from 'fs'
import * as path from 'path'

const read = (folder: string) =>
  fs.readFileSync(path.resolve(__dirname, `../../../prisma/migrations/${folder}/migration.sql`), 'utf8')
// Without the comment lines, so a commented out statement does not count.
const statements = (sql: string) => sql.replace(/^\s*--.*$/gm, '')

describe('Migrations for the dispatcher login (spec 0108, AC-20, AC-21, Migration plan)', () => {
  const role = statements(read('20261224230000_dispatcher_role'))
  const logins = statements(read('20261224230100_dashboard_logins'))

  // Postgres can't use a new enum value in the transaction that adds it.
  test('the role value is alone in its migration', () => {
    expect(role.trim()).toBe(`ALTER TYPE "EnumUserRole" ADD VALUE 'DISPATCHER';`)
  })

  test("a dispatcher's login holds one role, by the database's own CHECK (AC-21)", () => {
    expect(logins).toContain('ADD CONSTRAINT "User_dispatcher_holds_one_role" CHECK')
    expect(logins).toContain(`NOT ('DISPATCHER' = ANY ("role")) OR cardinality("role") = 1`)
  })

  test('a login that has a record can not be deleted from under it (AC-20)', () => {
    for (const column of ['userId', 'actorUserId']) {
      expect(logins).toContain(`FOREIGN KEY ("${column}") REFERENCES "User"("id") ON DELETE RESTRICT`)
    }
  })

  test('only additions: no stored row changes', () => {
    expect(`${role}\n${logins}`).not.toMatch(/^\s*(UPDATE|DELETE|INSERT|DROP|TRUNCATE)\b/im)
  })
})
