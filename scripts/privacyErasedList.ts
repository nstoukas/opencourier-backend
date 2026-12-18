// Spec 0078 (AC-28): writes the list of records erased on request in the last 90 days (types, ids and when, nothing
// else) to a file, for the backups to keep beside them. After a restore, scripts/privacyEraseAgain.ts reads it. Spec
// 0067's five minute timer runs this and uploads the file (row 45).
//
//   corepack yarn ts-node -r tsconfig-paths/register scripts/privacyErasedList.ts <file> [--new]
//
// It reads the file that is there first and keeps its records until they are 90 days old: a restored database has
// forgotten every erase made after its backup. So it refuses to start from nothing: with no file there it exits 1, unless
// --new says this is the very first list. After a restore, or on a new server, put the newest uploaded list there first.
//
// The file is written whole under another name and then renamed, so an upload never reads half a list.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { erasedListJson, erasedListSince, mergedErasedList, parseErasedList } from 'src/domains/privacy/erased-list'
import { DataRequestRepository, ErasedRecordEntry } from 'src/persistence/repositories/data-request.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { errorForConsole } from 'src/utils/errorForLog'

// The last list's records, or null when there is no list and nobody said this is the first one. A file that can't be
// read throws, so it is never written over.
function lastRecords(file: string, isFirst: boolean): ErasedRecordEntry[] | null {
  if (existsSync(file)) return parseErasedList(readFileSync(file, 'utf8')).records
  return isFirst ? [] : null
}

async function main() {
  const [file, flag] = process.argv.slice(2)
  if (!file || file.startsWith('--') || (flag !== undefined && flag !== '--new')) {
    console.error('Usage: privacyErasedList.ts <file> [--new]')
    process.exit(2)
  }
  const last = lastRecords(file, flag === '--new')
  if (!last) {
    console.error(
      `Refused: there is no list at ${file}. Put the newest uploaded list there first, or add --new if none was ever made.`
    )
    process.exit(1)
  }
  const db = new PrismaService()
  try {
    const now = new Date()
    const known = await new DataRequestRepository(db).findErasedSince(erasedListSince(now))
    const records = mergedErasedList(known, last, now)
    const partial = `${file}.partial`
    writeFileSync(partial, erasedListJson(records, now))
    renameSync(partial, file)
    console.log(`Wrote ${records.length} erased records to ${file}`)
  } finally {
    await db.$disconnect()
  }
}

main().catch((error) => {
  // Never the error itself: a database error can repeat a name or a phone.
  console.error(errorForConsole(error))
  process.exit(1)
})
