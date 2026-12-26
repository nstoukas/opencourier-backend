// Spec 0078 (AC-27): turns a restored throwaway database into the cleaned copy kept for 5 years, then checks it.
// No customer details, free text, messages, positions, logins, phones or emails, and no name for a rider who has
// left; names of current riders and of restaurants, pay, hours, bills and event codes stay. Spec 0067's Sunday restore
// test runs it on its restored copy before that copy goes to the second bucket (row 45).
//
//   DB_URL=postgresql://…/<name>_cleancopy corepack yarn ts-node -r tsconfig-paths/register scripts/privacyCleanedCopy.ts
//
// Text the copy keeps that a person types (an order reference, an item's name, the note of a shift's date, a removal
// reason's label, a payout policy's name, a chat reply) becomes a code, `Ref 1a2b3c4d`, where it holds a customer's name, a
// Greek mobile or an email, anyone's. A payout policy whose own code was built from such a name gets a new code,
// `POLICY_1A2B3C4D`, the same one in the settings and on every payment, order and event.
// Only in this copy: the live database keeps it. The co-op's own phone and email in its settings and notices stay.
//
// The codes are made with a random secret that each run makes in memory and then forgets (spec 0116), so nobody can find the
// text behind one by trying them all. In one copy the same text has the same code; in the next copy it has another.
//
// All of it is saved at the end, or nothing is: a run that stops, or takes longer than one hour, leaves the database as it
// was. Just run it again. A second run at the same time is refused.
//
// It refuses any database whose name does not end in _cleancopy. Exits 1 when it refused, or when its own check found
// anything left: then the copy must not be kept. Prints counts and column names only, never a value.
//
// Keep the result only as a pg_dump of the cleaned database, never as its data files or a pgBackRest backup of them: the
// database's files still hold the old rows until it rewrites them. The ids stay, so the copy holds no names but is not
// anonymous.
import { CleanedCopyRefused, CleanedCopyService } from 'src/domains/privacy/cleaned-copy.service'
import { CleanedCopyRepository } from 'src/persistence/repositories/cleaned-copy.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { errorForConsole } from 'src/utils/errorForLog'

// Two codes can clash by chance, which undoes the whole run. The next run has another secret, so it has other codes.
const STOPPED_BY_A_FAULT = 'The cleaning stopped on a fault. Nothing was saved. You can run the command again.'

async function main() {
  const db = new PrismaService()
  try {
    await db.refuseUnlessOnUtc()
    // Only around the cleaning itself: once `make` has answered, the copy is saved and the sentence would be wrong.
    const report = await new CleanedCopyService(new CleanedCopyRepository(db)).make().catch((error) => {
      if (!(error instanceof CleanedCopyRefused)) console.error(STOPPED_BY_A_FAULT)
      throw error
    })
    for (const { step, rows } of report.changed) console.log(`${step}: ${rows}`)
    if (report.left.length === 0) {
      console.log(
        "Checked: every rule holds, and no email address or Greek mobile was found in the text it keeps, but for the co-op's own settings and notices: of those, only the notes, labels, payout policies and chat replies are searched. Keep this copy as a pg_dump."
      )
      return
    }
    // The number counts rows, and for a kept text or a policy code the different ones.
    console.error('NOT CLEAN, do not keep this copy. Left:')
    for (const { what, rows } of report.left) console.error(`  ${what}: ${rows}`)
    process.exitCode = 1
  } finally {
    await db.$disconnect()
  }
}

main().catch((error) => {
  // A refusal is a sentence for the person running it. Anything else is a fault: never the error itself, because a database
  // error can repeat a name or a phone.
  console.error(error instanceof CleanedCopyRefused ? error.message : errorForConsole(error))
  process.exit(1)
})
