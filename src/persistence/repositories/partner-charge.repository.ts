import { Injectable } from '@nestjs/common'
import {
  EnumCancelledBy,
  EnumChargeWaivedCause,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumPartnerChargeReason,
  PartnerCharge,
  Prisma,
} from '@prisma/types'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'
import { isUniqueConstraintError } from 'src/prisma.util'

export interface IPartnerChargeCreateInput {
  partnerId: string
  deliveryId: string
  amount: number // cents
  currencyCode: string
  reason: EnumPartnerChargeReason
  // On a WAITING row (spec 0036): the paid minutes, copied from the rider's award.
  waitMinutes?: number | null
}

// Spec 0110: who waived a charge, why, and whether it was their own act or a correction of who cancelled.
export interface IPartnerChargeWaiver {
  cause: EnumChargeWaivedCause
  waivedByUserId: string
  waivedByLabel: string
  reason: string
}

// What restaurants owe the co-op (spec 0015). Written here, invoiced later by the payments rows.
// Spec 0110: a waived charge (`waivedAt` set) no longer counts. Every reader must tell the two apart.
@Injectable()
export class PartnerChargeRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // The charge for this delivery's cancellation, waived or not, or null.
  // `tx`: the transaction to read in; left out, the read stands alone.
  async findByDeliveryId(
    deliveryId: string,
    tx: Prisma.TransactionClient = this.prisma
  ): Promise<PartnerCharge | null> {
    return tx.partnerCharge.findUnique({ where: { cancellationOf: deliveryId } })
  }

  // Spec 0110: any charge by its own id, with who cancelled its order now. An unknown id throws Prisma's "not found",
  // which HttpExceptionFilter answers as 404.
  async findWithCancelOrThrow(id: string) {
    return this.prisma.partnerCharge.findUniqueOrThrow({
      where: { id },
      include: { delivery: { select: { cancelledBy: true } } },
    })
  }

  // Spec 0110: this delivery's cancellation charge with the bill it is on, if any, so the page can name that bill.
  async findCancellationChargeWithBill(deliveryId: string) {
    return this.prisma.partnerCharge.findUnique({
      where: { cancellationOf: deliveryId },
      include: { bill: { select: { id: true, reference: true, createdAt: true, month: true, partnerId: true } } },
    })
  }

  // Spec 0110 (AC-6, AC-8): takes a charge back, only while it counts and no bill covers it. Answers whether it did.
  // One statement checks and writes, so of two acts at the same moment only one can match.
  async waiveIfUnbilled(id: string, waiver: IPartnerChargeWaiver, tx: Prisma.TransactionClient): Promise<boolean> {
    const waived = await tx.partnerCharge.updateMany({
      where: { id, billId: null, invoicedAt: null, waivedAt: null },
      data: {
        waivedAt: new Date(),
        waivedCause: waiver.cause,
        waivedByUserId: waiver.waivedByUserId,
        waivedByLabel: waiver.waivedByLabel,
        waiveReason: waiver.reason,
      },
    })
    return waived.count === 1
  }

  // Spec 0110 (AC-2, AC-7): the charge counts again, only while it is still the waiver that was read (`waivedAt`).
  async putBackIfWaived(id: string, waivedAt: Date, tx: Prisma.TransactionClient): Promise<boolean> {
    const putBack = await tx.partnerCharge.updateMany({
      where: { id, waivedAt },
      data: { waivedAt: null, waivedCause: null, waivedByUserId: null, waivedByLabel: null, waiveReason: null },
    })
    return putBack.count === 1
  }

  // Row 243: this restaurant's cancellation charges for these deliveries, by delivery id, in one read
  // (so a list of orders costs one query). A waived one comes with its `waivedAt` (spec 0110). The partnerId condition means a restaurant never reads another
  // restaurant's charge, even if it named that restaurant's delivery id.
  async findCancellationChargesForPartner(
    partnerId: string,
    deliveryIds: string[]
  ): Promise<Map<string, PartnerCancellationCharge>> {
    const charges = new Map<string, PartnerCancellationCharge>()
    if (deliveryIds.length === 0) return charges
    const rows = await this.prisma.partnerCharge.findMany({
      where: { partnerId, cancellationOf: { in: deliveryIds }, reason: EnumPartnerChargeReason.CANCELLATION },
      select: { deliveryId: true, amount: true, currencyCode: true, reason: true, waivedAt: true },
    })
    for (const row of rows) {
      const { amount, currencyCode, reason, waivedAt } = row
      charges.set(row.deliveryId, { amount, currencyCode, reason, waivedAt })
    }
    return charges
  }

  // The sweep's and the cancel's own charge: written once per delivery, and only while the restaurant is still the one
  // who cancelled (spec 0110, AC-8). Answers the delivery's charge, waived or not, or null when who cancelled has been
  // corrected since the caller read it.
  // The first write changes nothing: it takes the delivery's row lock, so a correction and this charge run one after the
  // other. A plain insert would not wait for the correction. With the lock held, look first and then write, so the
  // unique key is never hit (Postgres refuses every query after an error inside a transaction).
  async createOnce(input: IPartnerChargeCreateInput): Promise<PartnerCharge | null> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await lockIfCancelledByRestaurant(input.deliveryId, tx)
      if (!locked) return null
      return (await this.findByDeliveryId(input.deliveryId, tx)) ?? (await this.createCancellationCharge(input, tx))
    })
  }

  // Inside a transaction that already holds the delivery's row lock. `id` when the caller has chosen it (its event names it).
  async createCancellationCharge(
    input: IPartnerChargeCreateInput & { id?: string },
    tx: Prisma.TransactionClient
  ): Promise<PartnerCharge> {
    return tx.partnerCharge.create({ data: { ...input, cancellationOf: input.deliveryId } })
  }

  // Spec 0033: one wait's charge, once.
  async createWaitChargeOnce(input: IPartnerChargeCreateInput & { waitOf: string }): Promise<PartnerCharge> {
    try {
      return await this.prisma.partnerCharge.create({ data: input })
    } catch (error) {
      if (error instanceof Error && isUniqueConstraintError(error)) {
        const existing = await this.prisma.partnerCharge.findUnique({ where: { waitOf: input.waitOf } })
        if (existing) return existing
      }
      throw error
    }
  }

  // Spec 0047 (AC-3): the split wait's charge, once per split request.
  async createSplitWaitChargeOnce(input: IPartnerChargeCreateInput & { splitWaitOf: string }): Promise<PartnerCharge> {
    try {
      return await this.prisma.partnerCharge.create({ data: input })
    } catch (error) {
      if (error instanceof Error && isUniqueConstraintError(error)) {
        const existing = await this.prisma.partnerCharge.findUnique({ where: { splitWaitOf: input.splitWaitOf } })
        if (existing) return existing
      }
      throw error
    }
  }

  // Row 417: whether the restaurant's charge for this leg, written at the split, still counts (not waived). False for a
  // delivery that no split made.
  async splitLegChargeCounts(deliveryId: string): Promise<boolean> {
    const charge = await this.prisma.partnerCharge.findUnique({
      where: { splitLegOf: deliveryId },
      select: { waivedAt: true },
    })
    return charge !== null && charge.waivedAt === null
  }

  // Spec 0047 (cross check 5): a new leg's charge is taken back when the leg ends without ever being
  // accepted, unless it was already billed: then it stays, and `kept` names it so the caller can log it
  // (an admin undoes the bill to take it back, spec 0036). `removed` is the charge taken back, as it was before, or null.
  // Row 420: a charge that an undone bill names is waived instead of deleted, because that bill must still show what it
  // held (its line points to the charge, and the database refuses the delete).
  // Row 421: `tx` is required, so the charge can only be taken back in the transaction that also saves its event.
  async deleteUnbilledSplitLegCharge(
    legDeliveryId: string,
    tx: Prisma.TransactionClient
  ): Promise<{ removed: PartnerCharge | null; kept: PartnerCharge | null }> {
    // Two tries: an admin can waive the charge or put it back between the read and the delete (spec 0110), and the
    // caller records an event only for one that counted, so the row must go exactly as it was read.
    // The second read sees what that admin saved because Postgres's default level, READ COMMITTED, looks afresh at each
    // statement; at a stricter level the second try would not help.
    for (let attempt = 1; ; attempt++) {
      // `_count` brings the number of its bill lines in the same read, so nothing can change between the two.
      const charge = await tx.partnerCharge.findUnique({
        where: { splitLegOf: legDeliveryId },
        include: { _count: { select: { billLines: true } } },
      })
      if (!charge) return { removed: null, kept: null }
      if (charge.billId) return { removed: null, kept: charge }
      const asRead = { id: charge.id, billId: null, waivedAt: charge.waivedAt }
      const onUndoneBill = charge._count.billLines > 0
      // Waived already, by an admin or by this method on an earlier ending: it stays as it is.
      if (onUndoneBill && charge.waivedAt) return { removed: charge, kept: null }
      const takenBack = onUndoneBill
        ? await tx.partnerCharge.updateMany({
            where: asRead,
            data: { waivedAt: new Date(), waivedCause: EnumChargeWaivedCause.LEG_ENDED },
          })
        : // Only while no bill line names it: a bill made and undone since the read is found on the second try.
          await tx.partnerCharge.deleteMany({ where: { ...asRead, billLines: { none: {} } } })
      if (takenBack.count === 1) return { removed: charge, kept: null }
      // Billed, or changed twice, between the read and the write: it stays.
      if (attempt === 2) return { removed: null, kept: charge }
    }
  }

  // Row 422: the split legs that ended from `since` to `before` while their charge still counts and is on no open bill,
  // oldest first. Only a list to look at: whether a charge should go is decided by the caller, as when the leg ended.
  async findEndedSplitLegsStillCharged(
    since: Date,
    before: Date
  ): Promise<{ deliveryId: string; status: EnumDeliveryStatus }[]> {
    const rows = await this.prisma.partnerCharge.findMany({
      where: {
        splitLegOf: { not: null },
        billId: null,
        waivedAt: null,
        delivery: {
          status: { in: [EnumDeliveryStatus.CANCELED, EnumDeliveryStatus.FAILED] },
          deliveryEvent: {
            some: {
              type: { in: [EnumDeliveryEventType.CANCELED, EnumDeliveryEventType.FAILED] },
              transitionSuccessful: true,
              createdAt: { gte: since, lte: before },
            },
          },
        },
      },
      select: { deliveryId: true, delivery: { select: { status: true } } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    return rows.map((row) => ({ deliveryId: row.deliveryId, status: row.delivery.status }))
  }

  // Row 422: whether a later try must leave this leg's charge alone: it is gone, an admin waived it since the list was
  // read, or an admin once put it back (spec 0110). `FOR UPDATE` locks the charge's row until the transaction ends, so no
  // admin can waive it, put it back or bill it between this answer and the take back. It is raw SQL because an ordinary
  // update takes a weaker lock: a bill could then add its line, and the two would wait for each other (a deadlock).
  async lockSplitLegChargeAndCheckLeaveAlone(legDeliveryId: string, tx: Prisma.TransactionClient): Promise<boolean> {
    const [charge] = await tx.$queryRaw<{ id: string; waivedAt: Date | null }[]>`
      SELECT "id", "waivedAt" FROM "PartnerCharge" WHERE "splitLegOf" = ${legDeliveryId} FOR UPDATE
    `
    if (!charge || charge.waivedAt) return true
    // The event names its charge, because the same order can have another charge that was put back.
    const putBack = await tx.deliveryEvent.findFirst({
      where: {
        deliveryId: legDeliveryId,
        type: EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK,
        messageParams: { path: ['chargeId'], equals: charge.id },
      },
      select: { id: true },
    })
    return putBack !== null
  }

  // Spec 0035: one approved removal's charge, once.
  async createRemovalChargeOnce(input: IPartnerChargeCreateInput & { removalOf: string }): Promise<PartnerCharge> {
    try {
      return await this.prisma.partnerCharge.create({ data: input })
    } catch (error) {
      if (error instanceof Error && isUniqueConstraintError(error)) {
        const existing = await this.prisma.partnerCharge.findUnique({ where: { removalOf: input.removalOf } })
        if (existing) return existing
      }
      throw error
    }
  }
}

// A restaurant's own cancellation charge as its order pages need it; `waivedAt` set when the co-op took it back.
export interface PartnerCancellationCharge {
  amount: number // cents
  currencyCode: string
  reason: EnumPartnerChargeReason
  waivedAt: Date | null
}

// Spec 0110: takes the delivery's row lock while the restaurant is the one who cancelled, by writing the same value
// again. False when it is not: nothing is locked, and no cancellation charge may count.
export async function lockIfCancelledByRestaurant(deliveryId: string, tx: Prisma.TransactionClient): Promise<boolean> {
  const locked = await tx.delivery.updateMany({
    where: { id: deliveryId, cancelledBy: EnumCancelledBy.RESTAURANT },
    data: { cancelledBy: EnumCancelledBy.RESTAURANT },
  })
  return locked.count === 1
}
