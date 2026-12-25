import { Injectable } from '@nestjs/common'
import { DeliveryEvent, Prisma } from '@prisma/types'
import {
  complaintTextDue,
  deliveryIssueTextDue,
  ERASED_COMPLAINT_TEXT,
  ERASED_DELIVERY_ISSUE_TEXT,
  ERASED_PRODUCT_REPORT_TEXT,
  ERASED_REMOVAL_REQUEST_TEXT,
  ERASED_REVIEW_REQUEST_TEXT,
  ERASED_SOS_INCIDENT_TEXT,
  ERASED_SPLIT_REQUEST_TEXT,
  productReportTextDue,
  removalRequestTextDue,
  reviewRequestTextDue,
  sosIncidentTextDue,
  splitRequestTextDue,
} from 'src/domains/privacy/closed-cases'
import { erasedNoteText } from 'src/domains/privacy/event-notes'
import { EventMessageParams } from 'src/shared-types/event-messages'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

type EventText = Pick<DeliveryEvent, 'messageCode' | 'messageParams'>

// Spec 0078 (AC-17): a request erases now what AC-7 would erase later, on one delivery only: every method that takes a
// `deliveryId` keeps to that delivery when it is given.
function ofDelivery(deliveryId: string | undefined): { deliveryId?: string } {
  return deliveryId ? { deliveryId } : {}
}

// Spec 0078 (AC-7): people's own words in closed cases, in events and in short reasons. Each `erase…` blanks everything
// that is due and answers how many rows it changed; it is one statement, so a row is blanked whole or not at all. No
// log line here: the texts are personal.
@Injectable()
export class CaseTextErasureRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // ---- Cases ----

  // The next complaints to erase, by id after `afterId`, with the key of their photo: that file goes first.
  async findComplaintsDue(
    cutoff: Date,
    afterId: string | null,
    take: number,
    deliveryId?: string
  ): Promise<{ id: string; photoKey: string | null }[]> {
    return this.prisma.complaint.findMany({
      where: { ...complaintTextDue(cutoff), ...ofDelivery(deliveryId), ...(afterId ? { id: { gt: afterId } } : {}) },
      orderBy: { id: 'asc' },
      take,
      select: { id: true, photoKey: true },
    })
  }

  async eraseComplaint(id: string, now: Date): Promise<void> {
    await this.prisma.complaint.updateMany({
      where: { id, textErasedAt: null },
      data: { ...ERASED_COMPLAINT_TEXT, textErasedAt: now },
    })
  }

  async eraseReviewRequests(cutoff: Date, now: Date, deliveryId?: string): Promise<number> {
    const data = { ...ERASED_REVIEW_REQUEST_TEXT, textErasedAt: now }
    return (await this.prisma.reviewRequest.updateMany({ where: { ...reviewRequestTextDue(cutoff), ...ofDelivery(deliveryId) }, data })).count
  }

  async eraseRemovalRequests(cutoff: Date, now: Date, deliveryId?: string): Promise<number> {
    const data = { ...ERASED_REMOVAL_REQUEST_TEXT, textErasedAt: now }
    return (await this.prisma.deliveryRemovalRequest.updateMany({ where: { ...removalRequestTextDue(cutoff), ...ofDelivery(deliveryId) }, data })).count
  }

  async eraseSplitRequests(cutoff: Date, now: Date, deliveryId?: string): Promise<number> {
    const data = { ...ERASED_SPLIT_REQUEST_TEXT, textErasedAt: now }
    return (await this.prisma.splitRequest.updateMany({ where: { ...splitRequestTextDue(cutoff), ...ofDelivery(deliveryId) }, data })).count
  }

  async eraseDeliveryIssues(cutoff: Date, now: Date, deliveryId?: string): Promise<number> {
    const data = { ...ERASED_DELIVERY_ISSUE_TEXT, textErasedAt: now }
    return (await this.prisma.deliveryIssue.updateMany({ where: { ...deliveryIssueTextDue(cutoff), ...ofDelivery(deliveryId) }, data })).count
  }

  async eraseProductReports(cutoff: Date, now: Date, deliveryId?: string): Promise<number> {
    const data = { ...ERASED_PRODUCT_REPORT_TEXT, textErasedAt: now }
    return (await this.prisma.productReport.updateMany({ where: { ...productReportTextDue(cutoff), ...ofDelivery(deliveryId) }, data })).count
  }

  async eraseSosIncidents(cutoff: Date, now: Date, deliveryId?: string): Promise<number> {
    const data = { ...ERASED_SOS_INCIDENT_TEXT, textErasedAt: now }
    return (await this.prisma.sosIncident.updateMany({ where: { ...sosIncidentTextDue(cutoff), ...ofDelivery(deliveryId) }, data })).count
  }

  // ---- Every case of one delivery, open or closed (AC-28) ----
  // Erase again after a restore: the delivery was really erased after the backup, so every case the backup holds had
  // closed by then and lost its words. The restored copy may still show one open.

  async findComplaintsOf(deliveryId: string): Promise<{ id: string; photoKey: string | null }[]> {
    return this.prisma.complaint.findMany({
      where: { deliveryId, textErasedAt: null },
      orderBy: { id: 'asc' },
      select: { id: true, photoKey: true },
    })
  }

  // Every case but the complaints, whose photos go first (findComplaintsOf, eraseComplaint).
  async eraseEveryCaseOf(deliveryId: string, now: Date): Promise<void> {
    const where = { deliveryId, textErasedAt: null }
    await this.prisma.reviewRequest.updateMany({ where, data: { ...ERASED_REVIEW_REQUEST_TEXT, textErasedAt: now } })
    await this.prisma.deliveryRemovalRequest.updateMany({
      where,
      data: { ...ERASED_REMOVAL_REQUEST_TEXT, textErasedAt: now },
    })
    await this.prisma.splitRequest.updateMany({ where, data: { ...ERASED_SPLIT_REQUEST_TEXT, textErasedAt: now } })
    await this.prisma.deliveryIssue.updateMany({ where, data: { ...ERASED_DELIVERY_ISSUE_TEXT, textErasedAt: now } })
    await this.prisma.productReport.updateMany({ where, data: { ...ERASED_PRODUCT_REPORT_TEXT, textErasedAt: now } })
    await this.prisma.sosIncident.updateMany({ where, data: { ...ERASED_SOS_INCIDENT_TEXT, textErasedAt: now } })
  }

  // ---- Event notes ----

  // The next events older than the cutoff that still hold someone's own words, as ids after `afterId`. An event with no
  // code is from before spec 0054: it exists only on dev and is left as it is.
  // `->>` reads one value of a Json column as text.
  async findEventNotesDue(
    cutoff: Date,
    afterId: string | null,
    take: number,
    deliveryId?: string
  ): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "DeliveryEvent"
      WHERE ${this.eventNoteDue(cutoff)} ${afterId ? Prisma.sql`AND "id" > ${afterId}` : Prisma.empty}
      ${deliveryId ? Prisma.sql`AND "deliveryId" = ${deliveryId}` : Prisma.empty}
      ORDER BY "id" LIMIT ${take}
    `
    return rows.map((row) => row.id)
  }

  // Only the two text columns change: the code, the other values, who, when and both statuses stay. The event is locked
  // and read again first, because the list is minutes old by now: writing that older copy back would undo what another
  // eraser did to the same event meanwhile. Answers false when the note was gone already.
  async eraseEventNote(id: string): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const [event] = await tx.$queryRaw<EventText[]>`
        SELECT "messageCode", "messageParams" FROM "DeliveryEvent" WHERE "id" = ${id} FOR UPDATE
      `
      // A Json column is typed as any JSON; `eventText` is its only writer and always stores an object.
      const params = (event?.messageParams ?? {}) as EventMessageParams
      if (!event?.messageCode || !params.note) return false
      await tx.deliveryEvent.update({ where: { id }, data: erasedNoteText(event.messageCode, params) })
      return true
    })
  }

  private eventNoteDue(cutoff: Date): Prisma.Sql {
    return Prisma.sql`"messageCode" IS NOT NULL AND "occurredAt" < ${cutoff} AND "messageParams"->>'note' <> ''`
  }

  // ---- Short reasons ----
  // They sit on records that stay, and there is no mark that they were erased.

  async eraseCompensationMessages(cutoff: Date): Promise<number> {
    const where = { createdAt: { lt: cutoff }, message: { not: null } }
    return (await this.prisma.courierCompensation.updateMany({ where, data: { message: null } })).count
  }

  // Counted from the day the bill was undone, the day the reason was written.
  async eraseBillUndoReasons(cutoff: Date): Promise<number> {
    const where = { undoneAt: { lt: cutoff }, undoReason: { not: null } }
    return (await this.prisma.partnerBill.updateMany({ where, data: { undoReason: null } })).count
  }

  // Spec 0110 (AC-11): why a restaurant's charge was waived, counted from the day it was waived. The app says "(text
  // erased)" for a waived charge with no reason, since a reason is always written. A `deliveryId` keeps to that delivery.
  async eraseWaiveReasons(cutoff: Date, deliveryId?: string): Promise<number> {
    const where = { waivedAt: { lt: cutoff }, waiveReason: { not: null }, ...ofDelivery(deliveryId) }
    return (await this.prisma.partnerCharge.updateMany({ where, data: { waiveReason: null } })).count
  }

  async eraseAvailabilityReasons(cutoff: Date): Promise<number> {
    const where = { createdAt: { lt: cutoff }, reason: { not: null } }
    return (await this.prisma.partnerAvailabilityChange.updateMany({ where, data: { reason: null } })).count
  }

  async eraseDispatchStopReasons(cutoff: Date): Promise<number> {
    const where = { createdAt: { lt: cutoff }, reasonText: { not: null } }
    return (await this.prisma.dispatchStop.updateMany({ where, data: { reasonText: null } })).count
  }

  async eraseAccountChangeReasons(cutoff: Date): Promise<number> {
    const where = { createdAt: { lt: cutoff }, reason: { not: null } }
    return (await this.prisma.courierAccountChange.updateMany({ where, data: { reason: null } })).count
  }

  // ---- The dry run ----

  async countDue(cutoff: Date): Promise<Record<string, number>> {
    const before = { createdAt: { lt: cutoff } }
    const [notes] = await this.prisma.$queryRaw<{ count: number }[]>`
      SELECT COUNT(*)::int AS "count" FROM "DeliveryEvent" WHERE ${this.eventNoteDue(cutoff)}
    `
    return {
      complaints: await this.prisma.complaint.count({ where: complaintTextDue(cutoff) }),
      'review requests': await this.prisma.reviewRequest.count({ where: reviewRequestTextDue(cutoff) }),
      'removal requests': await this.prisma.deliveryRemovalRequest.count({ where: removalRequestTextDue(cutoff) }),
      'split requests': await this.prisma.splitRequest.count({ where: splitRequestTextDue(cutoff) }),
      'rider problem reports': await this.prisma.deliveryIssue.count({ where: deliveryIssueTextDue(cutoff) }),
      'product reports': await this.prisma.productReport.count({ where: productReportTextDue(cutoff) }),
      'SOS incidents': await this.prisma.sosIncident.count({ where: sosIncidentTextDue(cutoff) }),
      'event notes': notes?.count ?? 0,
      'pay messages': await this.prisma.courierCompensation.count({ where: { ...before, message: { not: null } } }),
      'bill undo reasons': await this.prisma.partnerBill.count({
        where: { undoneAt: { lt: cutoff }, undoReason: { not: null } },
      }),
      'waived charge reasons': await this.prisma.partnerCharge.count({
        where: { waivedAt: { lt: cutoff }, waiveReason: { not: null } },
      }),
      'restaurant availability reasons': await this.prisma.partnerAvailabilityChange.count({
        where: { ...before, reason: { not: null } },
      }),
      'dispatch stop reasons': await this.prisma.dispatchStop.count({
        where: { ...before, reasonText: { not: null } },
      }),
      'account change reasons': await this.prisma.courierAccountChange.count({
        where: { ...before, reason: { not: null } },
      }),
    }
  }
}
