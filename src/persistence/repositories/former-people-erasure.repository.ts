import { Injectable } from '@nestjs/common'
import { EnumErasedRecordType, EnumUserRole, Prisma } from '@prisma/types'
import {
  ERASED_COURIER_VALUES,
  ERASED_LOGIN_VALUES,
  ERASED_PARTNER_VALUES,
  ERASED_PICKUP_VALUES,
} from 'src/domains/privacy/former-people'
import { REQUESTED_RESTAURANT_LOGIN_VALUES } from 'src/domains/privacy/requested-erasure'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

// A restaurant's deliveries are rewritten in one transaction, which can be years of them: more than Prisma's 5 seconds.
const RESTAURANT_TRANSACTION_TIMEOUT_MS = 2 * 60 * 1000

// Spec 0078 (AC-11, AC-19): the last step for a rider who left and for a restaurant that asked to be erased, once
// recordsRetentionYears have passed. Each person in one transaction, all of it or nothing. No log line here.
@Injectable()
export class FormerPeopleErasureRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  async findRidersDue(cutoff: Date): Promise<string[]> {
    const rows = await this.prisma.courier.findMany({
      where: riderDue(cutoff),
      orderBy: { id: 'asc' },
      select: { id: true },
    })
    return rows.map((row) => row.id)
  }

  // Answers false when there was nothing to do: an admin reactivated the rider meanwhile, or it is done already.
  async eraseRider(courierId: string, cutoff: Date, now: Date): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      // The lock a reactivation takes too (courier-account.repository.ts), so the two can't cross.
      await tx.$queryRaw`SELECT "id" FROM "Courier" WHERE "id" = ${courierId} FOR UPDATE`
      const rider = await tx.courier.findFirst({
        where: { AND: [{ id: courierId }, riderDue(cutoff)] },
        select: { userId: true, user: { select: { role: true } } },
      })
      if (!rider) return false

      await tx.courier.update({ where: { id: courierId }, data: { ...ERASED_COURIER_VALUES, personalErasedAt: now } })
      // Their login, unless it has become an admin's since: that person still signs in with it.
      if (!rider.user.role.includes(EnumUserRole.ADMIN)) {
        await tx.user.update({ where: { id: rider.userId }, data: ERASED_LOGIN_VALUES })
      }
      // Gone at the deactivation already, except for a rider who left before spec 0078.
      await tx.courierDevice.deleteMany({ where: { courierId } })
      await tx.courierLogin.deleteMany({ where: { courierId } })
      await tx.courierSetting.deleteMany({ where: { courierId } })
      // An edit made after they left is younger than the record period, and can hold the old name or phone.
      await tx.courierAccountChange.updateMany({ where: { courierId }, data: { oldValue: null, newValue: null } })
      await this.markErased(tx, EnumErasedRecordType.COURIER, courierId, now)
      return true
    })
  }

  // Only restaurants whose request still waits for this step (AC-19). Without a request nothing is erased by itself, and
  // a restaurant that came back since has nothing waiting: it must ask again (row 296).
  async findRestaurantsDue(cutoff: Date): Promise<string[]> {
    const asked = await this.prisma.erasedRecord.findMany({
      where: { recordType: EnumErasedRecordType.PARTNER, erasedAt: null },
      select: { recordId: true },
    })
    if (asked.length === 0) return []
    const rows = await this.prisma.partner.findMany({
      where: { AND: [{ id: { in: asked.map((row) => row.recordId) } }, restaurantDue(cutoff)] },
      orderBy: { id: 'asc' },
      select: { id: true },
    })
    return rows.map((row) => row.id)
  }

  async eraseRestaurant(partnerId: string, cutoff: Date, now: Date): Promise<boolean> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Partner" WHERE "id" = ${partnerId} FOR UPDATE`
        const restaurant = await tx.partner.findFirst({
          where: { AND: [{ id: partnerId }, restaurantDue(cutoff)] },
          select: { userId: true, user: { select: { role: true } } },
        })
        if (!restaurant) return false
        // Asked again under the lock an enable takes too: a restaurant enabled and disabled meanwhile waits for nothing.
        const waiting = await tx.erasedRecord.count({
          where: { recordType: EnumErasedRecordType.PARTNER, recordId: partnerId, erasedAt: null },
        })
        if (waiting === 0) return false

        await tx.partner.update({ where: { id: partnerId }, data: { ...ERASED_PARTNER_VALUES, personalErasedAt: now } })
        // Gone with the request already, except for a password or a key an admin made since (row 296). An admin's own login
        // stays, as for a rider.
        if (restaurant.userId && restaurant.user && !restaurant.user.role.includes(EnumUserRole.ADMIN)) {
          await tx.user.update({
            where: { id: restaurant.userId },
            data: { ...REQUESTED_RESTAURANT_LOGIN_VALUES, credentialsChangedAt: now },
          })
        }
        await this.erasePickups(tx, partnerId)
        await this.markErased(tx, EnumErasedRecordType.PARTNER, partnerId, now)
        return true
      },
      { timeout: RESTAURANT_TRANSACTION_TIMEOUT_MS }
    )
  }

  // The restaurant's name on its deliveries and their quotes. Raw SQL on purpose: Prisma's @updatedAt would also move
  // `updatedAt`, and erasing never changes a time.
  private async erasePickups(tx: Prisma.TransactionClient, partnerId: string): Promise<void> {
    const { pickupBusinessName, pickupName, pickupPhoneNumber } = ERASED_PICKUP_VALUES
    await tx.$executeRaw`
      UPDATE "Delivery"
      SET "pickupBusinessName" = ${pickupBusinessName}, "pickupName" = ${pickupName}, "pickupPhoneNumber" = ${pickupPhoneNumber}
      WHERE "partnerId" = ${partnerId}
    `
    await tx.$executeRaw`
      UPDATE "DeliveryQuote" SET "pickupName" = ${pickupName}, "pickupPhoneNumber" = ${pickupPhoneNumber}
      WHERE "partnerId" = ${partnerId}
    `
  }

  // When the person asked for it, the record of their request stops waiting.
  private async markErased(
    tx: Prisma.TransactionClient,
    recordType: EnumErasedRecordType,
    recordId: string,
    now: Date
  ): Promise<void> {
    await tx.erasedRecord.updateMany({ where: { recordType, recordId, erasedAt: null }, data: { erasedAt: now } })
  }
}

function riderDue(cutoff: Date): Prisma.CourierWhereInput {
  return { deactivatedAt: { lt: cutoff }, personalErasedAt: null }
}

// Disabled before the cutoff, and no order since then either: whichever came later counts (AC-19).
function restaurantDue(cutoff: Date): Prisma.PartnerWhereInput {
  return {
    disabledAt: { lt: cutoff },
    personalErasedAt: null,
    deliveries: { none: { createdAt: { gte: cutoff } } },
  }
}
