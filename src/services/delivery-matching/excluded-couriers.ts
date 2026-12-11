import { Logger } from '@nestjs/common'
import { CacheService } from '../cache/cache.service'
import { getRejectedCourierIds } from '../cache/rejected-couriers'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { errorSummaryForLog } from 'src/utils/errorForLog'

// Spec 0069 (AC-1): the riders automatic matching must leave out for this delivery: its skip list (declines, expiries,
// for the co-op's skip time) and every rider an admin withdrew it from (for the order's life, read from the trail). Every
// matching path reads its exclusions here, never the skip list alone.
// A skip list read that fails (Redis down, spec 0061) still returns the trail's riders; a trail read that fails throws, so
// no offer is made and the backstop tries again (a withdraw must never be lost to an error).
export async function excludedCourierIds(
  cacheService: CacheService,
  deliveryEventRepository: DeliveryEventRepository,
  deliveryId: string,
  logger: Logger
): Promise<{ all: string[]; withdrawn: string[] }> {
  const withdrawn = await deliveryEventRepository.findWithdrawnCourierIds(deliveryId)
  let skipped: string[] = []
  try {
    skipped = await getRejectedCourierIds(cacheService, deliveryId)
  } catch (error) {
    logger.warn(
      `The skip list of delivery ${deliveryId} could not be read; matching leaves out only withdrawn riders: ${errorSummaryForLog(error)}`
    )
  }
  return { all: [...new Set([...skipped, ...withdrawn])], withdrawn }
}
