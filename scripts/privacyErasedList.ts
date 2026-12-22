// Spec 0078 (AC-28): writes the list of records erased on request in the last 90 days (types, ids and when, nothing
// else) to a file, for the backups to keep beside them. After a restore, scripts/privacyEraseAgain.ts reads it. Spec
// 0067's five minute timer runs this and uploads the file (row 45).
//
//   corepack yarn ts-node -r tsconfig-paths/register scripts/privacyErasedList.ts <file> [--new]
//
// It reads the file that is there first and keeps its records until they are 90 days old: a restored database has
// forgotten every erase made after its backup. So it refuses to start from nothing: with no file there it exits 1, unless
// --new says this is the very first list (and with a file there, --new is refused). After a restore, or on a new server, put the newest uploaded list there first.
//
// The file is written whole under another name and then renamed, so an upload never reads half a list.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { erasedListJson, erasedListSince, mergedErasedList, parseErasedList } from 'src/domains/privacy/erased-list'
import { DataRequestRepository } from 'src/persistence/repositories/data-request.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { errorForConsole } from 'src/utils/errorForLog'

// Why this run may not start, or null. --new must match what is there: left in the timer's command by mistake, it fails
// on the next run instead of starting an empty list one day on a new server.
function refusal(file: string, isFirst: boolean): string | null {
  const isThere = existsSync(file)
  if (isThere && isFirst) return `there is a list at ${file} already. Leave --new out.`
  if (!isThere && !isFirst) {
    return `there is no list at ${file}. Put the newest uploaded list there first, or add --new if none was ever made.`
  }
  return null
}

async function main() {
  const [file, flag] = process.argv.slice(2)
  if (!file || file.startsWith('--') || (flag !== undefined && flag !== '--new')) {
    console.error('Usage: privacyErasedList.ts <file> [--new]')
    process.exit(2)
  }
  const isFirst = flag === '--new'
  const reason = refusal(file, isFirst)
  if (reason) {
    console.error(`Refused: ${reason}`)
    process.exit(1)
  }
  // A file that can't be read throws here, so it is never written over.
  const last = isFirst ? [] : parseErasedList(readFileSync(file, 'utf8')).records
  const db = new PrismaService()
  try {
    await db.refuseUnlessOnUtc()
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
