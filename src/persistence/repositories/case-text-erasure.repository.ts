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

export type EventWithNote = Pick<DeliveryEvent, 'id' | 'messageCode' | 'messageParams'>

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
    take: number
  ): Promise<{ id: string; photoKey: string | null }[]> {
    return this.prisma.complaint.findMany({
      where: { ...complaintTextDue(cutoff), ...(afterId ? { id: { gt: afterId } } : {}) },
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

  async eraseReviewRequests(cutoff: Date, now: Date): Promise<number> {
    const data = { ...ERASED_REVIEW_REQUEST_TEXT, textErasedAt: now }
    return (await this.prisma.reviewRequest.updateMany({ where: reviewRequestTextDue(cutoff), data })).count
  }

  async eraseRemovalRequests(cutoff: Date, now: Date): Promise<number> {
    const data = { ...ERASED_REMOVAL_REQUEST_TEXT, textErasedAt: now }
    return (await this.prisma.deliveryRemovalRequest.updateMany({ where: removalRequestTextDue(cutoff), data })).count
  }

  async eraseSplitRequests(cutoff: Date, now: Date): Promise<number> {
    const data = { ...ERASED_SPLIT_REQUEST_TEXT, textErasedAt: now }
    return (await this.prisma.splitRequest.updateMany({ where: splitRequestTextDue(cutoff), data })).count
  }

  async eraseDeliveryIssues(cutoff: Date, now: Date): Promise<number> {
    const data = { ...ERASED_DELIVERY_ISSUE_TEXT, textErasedAt: now }
    return (await this.prisma.deliveryIssue.updateMany({ where: deliveryIssueTextDue(cutoff), data })).count
  }

  async eraseProductReports(cutoff: Date, now: Date): Promise<number> {
    const data = { ...ERASED_PRODUCT_REPORT_TEXT, textErasedAt: now }
    return (await this.prisma.productReport.updateMany({ where: productReportTextDue(cutoff), data })).count
  }

  async eraseSosIncidents(cutoff: Date, now: Date): Promise<number> {
    const data = { ...ERASED_SOS_INCIDENT_TEXT, textErasedAt: now }
    return (await this.prisma.sosIncident.updateMany({ where: sosIncidentTextDue(cutoff), data })).count
  }

  // ---- Event notes ----

  // The next events older than the cutoff that still hold someone's own words, by id after `afterId`. An event with no
  // code is from before spec 0054: it exists only on dev and is left as it is.
  // `->>` reads one value of a Json column as text.
  async findEventNotesDue(cutoff: Date, afterId: string | null, take: number): Promise<EventWithNote[]> {
    return this.prisma.$queryRaw<EventWithNote[]>`
      SELECT "id", "messageCode", "messageParams" FROM "DeliveryEvent"
      WHERE ${this.eventNoteDue(cutoff)} ${afterId ? Prisma.sql`AND "id" > ${afterId}` : Prisma.empty}
      ORDER BY "id" LIMIT ${take}
    `
  }

  // Only the two text columns change: the code, the other values, who, when and both statuses stay.
  async eraseEventNote(event: EventWithNote): Promise<void> {
    if (event.messageCode === null) return
    // A Json column is typed as any JSON; `eventText` is its only writer and always stores an object.
    const params = (event.messageParams ?? {}) as EventMessageParams
    await this.prisma.deliveryEvent.update({
      where: { id: event.id },
      data: erasedNoteText(event.messageCode, params),
    })
  }

  private eventNoteDue(cutoff: Date): Prisma.Sql {
    return Prisma.sql`"messageCode" IS NOT NULL AND "occurredAt" < ${cutoff} AND "messageParams"->>'note' <> ''`
  }

  // ---- Short reasons ----
  // They sit on records that stay, and no app promises a text there, so there is no mark that they were erased.

  async eraseCompensationMessages(cutoff: Date): Promise<number> {
    const where = { createdAt: { lt: cutoff }, message: { not: null } }
    return (await this.prisma.courierCompensation.updateMany({ where, data: { message: null } })).count
  }

  // Counted from the day the bill was undone, the day the reason was written.
  async eraseBillUndoReasons(cutoff: Date): Promise<number> {
    const where = { undoneAt: { lt: cutoff }, undoReason: { not: null } }
    return (await this.prisma.partnerBill.updateMany({ where, data: { undoReason: null } })).count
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
