import { Injectable } from '@nestjs/common'
import { CourierCompensation, EnumCourierCompensationReason, Prisma } from '@prisma/types'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'
import { isUniqueConstraintError } from 'src/prisma.util'
import {
  ICourierCompensationRepository,
  ICourierCompensationCreateInput,
} from 'src/domains/delivery-event/interfaces/ICourierCompensationRepository'

@Injectable()
export class CourierCompensationRepository extends EntityRepository implements ICourierCompensationRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // `tx` (spec 0068): a caller's transaction, so a payout and its pay event commit together.
  async create(input: ICourierCompensationCreateInput, tx: Prisma.TransactionClient = this.prisma): Promise<CourierCompensation> {
    return tx.courierCompensation.create({
      data: input,
    })
  }

  // Spec 0070 (AC-2): the payouts behind the jobs taken from this rider: Reassign awards by id, stop payouts by the return
  // that earned them. Only this rider's rows, whatever their settled mark (the card shows what was paid).
  async findTakenAwayPayouts(courierId: string, awardIds: string[], stopReturnIds: string[]) {
    if (awardIds.length === 0 && stopReturnIds.length === 0) return []
    return this.prisma.courierCompensation.findMany({
      where: {
        courierId,
        OR: [
          ...(awardIds.length > 0
            ? [{ id: { in: awardIds }, reason: EnumCourierCompensationReason.REASSIGNMENT }]
            : []),
          ...(stopReturnIds.length > 0
            ? [{ stopReturnOf: { in: stopReturnIds }, reason: EnumCourierCompensationReason.DISPATCH_STOP }]
            : []),
        ],
      },
      select: { id: true, amount: true, stopReturnOf: true },
    })
  }

  // Spec 0068 (AC-3): a rider's payouts for this delivery that a drop off by that same rider may settle: stop and
  // Reassign payouts not settled yet, oldest first. Which Reassign rows really stand is the caller's check.
  async findUnsettledTakenAwayPayouts(
    deliveryId: string,
    courierId: string,
    tx: Prisma.TransactionClient = this.prisma
  ): Promise<CourierCompensation[]> {
    return tx.courierCompensation.findMany({
      where: {
        deliveryId,
        courierId,
        settledAt: null,
        reason: { in: [EnumCourierCompensationReason.DISPATCH_STOP, EnumCourierCompensationReason.REASSIGNMENT] },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
  }

  // Spec 0068 (AC-3, AC-7): marks one payout settled, only if nobody settled it first. True when this call did.
  async markSettled(id: string, at: Date, tx: Prisma.TransactionClient = this.prisma): Promise<boolean> {
    const { count } = await tx.courierCompensation.updateMany({ where: { id, settledAt: null }, data: { settledAt: at } })
    return count === 1
  }

  // Spec 0068 (AC-7): orders dropped off in the last day (their drop off time, `dropoffReadyAt`, so an old order touched
  // later is not swept) with a successful DROPPED_OFF on the trail (a half written drop off pays nothing, so nothing is
  // settled against it), whose rider still has an unsettled stop or Reassign payout on them. Ids and riders only, at most
  // 200 a minute, oldest first, like the other sweeps.
  async findDeliveredWithUnsettledTakenAwayPayouts(since: Date): Promise<Array<{ deliveryId: string; courierId: string }>> {
    const rows = await this.prisma.courierCompensation.findMany({
      where: {
        settledAt: null,
        reason: { in: [EnumCourierCompensationReason.DISPATCH_STOP, EnumCourierCompensationReason.REASSIGNMENT] },
        delivery: {
          status: 'DROPPED_OFF',
          dropoffReadyAt: { gte: since },
          deliveryEvent: { some: { type: 'DROPPED_OFF', transitionSuccessful: true } },
        },
      },
      select: { deliveryId: true, courierId: true, delivery: { select: { courierId: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 200,
    })
    // Only the rider who delivered it: another rider's payout on the same order is never settled.
    const pairs = rows.filter((row) => row.delivery.courierId === row.courierId)
    const seen = new Set<string>()
    return pairs
      .filter((row) => {
        const key = `${row.deliveryId}|${row.courierId}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .map((row) => ({ deliveryId: row.deliveryId, courierId: row.courierId }))
  }

  // The award for a delivery's cancellation, or null (spec 0015).
  async findCancellationAward(deliveryId: string): Promise<CourierCompensation | null> {
    return this.prisma.courierCompensation.findUnique({ where: { cancellationOf: deliveryId } })
  }

  // Spec 0047 (AC-3), row 265: the split wait's pay for one split request, or null. The save itself is
  // DeliveryEventService.savePayoutWithRecord, with its event; this reads the row a refused duplicate points at.
  async findSplitWaitPay(splitWaitOf: string): Promise<CourierCompensation | null> {
    return this.prisma.courierCompensation.findUnique({ where: { splitWaitOf } })
  }

  // Row 265: the five `create...Once` methods below have no caller in the server any more. Each payout is now
  // saved with its event in one transaction (DeliveryEventService.savePayoutWithRecord, through `create` with
  // `tx`), and a refused duplicate is read back there. They stay only because existing tests call them and
  // this build writes no tests; delete them with those tests when row 265's tests are written.
  // Writes the cancellation award once. A second writer (the sweep racing the inline award) hits
  // the unique key and gets the row that is already there instead.
  async createCancellationAwardOnce(input: ICourierCompensationCreateInput & { cancellationOf: string }) {
    try {
      return await this.create(input)
    } catch (error) {
      if (error instanceof Error && isUniqueConstraintError(error)) {
        const existing = await this.findCancellationAward(input.cancellationOf)
        if (existing) return existing
      }
      throw error
    }
  }

  // Writes one wait's pay once (spec 0033). A second writer gets the row that is already there.
  async createWaitPayOnce(input: ICourierCompensationCreateInput & { waitOf: string }): Promise<CourierCompensation> {
    try {
      return await this.create(input)
    } catch (error) {
      if (error instanceof Error && isUniqueConstraintError(error)) {
        const existing = await this.prisma.courierCompensation.findUnique({ where: { waitOf: input.waitOf } })
        if (existing) return existing
      }
      throw error
    }
  }

  // Spec 0047 (AC-3): the wait while dispatch split the order, paid once per split request.
  async createSplitWaitPayOnce(
    input: ICourierCompensationCreateInput & { splitWaitOf: string }
  ): Promise<CourierCompensation> {
    try {
      return await this.create(input)
    } catch (error) {
      if (error instanceof Error && isUniqueConstraintError(error)) {
        const existing = await this.prisma.courierCompensation.findUnique({ where: { splitWaitOf: input.splitWaitOf } })
        if (existing) return existing
      }
      throw error
    }
  }

  // Writes a removal's pay once (spec 0035). A second writer gets the row that is already there.
  async createRemovalPayOnce(
    input: ICourierCompensationCreateInput & { removalOf: string }
  ): Promise<CourierCompensation> {
    try {
      return await this.create(input)
    } catch (error) {
      if (error instanceof Error && isUniqueConstraintError(error)) {
        const existing = await this.prisma.courierCompensation.findUnique({ where: { removalOf: input.removalOf } })
        if (existing) return existing
      }
      throw error
    }
  }

  // Spec 0035: the return trip's pay for a delivery, or null.
  async findReturnTripAward(deliveryId: string): Promise<CourierCompensation | null> {
    return this.prisma.courierCompensation.findUnique({ where: { returnOf: deliveryId } })
  }

  // Writes one return trip's pay once (spec 0035).
  async createReturnTripPayOnce(
    input: ICourierCompensationCreateInput & { returnOf: string }
  ): Promise<CourierCompensation> {
    try {
      return await this.create(input)
    } catch (error) {
      if (error instanceof Error && isUniqueConstraintError(error)) {
        const existing = await this.findReturnTripAward(input.returnOf)
        if (existing) return existing
      }
      throw error
    }
  }

  // Spec 0033: every wait already paid on this delivery.
  async findWaitAwards(deliveryId: string): Promise<CourierCompensation[]> {
    return this.prisma.courierCompensation.findMany({
      where: { deliveryId, waitOf: { not: null } },
      orderBy: { createdAt: 'asc' },
    })
  }

  // Used only to undo an award that was written moments earlier for a reassignment that
  // then did not take effect. Prisma throws P2025 if the row is already gone; the caller
  // catches that and logs it rather than failing the request.
  async deleteById(id: string): Promise<void> {
    await this.prisma.courierCompensation.delete({
      where: { id },
    })
  }
}
