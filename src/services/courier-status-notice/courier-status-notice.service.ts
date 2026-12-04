import { Injectable, Logger } from '@nestjs/common'
import { EnumCourierStatus, EnumCourierStatusChangeCause } from '@prisma/types'
import { ICourierStatusChangeResult } from 'src/domains/courier/interfaces/ICourierStatusChangeResult'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { OfferPushService } from 'src/services/pushNotification/offer-push.service'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { CourierStatusChangedMessage } from 'src/shared-types/notification'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { COURIER_STATUS_NOTICE_WAIT_MS } from 'src/constants'

// Spec 0066 (row 209, AC-6): the causes whose change the rider's phone did not make itself and can still receive. A cut
// off and a deactivation end the rider's sessions and remove their devices first, so nothing would reach them; the
// rider's own change and a seed's need no echo.
export const STATUS_NOTICE_CAUSES: readonly EnumCourierStatusChangeCause[] = [
  EnumCourierStatusChangeCause.ADMIN,
  EnumCourierStatusChangeCause.LAST_CALL_ACCEPTED,
]

// Spec 0066 (row 209, AC-6): tells the rider's phone at once that the server changed their status, on the live
// connection and by a data only push, so a phone asleep stops tracking after an admin's Offline. Called after
// `changeStatus` returned (its transaction committed), by every caller whose cause is in STATUS_NOTICE_CAUSES.
@Injectable()
export class CourierStatusNoticeService {
  private readonly logger = new Logger(CourierStatusNoticeService.name)

  constructor(
    private readonly courierRepository: CourierRepository,
    private readonly websocketDispatcher: WebsocketDispatcher,
    private readonly offerPushService: OfferPushService
  ) {}

  // Never throws: a notice that cannot be sent is logged by ids and status, and the status change stands.
  async afterChange(
    courierId: string,
    toStatus: EnumCourierStatus,
    cause: EnumCourierStatusChangeCause,
    result: ICourierStatusChangeResult
  ): Promise<void> {
    if (!result.changed || !STATUS_NOTICE_CAUSES.includes(cause)) return
    try {
      const courier = await this.courierRepository.findByIdOrThrow(courierId)
      const message: CourierStatusChangedMessage = {
        status: toStatus,
        changedAt: (result.changedAt ?? new Date()).toISOString(),
      }
      // Both copies at once; one failing never stops the other (`allSettled` waits for both and never rejects). Each copy
      // is wrapped in `Promise.resolve().then(...)`, so even a throw before its promise exists becomes a failure here.
      // The failure log is attached to the sends themselves, so a copy that fails after the wait below is still logged.
      const sends = Promise.allSettled([
        Promise.resolve().then(() => this.websocketDispatcher.sendCourierStatusChanged(courier.userId, message)),
        Promise.resolve().then(() => this.offerPushService.sendCourierStatusChanged(courierId, message)),
      ]).then(([live, push]) => {
        // A copy that failed is logged by the courier's id and the status, never dropped silently (agy, row 209).
        if (live.status === 'rejected') {
          this.logger.warn(`Live status message for courier ${courierId} (${toStatus}) failed: ${errorSummaryForLog(live.reason)}`)
        }
        if (push.status === 'rejected') {
          this.logger.warn(`Status push for courier ${courierId} (${toStatus}) failed: ${errorSummaryForLog(push.reason)}`)
        }
      })
      // Bounded (row 209 review): callers, a rider's accept among them, never wait on a slow push longer than this. The
      // copies carry on after the wait ends.
      // `ReturnType<typeof setTimeout>`: "whatever setTimeout returns", the timer's handle, kept to clear it.
      let timer: ReturnType<typeof setTimeout> | undefined
      const outcome = await Promise.race([
        sends.then(() => 'DONE' as const),
        new Promise<'TIMED_OUT'>((resolve) => {
          timer = setTimeout(() => resolve('TIMED_OUT'), COURIER_STATUS_NOTICE_WAIT_MS)
        }),
      ])
      clearTimeout(timer)
      if (outcome === 'TIMED_OUT') {
        this.logger.warn(`Status message for courier ${courierId} (${toStatus}) still sending after ${COURIER_STATUS_NOTICE_WAIT_MS} ms`)
      }
    } catch (error) {
      this.logger.warn(`Could not send the status change of courier ${courierId} (${toStatus}): ${errorSummaryForLog(error)}`)
    }
  }
}
