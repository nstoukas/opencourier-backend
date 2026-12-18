import { Injectable } from '@nestjs/common'
import { EnumDeliveryEventType, Prisma } from '@prisma/types'
import {
  areaToKeep,
  ERASED_DELIVERY_VALUES,
  ERASED_QUOTE_VALUES,
  erasedPointText,
  roundedToArea,
} from 'src/domains/privacy/customer-erasing'
import { endedBefore, ENDING_EVENTS, ERASABLE_NOW, WAITING_ON_A_CASE } from 'src/domains/privacy/erasable-deliveries'
import { EventMessageParams } from 'src/shared-types/event-messages'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'
import { LocationRepository } from './location.repository'

export interface WaitingDeliveries {
  count: number
  // When the one waiting longest ended; null when none waits.
  oldestEndedAt: Date | null
}

// Spec 0078 (AC-1 to AC-3): the customer eraser's reads and its one write. No log line here: a Prisma error can
// repeat a customer's name, so the service logs ids and counts only.
@Injectable()
export class CustomerErasureRepository extends EntityRepository {
  constructor(prisma: PrismaService, private readonly locationRepository: LocationRepository) {
    super(prisma)
  }

  // The next deliveries to erase, by id after `afterId`, so one that fails is passed over and never asked for twice
  // in the same run.
  async findDueIds(cutoff: Date, afterId: string | null, take: number): Promise<string[]> {
    const rows = await this.prisma.delivery.findMany({
      where: { AND: [ERASABLE_NOW, endedBefore(cutoff)], ...(afterId ? { id: { gt: afterId } } : {}) },
      orderBy: { id: 'asc' },
      take,
      select: { id: true },
    })
    return rows.map((row) => row.id)
  }

  async countDue(cutoff: Date): Promise<number> {
    return this.prisma.delivery.count({ where: { AND: [ERASABLE_NOW, endedBefore(cutoff)] } })
  }

  // AC-3: past the period, but held back by an open case.
  async findWaiting(cutoff: Date): Promise<WaitingDeliveries> {
    const rows = await this.prisma.delivery.findMany({
      where: { AND: [WAITING_ON_A_CASE, endedBefore(cutoff)] },
      select: {
        cancelledAt: true,
        updatedAt: true,
        deliveryEvent: {
          where: ENDING_EVENTS,
          orderBy: { occurredAt: 'desc' },
          take: 1,
          select: { occurredAt: true },
        },
      },
    })
    const endedAt = rows.map((row) => (row.deliveryEvent[0]?.occurredAt ?? row.cancelledAt ?? row.updatedAt).getTime())
    return {
      count: rows.length,
      oldestEndedAt: endedAt.length > 0 ? new Date(Math.min(...endedAt)) : null,
    }
  }

  // Erases the customer from one delivery, all of it or nothing (one transaction). Answers false when there was
  // nothing to do: already erased, not ended, or a case is open.
  // `which` is the rule the delivery must still meet once locked: by default ended with no open case. Erase again after a
  // restore (AC-28) passes NOT_ERASED_YET, because the list names a delivery that was really erased after the backup.
  async eraseCustomer(
    deliveryId: string,
    townName: string,
    now: Date,
    which: Prisma.DeliveryWhereInput = ERASABLE_NOW
  ): Promise<boolean> {
    return this.prisma.$transaction((tx) => this.eraseCustomerIn(tx, deliveryId, townName, now, which))
  }

  // The steps in the order spec 0078 fixes ("Order inside one erase"): never reorder them. Deleting a Location
  // deletes every delivery and quote that points at it, so both are moved away before the old address is removed.
  async eraseCustomerIn(
    tx: Prisma.TransactionClient,
    deliveryId: string,
    townName: string,
    now: Date,
    which: Prisma.DeliveryWhereInput = ERASABLE_NOW
  ): Promise<boolean> {
    // 1. Lock the delivery, then ask again: a complaint may have been filed since the list was read. While the lock
    //    is held a new case must wait, because writing one needs this row.
    await tx.$queryRaw`SELECT "id" FROM "Delivery" WHERE "id" = ${deliveryId} FOR UPDATE`
    const delivery = await tx.delivery.findFirst({
      where: { AND: [{ id: deliveryId }, which] },
      select: {
        deliveryQuoteId: true,
        dropoffLocation: true,
        // `delivery` is the quote's relation name on Delivery (the schema's naming).
        delivery: { select: { dropoffLocation: true } },
      },
    })
    if (!delivery) return false

    // 2. The neighbourhood's own row. The quote's address can be another row (the restaurant moved the pin since).
    const oldDropoff = delivery.dropoffLocation
    const oldQuoteDropoff = delivery.delivery.dropoffLocation
    if (!oldDropoff) return false
    const areaId = await this.areaOnlyRowFor(tx, oldDropoff, townName)
    const quoteAreaId =
      oldQuoteDropoff.id === oldDropoff.id ? areaId : await this.areaOnlyRowFor(tx, oldQuoteDropoff, townName)

    // 3. Move the delivery and its quote there, blank the customer, and say when.
    await tx.delivery.update({
      where: { id: deliveryId },
      data: { ...ERASED_DELIVERY_VALUES, dropoffLocationId: areaId, customerErasedAt: now },
    })
    await tx.deliveryQuote.update({
      where: { id: delivery.deliveryQuoteId },
      data: { ...ERASED_QUOTE_VALUES, dropoffLocationId: quoteAreaId },
    })
    await this.erasePinMoves(tx, deliveryId)
    await this.detachAddressNotes(tx, deliveryId)

    // 4. Last, the old addresses, each only if nothing else uses it. A Set drops the second of two equal ids, and the
    //    sort makes two erases running at once lock the same two addresses in the same order, so neither waits for
    //    the other for ever (a deadlock).
    const oldIds = [oldDropoff, oldQuoteDropoff].filter((l) => !l.isAreaOnly).map((l) => l.id)
    for (const old of [...new Set(oldIds)].sort()) {
      await this.locationRepository.removeErasedAddress(old, tx)
    }
    return true
  }

  private async areaOnlyRowFor(
    tx: Prisma.TransactionClient,
    location: Prisma.LocationGetPayload<object>,
    townName: string
  ): Promise<string> {
    if (location.isAreaOnly) return location.id
    return this.locationRepository.findOrCreateAreaOnly(
      {
        area: areaToKeep(location, townName),
        city: location.city,
        countryCode: location.countryCode,
        latitude: roundedToArea(location.latitude),
        longitude: roundedToArea(location.longitude),
      },
      tx
    )
  }

  // An address note holds its own exact point, so a note that also named this delivery would still give the customer's
  // door. The note stays for the next rider and only stops naming the delivery.
  // Raw SQL on purpose: Prisma's @updatedAt would also move `updatedAt`, and the admin page reads that as "edited".
  private async detachAddressNotes(tx: Prisma.TransactionClient, deliveryId: string): Promise<void> {
    await tx.$executeRaw`UPDATE "LocationNote" SET "deliveryId" = NULL WHERE "deliveryId" = ${deliveryId}`
  }

  // The door inside each "pin moved" record. Rows from before spec 0054 have no code and are left as they are: they
  // exist only on dev (spec 0078, "What is erased").
  private async erasePinMoves(tx: Prisma.TransactionClient, deliveryId: string): Promise<void> {
    // Locked before they are read, so this never writes an older copy over what the case text job just erased.
    await tx.$queryRaw`SELECT "id" FROM "DeliveryEvent" WHERE "deliveryId" = ${deliveryId} ORDER BY "id" FOR UPDATE`
    const moves = await tx.deliveryEvent.findMany({
      where: { deliveryId, type: EnumDeliveryEventType.DROPOFF_POINT_CORRECTED, messageCode: { not: null } },
      select: { id: true, messageCode: true, messageParams: true },
    })
    for (const move of moves) {
      if (move.messageCode === null) continue
      // A Json column is typed as any JSON; `eventText` is its only writer and always stores an object.
      const params = (move.messageParams ?? {}) as EventMessageParams
      await tx.deliveryEvent.update({ where: { id: move.id }, data: erasedPointText(move.messageCode, params) })
    }
  }
}
