import { Injectable } from '@nestjs/common'
import { DeliveryEvent, EnumDeliveryEventType, Prisma } from '@prisma/types'

import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'
import { IDeliveryEventRepository } from 'src/domains/delivery-event/interfaces/IDeliveryEventRepository'
import { IDeliveryEventCreateInput } from 'src/domains/delivery-event/interfaces/IDeliveryEventCreateInput'
import { DeliveryEventEntity } from 'src/domains/delivery-event/entities/delivery-event.entity'
import { TAP_FLOOR_EVENT_TYPES } from 'src/domains/delivery-event/utils/occurred-at.util'
import { SPLIT_WINDOW_END, SPLIT_WINDOW_START, WAIT_END_EVENTS } from 'src/domains/delivery/wait-pay'
import { HAND_OVER_EVENTS } from 'src/domains/partner/wait-record'

@Injectable()
export class DeliveryEventRepository extends EntityRepository implements IDeliveryEventRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // `tx` (spec 0062): the transaction to write in, so the row commits with the act's write. Left out, it stands alone.
  async create(data: IDeliveryEventCreateInput, tx: Prisma.TransactionClient = this.prisma) {
    // Spec 0054 (AC-4): a Json column takes no plain null, so params are only sent when there are some.
    const { messageParams, ...rest } = data
    const row = { ...rest, ...(messageParams ? { messageParams: messageParams as Prisma.InputJsonValue } : {}) }
    const result = await tx.deliveryEvent.create({ data: row })
    return this.toDomain(result)
  }

  // Spec 0063: whether the row with this id exists. One primary key read; writeWithEvent asks it after its transaction
  // threw, to learn whether the transaction committed anyway.
  async existsById(id: string): Promise<boolean> {
    const row = await this.prisma.deliveryEvent.findUnique({ where: { id }, select: { id: true } })
    return row !== null
  }

  // Tie-break with id: createdAt has millisecond resolution, so id ensures deterministic order if multiple events land in the same millisecond.
  async findManyByDeliveryId(deliveryId: string): Promise<DeliveryEventEntity[]> {
    const rows = await this.prisma.deliveryEvent.findMany({
      where: { deliveryId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    return this.toDomainMany(rows)
  }

  // Spec 0033: the steps that start, end or pass on a wait, in time order.
  async findWaitEvents(deliveryId: string) {
    return this.prisma.deliveryEvent.findMany({
      where: {
        deliveryId,
        transitionSuccessful: true,
        type: {
          // Spec 0047 (cross check 2): the split events too, so their minutes are left out of the wait.
          in: [
            EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION,
            ...WAIT_END_EVENTS,
            ...HAND_OVER_EVENTS,
            ...SPLIT_WINDOW_START,
            ...SPLIT_WINDOW_END,
          ],
        },
      },
      select: { id: true, type: true, occurredAt: true, courierId: true },
      orderBy: [{ occurredAt: 'asc' }, { createdAt: 'asc' }],
    })
  }

  // Spec 0047 (cross check 5): whether this delivery ever had a successful event of this type.
  async hasSuccessfulEvent(deliveryId: string, type: EnumDeliveryEventType): Promise<boolean> {
    const row = await this.prisma.deliveryEvent.findFirst({
      where: { deliveryId, type, transitionSuccessful: true },
      select: { id: true },
    })
    return row !== null
  }

  // Row 348: which of these deliveries a rider ever picked up. One read on the deliveryId index for a whole list.
  async findPickedUpIds(deliveryIds: string[]): Promise<Set<string>> {
    if (deliveryIds.length === 0) return new Set()
    const rows = await this.prisma.deliveryEvent.findMany({
      where: { deliveryId: { in: deliveryIds }, type: EnumDeliveryEventType.PICKED_UP, transitionSuccessful: true },
      select: { deliveryId: true },
    })
    return new Set(rows.map((row) => row.deliveryId))
  }

  // Spec 0033: the messages of the wait pay already on record, which name the wait they paid.
  async findWaitPaidMessages(deliveryId: string): Promise<string[]> {
    const rows = await this.prisma.deliveryEvent.findMany({
      where: { deliveryId, type: EnumDeliveryEventType.COURIER_PAID_FOR_WAIT },
      select: { message: true },
    })
    return rows.map((row) => row.message ?? '')
  }

  // Spec 0035: the messages already on record for a kind of event on this delivery. The pay events of
  // a removal name their request in the message, so a retry can tell its own row (as the waits do).
  async findMessagesOfType(deliveryId: string, type: EnumDeliveryEventType): Promise<string[]> {
    const rows = await this.prisma.deliveryEvent.findMany({ where: { deliveryId, type }, select: { message: true } })
    return rows.map((row) => row.message ?? '')
  }

  // Spec 0035: whether an approval saved its REMOVAL_APPROVED on the trail, or was interrupted.
  async hasSuccessfulRemovalApprovedSince(deliveryId: string, since: Date): Promise<boolean> {
    const row = await this.prisma.deliveryEvent.findFirst({
      where: {
        deliveryId,
        type: EnumDeliveryEventType.REMOVAL_APPROVED,
        transitionSuccessful: true,
        // agy's review of row 201: `since` is the app's clock and `createdAt` the database's, so a few ms of drift could
        // hide the row; its `occurredAt` (when the removal ended) comes from the app's clock, after `since`.
        OR: [{ createdAt: { gte: since } }, { occurredAt: { gte: since } }],
      },
      select: { id: true },
    })
    return row !== null
  }

  // Spec 0035 (AC-23): whether this very reassignment's event was saved as successful. The message
  // names the award, so another admin's reassign does not count as this one.
  async hasSuccessfulReassignedWithMessage(deliveryId: string, message: string): Promise<boolean> {
    const row = await this.prisma.deliveryEvent.findFirst({
      where: { deliveryId, type: EnumDeliveryEventType.REASSIGNED, transitionSuccessful: true, message },
      select: { id: true },
    })
    return row !== null
  }

  // Spec 0070 (AC-1, AC-6): the acts that took a job from this rider since `since`: their successful REASSIGNED rows (the
  // row stores the rider it was taken from in courierId) and RETURNED_TO_WAITING rows, newest first, at most 20, with
  // the delivery's names. A refused reassign (saved as failed) is never one.
  async findTakenAwayFromCourier(courierId: string, since: Date) {
    return this.prisma.deliveryEvent.findMany({
      where: {
        courierId,
        transitionSuccessful: true,
        type: { in: [EnumDeliveryEventType.REASSIGNED, EnumDeliveryEventType.RETURNED_TO_WAITING] },
        occurredAt: { gte: since },
      },
      select: {
        id: true,
        type: true,
        occurredAt: true,
        oldStatus: true,
        messageParams: true,
        deliveryId: true,
        delivery: { select: { orderReference: true, pickupBusinessName: true, pickupName: true, currencyCode: true } },
      },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: 20,
    })
  }

  // Spec 0069 (AC-1): every rider an admin withdrew an offer of this delivery from (successful OFFER_WITHDRAWN rows), so
  // automatic matching never offers it to them again. Read from the trail, so it survives Redis losing its data.
  async findWithdrawnCourierIds(deliveryId: string): Promise<string[]> {
    const rows = await this.prisma.deliveryEvent.findMany({
      where: {
        deliveryId,
        type: EnumDeliveryEventType.OFFER_WITHDRAWN,
        transitionSuccessful: true,
        courierId: { not: null },
      },
      select: { courierId: true },
      distinct: ['courierId'],
    })
    return rows.map((row) => row.courierId).filter((id): id is string => id !== null)
  }

  // Spec 0068 (AC-3): the award ids named by this delivery's successful REASSIGNED rows, so only an award whose move
  // really landed is ever settled (one being rolled back has no successful row). Read from the message's values, or,
  // on a row from before spec 0054, from the "(award <id>)" its English message ends with.
  async findStandingReassignAwardIds(deliveryId: string): Promise<Set<string>> {
    const rows = await this.prisma.deliveryEvent.findMany({
      where: { deliveryId, type: EnumDeliveryEventType.REASSIGNED, transitionSuccessful: true },
      select: { messageParams: true, message: true },
    })
    const ids = new Set<string>()
    for (const row of rows) {
      const params = row.messageParams as { awardId?: unknown } | null
      if (params && typeof params.awardId === 'string') {
        ids.add(params.awardId)
        continue
      }
      const match = /\(award ([^)\s]+)\)$/.exec(row.message ?? '')
      if (match?.[1]) ids.add(match[1])
    }
    return ids
  }

  // When the latest successful job step of this delivery happened (its occurredAt), or null if it has
  // none yet. The floor of the next step's tap time (spec 0009, AC-7). Ordered by occurredAt, not
  // createdAt: a step that waited on the phone arrives after events that happened later.
  async findLatestJobStepOccurredAt(deliveryId: string): Promise<Date | null> {
    const row = await this.prisma.deliveryEvent.findFirst({
      where: { deliveryId, transitionSuccessful: true, type: { in: TAP_FLOOR_EVENT_TYPES } },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      select: { occurredAt: true },
    })
    return row ? row.occurredAt : null
  }

  // The newest event of this delivery whose type is one of `types`, or null. Same tie-break as above.
  async findLatestOfTypes(deliveryId: string, types: EnumDeliveryEventType[]): Promise<DeliveryEventEntity | null> {
    const row = await this.prisma.deliveryEvent.findFirst({
      where: { deliveryId, type: { in: types } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
    return row ? this.toDomain(row) : null
  }

  // Spec 0081: when the newest successful event of these types happened, or null. Unlike findLatestOfTypes above, a
  // refused try (saved as failed) never counts.
  async findLatestSuccessfulOccurredAt(deliveryId: string, types: EnumDeliveryEventType[]): Promise<Date | null> {
    const row = await this.prisma.deliveryEvent.findFirst({
      where: { deliveryId, type: { in: types }, transitionSuccessful: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { occurredAt: true },
    })
    return row ? row.occurredAt : null
  }

  // Spec 0061 (AC-4): when each of these deliveries last had an event saved (`createdAt`, when it arrived, not
  // `occurredAt`). One grouped query, done by the database (a Prisma `groupBy` is SQL GROUP BY, unlike its
  // `distinct`), on the deliveryId index. A delivery with no event is not in the map.
  async findNewestCreatedAtByDelivery(deliveryIds: string[]): Promise<Map<string, Date>> {
    if (deliveryIds.length === 0) return new Map()
    const rows = await this.prisma.deliveryEvent.groupBy({
      by: ['deliveryId'],
      where: { deliveryId: { in: deliveryIds } },
      _max: { createdAt: true },
    })
    const newest = new Map<string, Date>()
    for (const row of rows) {
      if (row._max.createdAt) newest.set(row.deliveryId, row._max.createdAt)
    }
    return newest
  }

  // Row 149: the newest ADD_ON_JOINED that named this delivery as the add on (written on the job, so the
  // add on's id is only in the event's values), or null when it never joined a job.
  async findLatestAddOnJoinOf(addOnId: string): Promise<DeliveryEventEntity | null> {
    const row = await this.prisma.deliveryEvent.findFirst({
      where: {
        type: EnumDeliveryEventType.ADD_ON_JOINED,
        // Prisma's JSON filter: the `addOnId` value inside messageParams equals this id.
        messageParams: { path: ['addOnId'], equals: addOnId },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    })
    return row ? this.toDomain(row) : null
  }

  // Row 149: whether the job already records this add on leaving at or after `since` (its join), so one
  // parting is written once however many events follow it.
  async hasAddOnLeftSince(jobId: string, addOnId: string, since: Date): Promise<boolean> {
    const row = await this.prisma.deliveryEvent.findFirst({
      where: {
        deliveryId: jobId,
        type: EnumDeliveryEventType.ADD_ON_LEFT,
        messageParams: { path: ['addOnId'], equals: addOnId },
        createdAt: { gte: since },
      },
      select: { id: true },
    })
    return row !== null
  }

  private toDomain(data: DeliveryEvent) {
    return new DeliveryEventEntity(data)
  }

  private toDomainMany(data: DeliveryEvent[]) {
    return data.map((d) => this.toDomain(d))
  }
}
