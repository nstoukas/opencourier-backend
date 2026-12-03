import { Injectable, Logger } from '@nestjs/common'
import { DISPATCH_STOP_NOTICE_WAIT_MS } from 'src/constants'
import { DispatchStop } from '@prisma/types'
import { stoppedSentence } from 'src/domains/dispatch-stop/dispatch-stop-time'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { OfferPushService } from 'src/services/pushNotification/offer-push.service'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { DispatchStopNoticeKind, DispatchStopNoticeMessage } from 'src/shared-types/notification'
import { errorSummaryForLog } from 'src/utils/errorForLog'

// Row 207 (spec 0014's follow up): tells every Online rider at once that dispatch has stopped, and again when it
// restarts, through the live connection and a push (value 3: a rider out riding learns it now, not when no offer
// comes). It only sends: it never writes the stop's row or any delivery, so the stop's own record is unchanged.
@Injectable()
export class DispatchStopNoticeService {
  private readonly logger = new Logger(DispatchStopNoticeService.name)

  // Nest's dependency injection hands each of these in; the dispatcher is Socket.IO's or Ably's, whichever this
  // instance runs (both implement WebsocketDispatcher).
  constructor(
    private readonly courierRepository: CourierRepository,
    private readonly websocketDispatcher: WebsocketDispatcher,
    private readonly offerPushService: OfferPushService
  ) {}

  // The rider's own sentence for a stop that is on: the same one the Home banner reads from `dispatch-state`.
  stopped(stop: DispatchStop, now: Date): Promise<number> {
    const sentence = stoppedSentence('RIDER', stop, now)
    return this.send(this.message('STOPPED', stop.id, now, sentence))
  }

  // No sentence: the phone says "dispatch is on again" in the rider's language.
  restarted(stop: DispatchStop, now: Date): Promise<number> {
    return this.send(this.message('RESTARTED', stop.id, now, null))
  }

  // Sends to every Online rider, all at once, and answers how many riders it tried. Never throws, and waits at most
  // DISPATCH_STOP_NOTICE_WAIT_MS for the sends (they carry on behind): a notice that fails or hangs must never stop
  // or hold up the stop's own work (row 207 review).
  private async send(message: DispatchStopNoticeMessage): Promise<number> {
    let riders: Array<{ id: string; userId: string }>
    try {
      riders = await this.courierRepository.findOnlineForNotice()
    } catch (error) {
      this.logger.error(`Could not read the Online riders for stop ${message.stopId}: ${errorSummaryForLog(error)}`)
      return 0
    }

    // allSettled waits for every rider and never rejects, so one rider's failure does not skip the others.
    // Both dispatchers and the push catch their own errors; this is the last guard.
    const sends = Promise.allSettled(
      riders.flatMap((rider) => [
        Promise.resolve().then(() => this.websocketDispatcher.sendDispatchStopNotice(rider.userId, message)),
        this.offerPushService.sendDispatchStopNotice(rider.id, message),
      ])
    ).then((results) => {
      const failed = results.filter((result) => result.status === 'rejected').length
      if (failed > 0) this.logger.warn(`${failed} dispatch stop notice sends failed for stop ${message.stopId}`)
    })

    // Whichever comes first: every send settled, or the wait ran out. The timer is cleared either way, so it never
    // keeps the process (or a test) waiting.
    let timer: NodeJS.Timeout | undefined
    const waitRanOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), DISPATCH_STOP_NOTICE_WAIT_MS)
    })
    const outcome = await Promise.race([sends.then(() => 'done' as const), waitRanOut])
    clearTimeout(timer)
    if (outcome === 'timeout') {
      this.logger.warn(
        `Dispatch stop ${message.stopId}: notices still sending after ${DISPATCH_STOP_NOTICE_WAIT_MS} ms; going on`
      )
    }

    // Counts only, never who (value 5).
    this.logger.log(`Dispatch stop ${message.stopId}: ${message.kind} notice tried for ${riders.length} Online riders`)
    return riders.length
  }

  private message(
    kind: DispatchStopNoticeKind,
    stopId: string,
    now: Date,
    sentence: ReturnType<typeof stoppedSentence> | null
  ): DispatchStopNoticeMessage {
    return {
      kind,
      stopId,
      message: sentence?.message ?? null,
      messageCode: sentence?.code ?? null,
      messageParams: sentence?.params ?? {},
      sentAt: now.toISOString(),
    }
  }
}
