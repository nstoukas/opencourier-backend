// Spec 0078 (row 46), "Risks": what the next nightly privacy job would erase, changing nothing. Read these counts
// before the job's first real run on any instance. It asks the same eraser the job uses. Prints counts only.
//
//   corepack yarn ts-node -r tsconfig-paths/register scripts/privacyRetentionDryRun.ts
import { ConfigService } from '@nestjs/config'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
import { CustomerEraserService } from 'src/domains/privacy/customer-eraser.service'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { CustomerErasureRepository } from 'src/persistence/repositories/customer-erasure.repository'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'

async function main() {
  const db = new PrismaService()
  try {
    const configs = new ConfigRepository(db)
    const settings = new ConfigDomainService(configs, new InstanceConfigDomainService(configs, new ConfigService()))
    const eraser = new CustomerEraserService(new CustomerErasureRepository(db, new LocationRepository(db)), settings)
    const { months, due, waiting } = await eraser.dryRun()
    console.log(`customer-details-retention (${months} months): would erase the customer from ${due} deliveries`)
    console.log(
      `waiting on an open case: ${waiting.count}` +
        (waiting.oldestEndedAt ? `, the oldest ended ${waiting.oldestEndedAt.toISOString()}` : '')
    )
  } finally {
    await db.$disconnect()
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
