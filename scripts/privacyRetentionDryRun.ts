// Spec 0078 (row 46), "Risks": what the next nightly privacy job would erase, changing nothing. Read these counts
// before the job's first real run on any instance. It asks the same erasers the job uses. Prints counts only: one line
// for each step the job runs, in its order, starting with the step's name (a second one says what waits on an open case),
// then one for live positions, which another job erases every minute. A step added to PrivacyRetentionService gets its line
// here too, or privacy-retention-dry-run.active.spec.ts fails.
// Each step is counted on the data as it is now, so a delivery both asked for and past its period is in two lines,
// though the first of the two steps to run takes it.
//
//   corepack yarn ts-node -r tsconfig-paths/register scripts/privacyRetentionDryRun.ts
import { ConfigService } from '@nestjs/config'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
import { CaseTextEraserService } from 'src/domains/privacy/case-text-eraser.service'
import { CustomerEraserService } from 'src/domains/privacy/customer-eraser.service'
import { FormerPeopleEraserService } from 'src/domains/privacy/former-people-eraser.service'
import { LivePositionEraserService } from 'src/domains/privacy/live-position-eraser.service'
import { OldRecordsEraserService } from 'src/domains/privacy/old-records-eraser.service'
import { requestedErasureDryRun } from 'src/domains/privacy/requested-erasure-dry-run'
import { RetentionRunService } from 'src/domains/privacy/retention-run.service'
import { UnusedQuoteEraserService } from 'src/domains/privacy/unused-quote-eraser.service'
import {
  webhookMessageCutoffs,
  WEBHOOK_DELIVERED_KEPT_DAYS,
  WEBHOOK_GIVEN_UP_KEPT_DAYS,
} from 'src/domains/privacy/webhook-messages-kept'
import { MinioStorageService } from 'src/integrations/minioStorage/minioStorage.service'
import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { CustomerErasureRepository } from 'src/persistence/repositories/customer-erasure.repository'
import { DataRequestRepository } from 'src/persistence/repositories/data-request.repository'
import { DataSubjectRepository } from 'src/persistence/repositories/data-subject.repository'
import { FormerPeopleErasureRepository } from 'src/persistence/repositories/former-people-erasure.repository'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { OldRecordsErasureRepository } from 'src/persistence/repositories/old-records-erasure.repository'
import { PartnerWebhookMessageRepository } from 'src/persistence/repositories/partner-webhook-message.repository'
import { RetentionRunRepository } from 'src/persistence/repositories/retention-run.repository'
import { UnusedQuoteErasureRepository } from 'src/persistence/repositories/unused-quote-erasure.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'

// `Record<string, number>`: an object from a name to a number. Only the kinds with something to erase are printed.
function listed(counts: Record<string, number>): string {
  const found = Object.entries(counts).filter(([, count]) => count > 0)
  return found.length > 0 ? found.map(([name, count]) => `${count} ${name}`).join(', ') : 'nothing'
}

async function main() {
  const db = new PrismaService()
  try {
    await db.refuseUnlessOnUtc()
    const configs = new ConfigRepository(db)
    const env = new ConfigService()
    const settings = new ConfigDomainService(configs, new InstanceConfigDomainService(configs, env))
    const locations = new LocationRepository(db)

    const requested = await requestedErasureDryRun(new DataRequestRepository(db), new DataSubjectRepository(db))
    console.log(
      `requested-erasure: would erase ${requested.due} records customers asked for, and leave ${requested.waiting} deliveries still under way or on an open case`
    )

    const customers = await new CustomerEraserService(new CustomerErasureRepository(db, locations), settings).dryRun()
    console.log(
      `customer-details-retention (${customers.months} months): would erase the customer from ${customers.due} deliveries`
    )
    const { count, oldestEndedAt } = customers.waiting
    console.log(
      `waiting on an open case: ${count}` + (oldestEndedAt ? `, the oldest ended ${oldestEndedAt.toISOString()}` : '')
    )

    const quotes = await new UnusedQuoteEraserService(
      new UnusedQuoteErasureRepository(db),
      locations,
      settings
    ).dryRun()
    console.log(
      `unused-quote-retention (${quotes.days} days): would delete ${quotes.quotes} quotes, and ${quotes.addresses} addresses nothing uses today, plus the ones only those quotes or customers still hold`
    )

    const photos = new MinioStorageService(env)
    const texts = await new CaseTextEraserService(new CaseTextErasureRepository(db), settings, photos).dryRun()
    console.log(`case-text-retention (${texts.months} months): would erase ${listed(texts.due)}`)

    const records = await new OldRecordsEraserService(new OldRecordsErasureRepository(db), settings).dryRun()
    console.log(
      `offer-comparison-retention (${records.comparisonMonths} months): would empty ${records.comparisons} offers`
    )
    console.log(`old-records-retention (${records.years} years): would delete ${listed(records.due)}`)

    const people = await new FormerPeopleEraserService(new FormerPeopleErasureRepository(db), settings).dryRun()
    console.log(
      `former-people-retention (${people.years} years): would erase ${people.riders} riders, ${people.restaurants} restaurants`
    )

    const { deliveredBefore, givenUpBefore } = webhookMessageCutoffs(new Date())
    const old = await new PartnerWebhookMessageRepository(db).countOld(deliveredBefore, givenUpBefore)
    console.log(
      `partner-webhook-message-retention (${WEBHOOK_DELIVERED_KEPT_DAYS} days after delivery, ${WEBHOOK_GIVEN_UP_KEPT_DAYS} after giving up): would delete ${old.messages} messages of ${old.orders} orders`
    )

    const runs = new RetentionRunService(new RetentionRunRepository(db))
    const positions = await new LivePositionEraserService(new CourierRepository(db), settings, runs).dryRun()
    console.log(
      `live-position-retention (${positions.minutes} minutes, every minute): would erase ${positions.due} rider positions now`
    )
  } finally {
    await db.$disconnect()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
