// Spec 0078 (AC-27): turns a restored throwaway database into the cleaned copy kept for 5 years, then checks it.
// No customer details, free text, messages, positions, logins, phones or emails, and no name for a rider who has
// left; names of current riders and of restaurants, pay, hours, bills and event codes stay. Spec 0067's Sunday restore
// test runs it on its restored copy before that copy goes to the second bucket (row 45).
//
//   DB_URL=postgresql://…/<name>_cleancopy corepack yarn ts-node -r tsconfig-paths/register scripts/privacyCleanedCopy.ts
//
// It refuses any database whose name does not end in _cleancopy. Exits 1 when it refused, or when its own check found
// anything left: then the copy must not be kept. Prints counts and column names only, never a value.
import { CleanedCopyRefused, CleanedCopyService } from 'src/domains/privacy/cleaned-copy.service'
import { CleanedCopyRepository } from 'src/persistence/repositories/cleaned-copy.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'

async function main() {
  const db = new PrismaService()
  try {
    const report = await new CleanedCopyService(new CleanedCopyRepository(db)).make()
    for (const { step, rows } of report.changed) console.log(`${step}: ${rows}`)
    if (report.left.length === 0) {
      console.log('Checked: nothing personal is left. This copy can be kept.')
      return
    }
    console.error('NOT CLEAN, do not keep this copy. Left:')
    for (const { what, rows } of report.left) console.error(`  ${what}: ${rows} rows`)
    process.exitCode = 1
  } finally {
    await db.$disconnect()
  }
}

main().catch((error) => {
  // A refusal is a sentence for the person running it; anything else is a fault, with its stack.
  console.error(error instanceof CleanedCopyRefused ? error.message : error)
  process.exit(1)
})
