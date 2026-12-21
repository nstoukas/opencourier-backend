import { Prisma } from '@prisma/types'

// The one lock a settings save holds (InstanceConfigDomainService) and that a privacy notice approval, or the start of
// a new notice draft, takes too (PrivacyNoticeRepository). Both sides call this function, so they can never drift onto
// two different keys and quietly stop waiting for each other. Released when the transaction ends.
export async function takeSettingsLock(tx: Prisma.TransactionClient): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('instance-config-save'))`
}
