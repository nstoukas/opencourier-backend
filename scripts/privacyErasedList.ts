// Spec 0078 (AC-28): writes the list of records erased on request in the last 90 days (types and ids only) to a file,
// for the backups to keep beside them. After a restore, scripts/privacyEraseAgain.ts reads it. Spec 0067's five minute
// timer runs this and uploads the file (row 45).
//
//   corepack yarn ts-node -r tsconfig-paths/register scripts/privacyErasedList.ts <file>
//
// The file is written whole under another name and then renamed, so an upload never reads half a list.
import { renameSync, writeFileSync } from 'fs'
import { erasedListJson, erasedListSince } from 'src/domains/privacy/erased-list'
import { DataRequestRepository } from 'src/persistence/repositories/data-request.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'

async function main() {
  const file = process.argv[2]
  if (!file) {
    console.error('Usage: privacyErasedList.ts <file>')
    process.exit(2)
  }
  const db = new PrismaService()
  try {
    const now = new Date()
    const records = await new DataRequestRepository(db).findErasedSince(erasedListSince(now))
    const partial = `${file}.partial`
    writeFileSync(partial, erasedListJson(records, now))
    renameSync(partial, file)
    console.log(`Wrote ${records.length} erased records to ${file}`)
  } finally {
    await db.$disconnect()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
