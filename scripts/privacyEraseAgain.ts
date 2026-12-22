// Spec 0078 (AC-28): after a restore, erases again every record on the erased list (scripts/privacyErasedList.ts).
// Run it on the restored database before the apps start (spec 0067's restore runbook, row 45). Running it twice is
// harmless. Prints counts, and the type and id of anything it could not erase; never a name, a phone or an address.
//
//   corepack yarn ts-node -r tsconfig-paths/register scripts/privacyEraseAgain.ts <file>
//
// Export MINIO_* first: the photos of complaints are deleted too, and only the database address is read from .env here.
//
// Exits 1 when a record failed, when one still needs an admin (a rider the restored copy shows as active, a restaurant it
// shows as open), or when the list names records and this database holds none of them. Restaurants it erased need one more
// act by an admin once the apps run: it names them, and that alone is no failure.
import { ConfigService } from '@nestjs/config'
import { readFileSync } from 'fs'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
import { EraseAgainService } from 'src/domains/privacy/erase-again.service'
import { parseErasedList } from 'src/domains/privacy/erased-list'
import { MinioStorageService } from 'src/integrations/minioStorage/minioStorage.service'
import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { CustomerErasureRepository } from 'src/persistence/repositories/customer-erasure.repository'
import { DataRequestRepository, ErasedRecordEntry } from 'src/persistence/repositories/data-request.repository'
import { DataSubjectRepository } from 'src/persistence/repositories/data-subject.repository'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { errorForConsole } from 'src/utils/errorForLog'

// `2026-12-17 22:30 UTC`: two or three hours behind Greek time, so it says which clock it is.
function utc(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`
}

function listed(records: ErasedRecordEntry[]): string {
  return records
    .map(({ recordType, recordId, erasedAt }) => `${recordType} ${recordId}, erased ${utc(erasedAt)}`)
    .join('\n  ')
}

async function main() {
  const file = process.argv[2]
  if (!file) {
    console.error('Usage: privacyEraseAgain.ts <file>')
    process.exit(2)
  }
  // Read and checked whole before anything is erased.
  const { writtenAt, records } = parseErasedList(readFileSync(file, 'utf8'))
  console.log(`The list was written ${utc(writtenAt)}`)
  const db = new PrismaService()
  try {
    await db.refuseUnlessOnUtc()
    const configs = new ConfigRepository(db)
    const env = new ConfigService()
    const service = new EraseAgainService(
      new DataSubjectRepository(db),
      new CustomerErasureRepository(db, new LocationRepository(db)),
      new CaseTextErasureRepository(db),
      new ConfigDomainService(configs, new InstanceConfigDomainService(configs, env)),
      new MinioStorageService(env),
      new DataRequestRepository(db)
    )
    const result = await service.eraseAgain(records)
    console.log(
      `${records.length} records on the list: ${result.erased} erased again, ${result.alreadyErased} already erased in this backup, ${result.gone} not in this database`
    )
    const noneFound = records.length > 0 && result.gone === records.length
    if (noneFound) {
      console.log(
        'None of them is in this database. Check that it is the restored one. It can be right: when every record on the list was made after this backup, or on a second run, when the first one deleted them.'
      )
    }
    if (result.left.length > 0) {
      console.log(
        `Still members in this database, so not erased. If they came back after the moment shown, leave them: this command then keeps exiting 1 for them until the record is 90 days old, and that is no fault. If not, end the membership and run this again:\n  ${listed(
          result.left
        )}`
      )
    }
    if (result.restaurantsToAskAgain.length > 0) {
      console.log(
        `Restaurants erased again. This database does not hold their request, so their name and logo would never be erased. Once the apps run, an admin opens a new erasure request for each on the Data requests page and runs it:\n  ${listed(
          result.restaurantsToAskAgain
        )}`
      )
    }
    if (result.failed.length > 0) console.log(`Failed, see the log above:\n  ${listed(result.failed)}`)
    if (noneFound || result.left.length > 0 || result.failed.length > 0) process.exitCode = 1
  } finally {
    await db.$disconnect()
  }
}

main().catch((error) => {
  // Never the error itself: a database error can repeat a name or a phone.
  console.error(errorForConsole(error))
  process.exit(1)
})
