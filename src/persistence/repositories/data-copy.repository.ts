import { Injectable } from '@nestjs/common'
import {
  EnumChatSenderKind,
  EnumComplaintAbout,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumProductReportSource,
  Prisma,
} from '@prisma/types'
import { CopyRow, CopySection, DataCopy } from 'src/domains/privacy/data-copy'
import { whyYouFrom } from 'src/domains/matching/why-you'
import { countedCents, endLabelOf, EnumJobEndLabel, pairJobs } from 'src/domains/time-worked/worked-shifts'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

// Spec 0078 (AC-16, "What a copy holds"): one person's data, read for a copy and never stored. Other people are left
// out: no other rider, customer or admin is named, and no id of theirs is copied. Passwords, key hashes, push tokens
// and search columns are never read. `CourierCompensation.message` stays out: it can hold another rider's id.
@Injectable()
export class DataCopyRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // ---- A customer, found by deliveries, quotes and saved entries (the ids come from the search) ----

  async customerCopy(ids: {
    deliveryIds: string[]
    quoteIds: string[]
    savedCustomerIds: string[]
  }): Promise<DataCopy> {
    const deliveries = await this.prisma.delivery.findMany({
      where: { id: { in: ids.deliveryIds } },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        createdAt: true,
        status: true,
        orderReference: true,
        pickupBusinessName: true,
        pickupName: true,
        dropoffName: true,
        dropoffPhoneNumber: true,
        dropoffBusinessName: true,
        dropoffFloor: true,
        dropoffDoorbell: true,
        dropoffNotes: true,
        dropoffSellerNotes: true,
        customerNotes: true,
        dropoffLocation: { select: { formattedAddress: true } },
      },
    })
    // Only quotes nobody ordered from: an order's quote holds the same details as the order.
    const quotes = await this.prisma.deliveryQuote.findMany({
      where: { id: { in: ids.quoteIds }, Delivery: { is: null } },
      orderBy: { createdAt: 'asc' },
      select: {
        createdAt: true,
        dropoffName: true,
        dropoffPhoneNumber: true,
        partners: { select: { name: true } },
        dropoffLocation: { select: { formattedAddress: true } },
      },
    })
    const saved = await this.prisma.savedCustomer.findMany({
      where: { id: { in: ids.savedCustomerIds } },
      orderBy: { createdAt: 'asc' },
      select: {
        name: true,
        phone: true,
        formattedAddress: true,
        floor: true,
        doorbell: true,
        notes: true,
        createdAt: true,
        lastUsedAt: true,
        partner: { select: { name: true } },
      },
    })
    const complaints = await this.prisma.complaint.findMany({
      where: { deliveryId: { in: ids.deliveryIds }, about: { in: [EnumComplaintAbout.CUSTOMER] } },
      orderBy: { createdAt: 'asc' },
      select: {
        createdAt: true,
        category: true,
        text: true,
        finding: true,
        outcome: true,
        decidedAt: true,
        photoKey: true,
      },
    })

    return {
      subjectKind: 'CUSTOMER',
      sections: [
        section(
          'deliveries',
          deliveries.map((d) => ({
            date: d.createdAt,
            restaurant: d.pickupBusinessName || d.pickupName,
            order: d.orderReference,
            status: d.status,
            name: d.dropoffName,
            phone: d.dropoffPhoneNumber,
            business: d.dropoffBusinessName,
            address: d.dropoffLocation?.formattedAddress ?? null,
            floor: d.dropoffFloor,
            doorbell: d.dropoffDoorbell,
            notes: d.dropoffNotes,
            sellerNotes: d.dropoffSellerNotes,
            customerNotes: d.customerNotes.join(' · '),
          }))
        ),
        section(
          'quotes',
          quotes.map((q) => ({
            date: q.createdAt,
            restaurant: q.partners?.name ?? null,
            name: q.dropoffName,
            phone: q.dropoffPhoneNumber,
            address: q.dropoffLocation.formattedAddress,
          }))
        ),
        section(
          'savedCustomers',
          saved.map((s) => ({
            restaurant: s.partner.name,
            name: s.name,
            phone: s.phone,
            address: s.formattedAddress,
            floor: s.floor,
            doorbell: s.doorbell,
            notes: s.notes,
            date: s.createdAt,
            lastUsed: s.lastUsedAt,
          }))
        ),
        // The rider stays hidden: "a rider".
        section(
          'complaintsAboutThem',
          complaints.map((c) => ({
            date: c.createdAt,
            category: c.category,
            text: c.text,
            finding: c.finding,
            outcome: c.outcome,
            decided: c.decidedAt,
            photoHeld: c.photoKey !== null,
          }))
        ),
      ],
    }
  }

  // ---- A rider ----

  async riderCopy(courierId: string): Promise<DataCopy> {
    const rider = await this.prisma.courier.findUniqueOrThrow({
      where: { id: courierId },
      select: {
        userId: true,
        firstName: true,
        lastName: true,
        phoneNumber: true,
        status: true,
        emergencyContactName: true,
        emergencyContactPhone: true,
        createdAt: true,
        deactivatedAt: true,
        user: { select: { email: true, username: true, language: true } },
        settings: {
          select: {
            vehicleType: true,
            preferredAreas: true,
            deliveryPreferences: true,
            foodPreferences: true,
            earningGoals: true,
            deliverySpeed: true,
          },
        },
      },
    })
    const where = { courierId }
    const [statusChanges, shifts, deliveries, pay, offerReasons, complaints, reviews, removals, issues, splits, sos] =
      await Promise.all([
        this.prisma.courierStatusChange.findMany({
          where,
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true, fromStatus: true, toStatus: true, cause: true },
        }),
        this.prisma.shiftBooking.findMany({
          where,
          orderBy: { startsAt: 'asc' },
          select: { date: true, startsAt: true, endsAt: true, status: true },
        }),
        this.prisma.delivery.findMany({
          where,
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            createdAt: true,
            status: true,
            pickupBusinessName: true,
            pickupName: true,
            pay: true,
            tips: true,
            totalCompensation: true,
            currencyCode: true,
            dropoffLocation: { select: { area: true, city: true } },
          },
        }),
        this.prisma.courierCompensation.findMany({
          where,
          orderBy: { createdAt: 'asc' },
          select: {
            deliveryId: true,
            createdAt: true,
            amount: true,
            currencyCode: true,
            reason: true,
            policy: true,
            settledAt: true,
          },
        }),
        this.prisma.offerReason.findMany({
          where,
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true, kind: true, strategy: true, weights: true, values: true },
        }),
        this.prisma.complaint.findMany({
          where: { OR: [{ filerCourierId: courierId }, { aboutCourierId: courierId }] },
          orderBy: { createdAt: 'asc' },
          select: {
            createdAt: true,
            filerCourierId: true,
            category: true,
            text: true,
            riderReply: true,
            finding: true,
            outcome: true,
            decidedAt: true,
            withdrawnReason: true,
            photoKey: true,
          },
        }),
        this.prisma.reviewRequest.findMany({
          where,
          orderBy: { createdAt: 'asc' },
          select: {
            createdAt: true,
            topic: true,
            note: true,
            status: true,
            outcome: true,
            answer: true,
            answeredAt: true,
          },
        }),
        this.prisma.deliveryRemovalRequest.findMany({
          where,
          orderBy: { createdAt: 'asc' },
          select: {
            createdAt: true,
            label: true,
            labelEl: true,
            note: true,
            status: true,
            decisionNote: true,
            payAmount: true,
            decidedAt: true,
          },
        }),
        this.prisma.deliveryIssue.findMany({
          where,
          orderBy: { createdAt: 'asc' },
          select: { createdAt: true, reason: true, note: true, handledAt: true },
        }),
        this.prisma.splitRequest.findMany({
          where,
          orderBy: { createdAt: 'asc' },
          select: {
            createdAt: true,
            status: true,
            proposedLegs: true,
            finalLegs: true,
            adminNote: true,
            answeredAt: true,
          },
        }),
        this.prisma.sosIncident.findMany({
          where,
          orderBy: { startedAt: 'asc' },
          select: {
            startedAt: true,
            safeAt: true,
            closedAt: true,
            outcome: true,
            note: true,
            points: {
              orderBy: { recordedAt: 'asc' },
              select: { recordedAt: true, latitude: true, longitude: true, accuracyMetres: true },
            },
          },
        }),
      ])
    const chat = await this.chatOf({ courierId })
    const notes = await this.prisma.locationNote.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true, note: true, latitude: true, longitude: true },
    })
    const comments = await this.prisma.comment.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true, text: true },
    })
    // Why the rider flagged someone else's address note: their own words. The note itself is not theirs, so it stays out.
    const flags = await this.prisma.locationNoteFlag.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true, reason: true },
    })
    const productReports = await this.productReportsOf({
      source: EnumProductReportSource.COURIER,
      reporterUserId: rider.userId,
    })
    // When the rider accepted each delivery, in the order the server received the accepts.
    const accepts = byDelivery(
      await this.prisma.deliveryEvent.findMany({
        where: { ...where, type: EnumDeliveryEventType.ACCEPTED, transitionSuccessful: true },
        // By id too when two came in the same moment, as Earnings does.
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: { deliveryId: true, occurredAt: true, createdAt: true },
      })
    )
    const held = new Set(deliveries.map((delivery) => delivery.id))
    const jobsNotHeld = await this.jobsNotHeldOf(
      courierId,
      [...accepts.keys()].filter((deliveryId) => !held.has(deliveryId))
    )
    const changes = await this.prisma.courierAccountChange.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      select: {
        createdAt: true,
        kind: true,
        field: true,
        oldValue: true,
        newValue: true,
        reason: true,
        actorIsRider: true,
      },
    })

    const signedInPhones = await this.prisma.courierLogin.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      select: { phoneModel: true, platform: true, createdAt: true, expiresAt: true },
    })

    return {
      subjectKind: 'RIDER',
      language: rider.user.language,
      sections: [
        section('profile', [
          {
            firstName: rider.firstName,
            lastName: rider.lastName,
            phone: rider.phoneNumber,
            email: rider.user.email,
            username: rider.user.username,
            language: rider.user.language,
            status: rider.status,
            emergencyContactName: rider.emergencyContactName,
            emergencyContactPhone: rider.emergencyContactPhone,
            joined: rider.createdAt,
            left: rider.deactivatedAt,
          },
        ]),
        section('settings', rider.settings ? [jsonRow(rider.settings)] : []),
        section(
          'signedInPhones',
          signedInPhones.map((p) => ({
            phoneModel: p.phoneModel,
            platform: p.platform,
            signedIn: p.createdAt,
            loginEnds: p.expiresAt,
          }))
        ),
        section(
          'statusChanges',
          statusChanges.map((s) => ({ date: s.createdAt, from: s.fromStatus, to: s.toStatus, cause: s.cause }))
        ),
        section(
          'shifts',
          shifts.map((s) => ({ date: s.date, starts: s.startsAt, ends: s.endsAt, status: s.status }))
        ),
        // No customer: the area only, never the door.
        section(
          'deliveries',
          deliveries.map((d) => ({
            date: d.createdAt,
            restaurant: d.pickupBusinessName || d.pickupName,
            area: d.dropoffLocation?.area ?? d.dropoffLocation?.city ?? null,
            status: d.status,
            pay: d.pay,
            tips: d.tips,
            // What the delivery paid, as Earnings counts it: a cancelled or failed one pays nothing here (what the co-op
            // paid for it is a row of its own, under Pay).
            total: d.status === EnumDeliveryStatus.DROPPED_OFF ? (d.totalCompensation ?? 0) + d.tips : 0,
            accepted: acceptedAt(accepts.get(d.id)),
            currency: d.currencyCode,
          }))
        ),
        section('jobsNotHeld', jobsNotHeld),
        section(
          'pay',
          pay.map((p) => ({
            date: p.createdAt,
            amount: p.amount,
            currency: p.currencyCode,
            reason: p.reason,
            policy: p.policy,
            settled: p.settledAt,
            // Spec 0068: 0 once it was settled into the delivery's own pay.
            counted: countedCents(p),
            accepted: acceptedAt(accepts.get(p.deliveryId), p.createdAt),
          }))
        ),
        // Without `candidates`, the other riders an offer was compared with, and without the score, which is that comparison.
        section(
          'offerReasons',
          offerReasons.map((o) => {
            const own = whyYouFrom(o)
            return jsonRow({
              date: o.createdAt,
              kind: o.kind,
              strategy: o.strategy,
              weights: orNull(own?.weights),
              values: orNull(own?.values),
            })
          })
        ),
        section(
          'complaints',
          complaints.map((c) => ({
            date: c.createdAt,
            filedByThem: c.filerCourierId === courierId,
            category: c.category,
            text: c.text,
            reply: c.riderReply,
            finding: c.finding,
            outcome: c.outcome,
            decided: c.decidedAt,
            withdrawnReason: c.withdrawnReason,
            photoHeld: c.photoKey !== null,
          }))
        ),
        section(
          'reviewRequests',
          reviews.map((r) => ({
            date: r.createdAt,
            topic: r.topic,
            note: r.note,
            status: r.status,
            outcome: r.outcome,
            answer: r.answer,
            answered: r.answeredAt,
          }))
        ),
        section(
          'removalRequests',
          removals.map((r) => ({
            date: r.createdAt,
            reason: r.label,
            // The Greek PDF prints this one in place of `reason`.
            reasonEl: r.labelEl,
            note: r.note,
            status: r.status,
            answer: r.decisionNote,
            amount: r.payAmount,
            decided: r.decidedAt,
          }))
        ),
        section('productReports', productReports),
        section(
          'problemReports',
          issues.map((i) => ({ date: i.createdAt, reason: i.reason, note: i.note, handled: i.handledAt }))
        ),
        section(
          'splitRequests',
          splits.map((s) => ({
            date: s.createdAt,
            status: s.status,
            proposedLegs: JSON.stringify(s.proposedLegs),
            finalLegs: JSON.stringify(s.finalLegs),
            answer: s.adminNote,
            answered: s.answeredAt,
          }))
        ),
        section(
          'sos',
          sos.map((s) => ({
            date: s.startedAt,
            safe: s.safeAt,
            closed: s.closedAt,
            outcome: s.outcome,
            note: s.note,
            pointsHeld: s.points.length,
            // Each one: when, where, and how exact in metres.
            points: JSON.stringify(s.points.map((p) => [p.recordedAt, p.latitude, p.longitude, p.accuracyMetres])),
          }))
        ),
        section('chat', chat),
        section(
          'comments',
          comments.map((c) => ({ date: c.createdAt, text: c.text }))
        ),
        section(
          'addressNotes',
          notes.map((n) => ({ date: n.createdAt, note: n.note, latitude: n.latitude, longitude: n.longitude }))
        ),
        section(
          'addressNoteFlags',
          flags.map((f) => ({ date: f.createdAt, reason: f.reason }))
        ),
        // Who changed it: the rider themself, or "the co-op".
        section(
          'accountChanges',
          changes.map((c) => ({
            date: c.createdAt,
            byThem: c.actorIsRider,
            kind: c.kind,
            field: c.field,
            from: c.oldValue,
            to: c.newValue,
            reason: c.reason,
          }))
        ),
      ],
    }
  }

  // ---- A restaurant ----

  async restaurantCopy(partnerId: string): Promise<DataCopy> {
    const restaurant = await this.prisma.partner.findUniqueOrThrow({
      where: { id: partnerId },
      select: {
        name: true,
        phoneNumber: true,
        webhookUrl: true,
        usualPrepMinutes: true,
        createdAt: true,
        disabledAt: true,
        user: { select: { email: true, language: true } },
        pickupLocation: { select: { formattedAddress: true } },
      },
    })
    const where = { partnerId }
    const [availability, charges, bills, complaints, savedCustomers] = await Promise.all([
      this.prisma.partnerAvailabilityChange.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true, action: true, actorRole: true, extraMinutes: true, pausedUntil: true, reason: true },
      }),
      this.prisma.partnerCharge.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        select: { createdAt: true, amount: true, currencyCode: true, reason: true, invoicedAt: true, waivedAt: true },
      }),
      this.prisma.partnerBill.findMany({
        where,
        orderBy: { createdAt: 'asc' },
        select: { month: true, reference: true, createdAt: true, undoneAt: true, undoReason: true },
      }),
      this.prisma.complaint.findMany({
        where: { filerPartnerId: partnerId },
        orderBy: { createdAt: 'asc' },
        select: {
          createdAt: true,
          category: true,
          text: true,
          finding: true,
          outcome: true,
          decidedAt: true,
          withdrawnReason: true,
        },
      }),
      this.prisma.savedCustomer.count({ where }),
    ])
    const productReports = await this.productReportsOf({
      source: EnumProductReportSource.PARTNER,
      delivery: { partnerId },
    })
    const chat = await this.chatOf({ partnerId })

    return {
      subjectKind: 'RESTAURANT',
      language: restaurant.user?.language ?? null,
      sections: [
        section('profile', [
          {
            name: restaurant.name,
            phone: restaurant.phoneNumber,
            email: restaurant.user?.email ?? null,
            pickupAddress: restaurant.pickupLocation?.formattedAddress ?? null,
            webhook: restaurant.webhookUrl,
            usualPrepMinutes: restaurant.usualPrepMinutes,
            joined: restaurant.createdAt,
            disabled: restaurant.disabledAt,
            savedCustomers,
          },
        ]),
        section(
          'availability',
          availability.map((a) => ({
            date: a.createdAt,
            action: a.action,
            by: a.actorRole,
            extraMinutes: a.extraMinutes,
            pausedUntil: a.pausedUntil,
            reason: a.reason,
          }))
        ),
        section(
          'charges',
          charges.map((c) => ({
            date: c.createdAt,
            amount: c.amount,
            currency: c.currencyCode,
            reason: c.reason,
            billed: c.invoicedAt,
            // Spec 0110: when the co-op took it back. The written reason is left out.
            waived: c.waivedAt,
          }))
        ),
        section(
          'bills',
          bills.map((b) => ({
            month: b.month,
            reference: b.reference,
            date: b.createdAt,
            undone: b.undoneAt,
            undoReason: b.undoReason,
          }))
        ),
        // The rider stays hidden: "a rider".
        section(
          'complaintsFiled',
          complaints.map((c) => ({
            date: c.createdAt,
            category: c.category,
            text: c.text,
            finding: c.finding,
            outcome: c.outcome,
            decided: c.decidedAt,
            withdrawnReason: c.withdrawnReason,
          }))
        ),
        section('productReports', productReports),
        section('chat', chat),
      ],
    }
  }

  // The jobs this rider accepted and no longer holds: handed back, taken off them or given to another rider (row 298).
  // When and how each ended for them comes from Earnings' own pairing of a rider's jobs. Nothing of what happened next is
  // here: not who finished it, not what it paid, not how the order ended. What the rider was paid for such a job, if
  // anything, is under Pay.
  private async jobsNotHeldOf(courierId: string, deliveryIds: string[]): Promise<CopyRow[]> {
    if (deliveryIds.length === 0) return []
    const deliveries = await this.prisma.delivery.findMany({
      where: { id: { in: deliveryIds } },
      select: {
        id: true,
        createdAt: true,
        pickupBusinessName: true,
        pickupName: true,
        dropoffLocation: { select: { area: true, city: true } },
      },
    })
    const events = await this.prisma.deliveryEvent.findMany({
      where: { deliveryId: { in: deliveryIds }, transitionSuccessful: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        deliveryId: true,
        type: true,
        oldStatus: true,
        courierId: true,
        occurredAt: true,
        createdAt: true,
      },
    })
    const byId = new Map(deliveries.map((delivery) => [delivery.id, delivery]))
    // Jobs come oldest first, and a later one replaces an earlier one here, so a job taken twice is listed once, as it
    // ended the last time. No deliveries are passed, because none of these is held any more.
    const lastJobs = new Map(pairJobs(courierId, events, [], null).map((job) => [job.deliveryId, job]))
    // flatMap: each job gives one row, or none when it returns [].
    return [...lastJobs.values()].flatMap((job) => {
      const delivery = byId.get(job.deliveryId)
      if (!delivery) return []
      // Null is a drop off, which can't be this rider's here: with no end of theirs on record, the order's last event is
      // someone else's. So it says ended, and the time below is left out.
      const howEnded = endLabelOf(job) ?? EnumJobEndLabel.ENDED
      return [
        {
          date: delivery.createdAt,
          restaurant: delivery.pickupBusinessName || delivery.pickupName,
          area: delivery.dropoffLocation?.area ?? delivery.dropoffLocation?.city ?? null,
          accepted: new Date(job.start),
          ended: howEnded === EnumJobEndLabel.ENDED || job.end === null ? null : new Date(job.end),
          howEnded,
        },
      ]
    })
  }

  // A wrong or missing item the person reported, with what the co-op answered. Who reported is theirs by the filter.
  private async productReportsOf(where: Prisma.ProductReportWhereInput): Promise<CopyRow[]> {
    const reports = await this.prisma.productReport.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true, kind: true, itemName: true, note: true, resolvedAt: true, resolution: true },
    })
    return reports.map((r) => ({
      date: r.createdAt,
      kind: r.kind,
      item: r.itemName,
      note: r.note,
      answered: r.resolvedAt,
      answer: r.resolution,
    }))
  }

  // The person's own thread. Who wrote each line: them, or "the co-op" (dispatch and the server alike).
  private async chatOf(party: { courierId: string } | { partnerId: string }): Promise<CopyRow[]> {
    const thread = await this.prisma.chatThread.findFirst({ where: party, select: { id: true } })
    if (!thread) return []
    const messages = await this.prisma.chatMessage.findMany({
      where: { threadId: thread.id },
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true, senderKind: true, body: true },
    })
    const theirs = [EnumChatSenderKind.COURIER, EnumChatSenderKind.PARTNER] as string[]
    return messages.map((m) => ({ date: m.createdAt, byThem: theirs.includes(m.senderKind), text: m.body }))
  }
}

// The figures behind an offer that the rider's app may show (the allow list in why-you.ts); null when there are none. What
// is stored can also hold an admin's id, the rider's place among the others, or the co-op's mean pay per hour, which is
// made of other riders' pay.
function orNull(figures: Record<string, unknown> = {}): Record<string, unknown> | null {
  return Object.keys(figures).length > 0 ? figures : null
}

interface Accept {
  deliveryId: string
  occurredAt: Date
  createdAt: Date
}

// The rider's accepts by delivery, each list oldest first, so a row finds its own without reading them all.
function byDelivery(accepts: Accept[]): Map<string, Accept[]> {
  const grouped = new Map<string, Accept[]>()
  for (const accept of accepts) {
    grouped.set(accept.deliveryId, [...(grouped.get(accept.deliveryId) ?? []), accept])
  }
  return grouped
}

// The accept a row's money belongs to, the way Earnings links them (worked-shifts.ts): the last one before `written`, else
// the delivery's first. With no `written`, the last of all. `ofDelivery` comes oldest first. Null: none on record.
function acceptedAt(ofDelivery: Accept[] = [], written: Date | null = null): Date | null {
  const before = written ? ofDelivery.filter((accept) => accept.createdAt <= written) : ofDelivery
  return (before[before.length - 1] ?? ofDelivery[0])?.occurredAt ?? null
}

function section(key: CopySection['key'], rows: CopyRow[]): CopySection {
  return { key, rows }
}

// A row whose values are not plain (lists, objects) keeps them as JSON text, so every row has the same simple shape.
function jsonRow(values: Record<string, unknown>): CopyRow {
  const row: CopyRow = {}
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue
    row[key] =
      value === null || value instanceof Date || ['string', 'number', 'boolean'].includes(typeof value)
        ? (value as CopyRow[string])
        : JSON.stringify(value)
  }
  return row
}
