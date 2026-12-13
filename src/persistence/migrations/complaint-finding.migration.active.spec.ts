import * as fs from 'fs'
import * as path from 'path'

// Spec 0075 (row 267), AC-1: the migration adds the coded finding and the two hand written CHECKs that
// Prisma cannot see. No test here runs SQL against a database, so the CHECKs are pinned as text (as the
// other migration specs in this folder do), and the old decisions must not be rewritten.
describe('Migration 20261213150000_complaint_finding (spec 0075, AC-1)', () => {
  const migrationPath = path.resolve(
    __dirname,
    '../../../prisma/migrations/20261213150000_complaint_finding/migration.sql'
  )
  const migrationSql = fs.readFileSync(migrationPath, 'utf8')
  // The statements only, so a CHECK named in a comment cannot pass for a real one.
  const statements = migrationSql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
  const flat = statements.replace(/\s+/g, ' ')

  test('creates the enum with exactly the three findings', () => {
    expect(flat).toContain(`CREATE TYPE "EnumComplaintFinding" AS ENUM ('NO_FAULT', 'UPHELD', 'UNCLEAR');`)
  })

  test('adds a nullable finding column (no NOT NULL, no default), so old decisions keep null', () => {
    const addColumn = flat.match(/ALTER TABLE "Complaint" ADD COLUMN "finding" "EnumComplaintFinding"[^;]*;/)
    expect(addColumn).not.toBeNull()
    expect(addColumn![0]).not.toMatch(/NOT NULL|DEFAULT/i)
  })

  test('a finding only on a DECIDED complaint, one way: a decided row with no finding stays valid', () => {
    expect(flat).toContain(
      `ALTER TABLE "Complaint" ADD CONSTRAINT "Complaint_finding_only_when_decided" CHECK ( "finding" IS NULL OR "status" = 'DECIDED' );`
    )
  })

  test('an UPHELD finding always has a note that is not blank', () => {
    expect(flat).toContain(
      `ALTER TABLE "Complaint" ADD CONSTRAINT "Complaint_upheld_has_note" CHECK ( "finding" IS DISTINCT FROM 'UPHELD' OR ("outcome" IS NOT NULL AND btrim("outcome") <> '') );`
    )
  })

  test('rewrites no existing complaint (no UPDATE, no backfill)', () => {
    expect(statements).not.toMatch(/\bUPDATE\b/i)
    expect(statements).not.toMatch(/\bINSERT\b/i)
  })
})
