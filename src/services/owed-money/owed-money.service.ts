import { Injectable, Logger } from '@nestjs/common'
import { EnumCancelledBy, EnumCourierCompensationReason } from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { endedWaits, isMarkedWaitWhole, waitOfKey } from 'src/domains/delivery/wait-pay'
import { returnTripPay } from 'src/domains/delivery/return-trip-pay'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { OwedMoneyRepository } from 'src/persistence/repositories/owed-money.repository'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { OWED_MONEY_KINDS, OwedMoneyItem, OwedMoneyKind } from './owed-money'

// Spec 0109: the one place that says what money is still unfinished. The hourly check settles exactly what it answers,
// and the dispatch board shows it, so the two can never disagree about what "owed" means.
@Injectable()
export class OwedMoneyService {
  private readonly logger = new Logger(OwedMoneyService.name)

  constructor(
    private readonly owedMoneyRepository: OwedMoneyRepository,
    private readonly deliveryEventRepository: DeliveryEventRepository,
    private readonly configDomainService: ConfigDomainService
  ) {}

  // Everything unfinished that was earned from `from` to `to`, all six kinds.
  async findUnfinished(from: Date, to: Date): Promise<OwedMoneyItem[]> {
    const items: OwedMoneyItem[] = []
    for (const kind of OWED_MONEY_KINDS) items.push(...(await this.findUnfinishedOfKind(kind, from, to)))
    return items
  }

  // One kind, oldest first. Throws when it cannot be read.
  async findUnfinishedOfKind(kind: OwedMoneyKind, from: Date, to: Date): Promise<OwedMoneyItem[]> {
    switch (kind) {
      case 'CANCELLATION':
        return this.cancellations(from, to)
      case 'WAIT':
        return this.waits(from, to)
      case 'SPLIT_WAIT':
        return this.splitWaits(from, to)
      case 'REMOVAL':
        return this.removals(from, to)
      case 'RETURN_TRIP':
        return this.returnTrips(from, to)
      case 'TAKEN_AWAY':
        return this.takenAwayPayouts(from, to)
    }
  }

  private async cancellations(from: Date, to: Date): Promise<OwedMoneyItem[]> {
    const rows = await this.owedMoneyRepository.findCancellations(from, to)
    return rows.flatMap((row) => {
      // The query asks for a time, so it is never null here; this tells TypeScript so.
      if (!row.cancelledAt) return []
      // The rule settleCancellation follows: only this rider's own removal, approved after pickup for an unpaid reason,
      // takes the award away. An earlier rider's removal says nothing about this one's pay.
      const paysNothing = row.removalRequests.some((request) => request.courierId === row.courierId)
      const ridersPay = row.courierId !== null && !paysNothing
      const riderOwed = ridersPay && row.courierCompensations.length === 0
      const eventMissing = ridersPay && row.deliveryEvent.length === 0
      const chargeMissing =
        row.cancelledBy === EnumCancelledBy.RESTAURANT && row.partnerId !== null && row.partnerCharges.length === 0
      if (!riderOwed && !eventMissing && !chargeMissing) return []
      return [item('CANCELLATION', row.id, row.cancelledAt, riderOwed, row.courierId)]
    })
  }

  private async waits(from: Date, to: Date): Promise<OwedMoneyItem[]> {
    const rows = await this.owedMoneyRepository.findWaits(from, to)
    const items: OwedMoneyItem[] = []
    for (const row of rows) {
      if (!row.waitPayOwedAt) continue
      const paid = await this.isMarkedWaitPaid(row.id, row.waitPayOwedAt, row.courierCompensations)
      items.push(item('WAIT', row.id, row.waitPayOwedAt, !paid, null))
    }
    return items
  }

  // Row 405: an order can have the paid waits of two riders, so only the award of the marked wait itself counts: the
  // newest wait that ended by the time of the mark. When the trail cannot be read or does not show that wait whole, the
  // rider counts as still owed: a person had better look.
  private async isMarkedWaitPaid(deliveryId: string, markedAt: Date, awards: { waitOf: string | null }[]) {
    try {
      const events = await this.deliveryEventRepository.findWaitEvents(deliveryId)
      if (!isMarkedWaitWhole(events, markedAt)) return false
      const marked = endedWaits(events)
        .filter((wait) => wait.endedAt <= markedAt)
        .pop()
      return !!marked && awards.some((award) => award.waitOf === waitOfKey(deliveryId, marked.endEventId))
    } catch (error) {
      this.logger.error(`Could not read the waits of delivery ${deliveryId}: ${errorSummaryForLog(error)}`)
      return false
    }
  }

  private async splitWaits(from: Date, to: Date): Promise<OwedMoneyItem[]> {
    const rows = await this.owedMoneyRepository.findSplitWaits(from, to)
    const paid = await this.owedMoneyRepository.findPaidRequestIds(
      'splitWaitOf',
      rows.map((row) => row.id)
    )
    return rows.flatMap((row) => {
      const earnedAt = row.answeredAt ?? row.waitOwedAt
      if (!earnedAt) return []
      return [
        item('SPLIT_WAIT', row.deliveryId, earnedAt, !paid.has(row.id), row.courierId, row.id, row.answeredByUserId),
      ]
    })
  }

  private async removals(from: Date, to: Date): Promise<OwedMoneyItem[]> {
    const rows = await this.owedMoneyRepository.findRemovals(from, to)
    const paid = await this.owedMoneyRepository.findPaidRequestIds(
      'removalOf',
      rows.map((row) => row.id)
    )
    return rows.flatMap((row) => {
      if (!row.decidedAt) return []
      // After pickup the order was cancelled, and the cancellation says whether the rider is owed.
      const riderOwed = !row.afterPickup && row.paidToRider && !paid.has(row.id)
      return [item('REMOVAL', row.deliveryId, row.decidedAt, riderOwed, row.courierId, row.id, row.decidedByUserId)]
    })
  }

  private async returnTrips(from: Date, to: Date): Promise<OwedMoneyItem[]> {
    const rows = await this.owedMoneyRepository.findReturnTrips(from, to)
    if (rows.length === 0) return []
    const percentAt = await this.configDomainService.instanceConfig.getReturnTripPayPercentSince(from)
    return rows.flatMap((row) => {
      if (!row.foodOutcomeAt) return []
      const riderOwed = row.courierCompensations.length === 0
      // A trip worth 0 is never written, so it is not owed.
      if (riderOwed && returnTripPay(row.delivery.distanceFee, percentAt(row.foodOutcomeAt)) <= 0) return []
      return [item('RETURN_TRIP', row.id, row.foodOutcomeAt, riderOwed, row.courierId)]
    })
  }

  private async takenAwayPayouts(from: Date, to: Date): Promise<OwedMoneyItem[]> {
    const rows = await this.owedMoneyRepository.findTakenAwayPayouts(from, to)
    // By delivery: an order with two such payouts is settled, and shown, once.
    const items = new Map<string, OwedMoneyItem>()
    for (const row of rows) {
      if (items.has(row.deliveryId) || !row.delivery.dropoffReadyAt) continue
      if (row.reason === EnumCourierCompensationReason.REASSIGNMENT) {
        // A Reassign payout counts only when its reassign landed (spec 0068), and only then is there one to settle.
        // One order that cannot be read is skipped, not the whole list (AC-2); the next run asks again.
        try {
          const standing = await this.deliveryEventRepository.findStandingReassignAwardIds(row.deliveryId)
          if (!standing.has(row.id)) continue
        } catch (error) {
          this.logger.error(`Could not read the reassigns of delivery ${row.deliveryId}: ${errorSummaryForLog(error)}`)
          continue
        }
      }
      items.set(row.deliveryId, item('TAKEN_AWAY', row.deliveryId, row.delivery.dropoffReadyAt, false, row.courierId))
    }
    return [...items.values()]
  }
}

function item(
  kind: OwedMoneyKind,
  deliveryId: string,
  earnedAt: Date,
  riderOwed: boolean,
  courierId: string | null,
  requestId: string | null = null,
  adminUserId: string | null = null
): OwedMoneyItem {
  return { kind, deliveryId, earnedAt, riderOwed, courierId, requestId, adminUserId }
}
