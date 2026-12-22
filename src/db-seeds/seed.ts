import { seedCouriers } from './couriers'
import { seedAdminUser } from './admin'
import { seedPartnerUser } from './partner'
import { seedInitialInstanceConfig } from './instance-config'
import { errorForConsole } from '../utils/errorForLog'
import { UtcPrismaClient } from '../services/prisma/utc-prisma-client'

const prisma = new UtcPrismaClient()

async function seed() {
  await seedCouriers(prisma)
  await seedAdminUser(prisma)
  await seedPartnerUser(prisma)
  await seedInitialInstanceConfig(prisma)
}

seed()
  .then(async () => {
    await prisma.$disconnect()
  })
  .catch(async (e) => {
    console.error(errorForConsole(e))
    await prisma.$disconnect()
    process.exit(1)
  })
