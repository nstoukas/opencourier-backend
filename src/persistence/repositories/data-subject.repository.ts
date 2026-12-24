import { Injectable } from '@nestjs/common'
import { EnumComplaintAbout, EnumUserRole, Prisma } from '@prisma/types'
import { PARTNER_ENDED_STATUSES } from 'src/domains/delivery/ready-signals'
import { ERASED_QUOTE_VALUES } from 'src/domains/privacy/customer-erasing'
import { NO_EMERGENCY_CONTACT } from 'src/domains/privacy/former-people'
import { ERASABLE_NOW, WAITING_ON_A_CASE } from 'src/domains/privacy/erasable-deliveries'
import {
  REQUESTED_ACCOUNT_CHANGE_VALUES,
  REQUESTED_RESTAURANT_LOGIN_VALUES,
  REQUESTED_RESTAURANT_VALUES,
  REQUESTED_RIDER_LOGIN_VALUES,
  RestaurantErasedNow,
  RiderErasedNow,
} from 'src/domains/privacy/requested-erasure'
import { nationalDigits, normalisePhone } from 'src/utils/phone'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'
import { eraseWhatOnlyAMemberNeeds } from './courier-account.repository'

// AC-14: everything that holds one customer's phone, by id. "Under way" and "open case" are the deliveries that can't
// be erased yet, and why.
export interface CustomerMatch {
  deliveryIds: string[]
  quoteIds: string[]
  savedCustomers: { id: string; partnerId: string }[]
  complaintsAboutThem: number
  underWay: number
  onOpenCase: number
}

export type DeliveryState = 'GONE' | 'ERASED' | 'ERASABLE' | 'WAITING'

type PhoneRow = { id: string; phone: string | null }

// What erasing a person answers: how much went, by kind, and whether their name had already gone for good, at the end of
// the record period (AC-11, AC-19). Then nothing is left for a later step.
export interface PersonErased<Counts> {
  counts: Counts
  nameGone: boolean
}

// Spec 0078 (AC-14, AC-17 to AC-19): one person's rows, found for a request, and what a request erases at once. No log
// line here: a Prisma error can repeat a customer's phone.
@Injectable()
export class DataSubjectRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // ---- Finding a customer (AC-14) ----

  // `phone` is already in its one stored form (+30…). The database narrows by the digits every spelling ends with; then
  // both sides must be the same number, so "+44 …5678" never finds "+30 …5678".
  // The length is sent as `::int`: Prisma sends a number as bigint, and Postgres has no right(text, bigint). Only Postgres
  // can show it; the in-memory test database can't (found by the live check, 17 December).
  async findCustomer(phone: string): Promise<CustomerMatch> {
    const digits = nationalDigits(phone)
    const deliveryRows = await this.prisma.$queryRaw<PhoneRow[]>`
      SELECT "id", "dropoffPhoneNumber" AS "phone" FROM "Delivery"
      WHERE "customerErasedAt" IS NULL AND right(oc_search_digits("dropoffPhoneNumber"), ${digits.length}::int) = ${digits}
    `
    // A quote is matched by its own phone: it can hold an older one than the delivery made from it.
    const quoteRows = await this.prisma.$queryRaw<PhoneRow[]>`
      SELECT "id", "dropoffPhoneNumber" AS "phone" FROM "DeliveryQuote"
      WHERE right(oc_search_digits("dropoffPhoneNumber"), ${digits.length}::int) = ${digits}
    `
    const deliveryIds = samePhone(deliveryRows, phone)
    const savedCustomers = await this.prisma.savedCustomer.findMany({
      // Before row 384 "+30 (0)691…" was saved with its 0, as "+300691…": the same person, so that form is found too.
      where: { phone: { in: [phone, phone.replace(/^\+30(?!0)/, '+300')] } },
      select: { id: true, partnerId: true },
      orderBy: { id: 'asc' },
    })
    const ofThem = { id: { in: deliveryIds } }
    return {
      deliveryIds,
      quoteIds: samePhone(quoteRows, phone),
      savedCustomers,
      complaintsAboutThem: await this.prisma.complaint.count({
        where: { deliveryId: { in: deliveryIds }, about: { in: [EnumComplaintAbout.CUSTOMER] } },
      }),
      underWay: await this.prisma.delivery.count({ where: { ...ofThem, NOT: { status: { in: PARTNER_ENDED_STATUSES } } } }),
      onOpenCase: await this.prisma.delivery.count({ where: { AND: [ofThem, WAITING_ON_A_CASE] } }),
    }
  }

  // ---- A customer's records, one by one (AC-17) ----

  async deliveryState(deliveryId: string): Promise<DeliveryState> {
    const delivery = await this.prisma.delivery.findUnique({
      where: { id: deliveryId },
      select: { customerErasedAt: true },
    })
    if (!delivery) return 'GONE'
    if (delivery.customerErasedAt) return 'ERASED'
    const erasable = await this.prisma.delivery.count({ where: { AND: [{ id: deliveryId }, ERASABLE_NOW] } })
    return erasable > 0 ? 'ERASABLE' : 'WAITING'
  }

  // Answers 'DELETED' for a quote nobody ordered from, 'BLANKED' for one an order was made from (its name and phone
  // go, the price and the address stay with the order), and 'GONE' when it no longer exists.
  //
  // Deleting a quote deletes the delivery made from it, so the order is a safety rule, the same as the nightly job's:
  // lock the quote first (saving an order needs its row too), then delete only if, in that same statement, no delivery
  // uses it.
  async eraseQuote(quoteId: string): Promise<'DELETED' | 'BLANKED' | 'GONE'> {
    return this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "DeliveryQuote" WHERE "id" = ${quoteId} FOR UPDATE
      `
      if (locked.length === 0) return 'GONE'
      const deleted = await tx.$executeRaw`
        DELETE FROM "DeliveryQuote" WHERE "id" = ${quoteId}
        AND NOT EXISTS (SELECT 1 FROM "Delivery" WHERE "Delivery"."deliveryQuoteId" = "DeliveryQuote"."id")
      `
      if (deleted > 0) return 'DELETED'
      await tx.deliveryQuote.update({ where: { id: quoteId }, data: ERASED_QUOTE_VALUES })
      return 'BLANKED'
    })
  }

  // The restaurant that saved this customer, and its language, for the line it gets in its chat.
  async findSavedCustomer(id: string): Promise<{ partnerId: string; language: string | null } | null> {
    const row = await this.prisma.savedCustomer.findUnique({
      where: { id },
      select: { partnerId: true, partner: { select: { user: { select: { language: true } } } } },
    })
    return row ? { partnerId: row.partnerId, language: row.partner.user?.language ?? null } : null
  }

  // Answers false when it was gone already.
  async deleteSavedCustomer(id: string): Promise<boolean> {
    return (await this.prisma.savedCustomer.deleteMany({ where: { id } })).count > 0
  }

  // ---- A rider who left (AC-18) ----

  // 'ACTIVE' while the rider is still a member: the membership ends first. Takes the lock a reactivation takes, so the
  // two can't cross. Name, phone, pay and hours stay for AC-11; case text for AC-7.
  // `outer` is the caller's transaction, so the erase and what the caller writes with it are all or nothing (AC-20); left
  // out, the erase opens its own.
  async eraseRiderNow(
    courierId: string,
    now: Date,
    outer?: Prisma.TransactionClient
  ): Promise<'MISSING' | 'ACTIVE' | PersonErased<RiderErasedNow>> {
    return this.inOneTransaction(outer, async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Courier" WHERE "id" = ${courierId} FOR UPDATE`
      const rider = await tx.courier.findUnique({
        where: { id: courierId },
        select: { deactivatedAt: true, personalErasedAt: true, userId: true, user: { select: { role: true } } },
      })
      if (!rider) return 'MISSING'
      if (!rider.deactivatedAt) return 'ACTIVE'

      // Their deactivation erased these already. What is left was typed in by an admin since, or the rider left before
      // spec 0078 (row 296).
      await tx.courier.update({ where: { id: courierId }, data: NO_EMERGENCY_CONTACT })
      await eraseWhatOnlyAMemberNeeds(tx, courierId)
      // Their messages go with the thread. A thread is made again if the rider comes back.
      const chatThreads = (await tx.chatThread.deleteMany({ where: { courierId } })).count
      // The flags on them go too (they cascade from the note).
      const addressNotes = (await tx.locationNote.deleteMany({ where: { courierId } })).count
      // Their own flags on other riders' notes: the reason is their text. Their likes stay, ids only.
      const flags = (await tx.locationNoteFlag.deleteMany({ where: { courierId } })).count
      const comments = (await tx.comment.deleteMany({ where: { courierId } })).count
      const accountChanges = (
        await tx.courierAccountChange.updateMany({ where: { courierId }, data: REQUESTED_ACCOUNT_CHANGE_VALUES })
      ).count
      // Their login, unless it is also an admin's: that person still signs in with it.
      let login = 0
      if (!rider.user.role.includes(EnumUserRole.ADMIN)) {
        await tx.user.update({
          where: { id: rider.userId },
          data: { ...REQUESTED_RIDER_LOGIN_VALUES, credentialsChangedAt: now },
        })
        login = 1
      }
      const counts = { chatThreads, addressNotes, flags, comments, accountChanges, login }
      return { counts, nameGone: rider.personalErasedAt !== null }
    })
  }

  // ---- A restaurant that left (AC-19) ----

  // 'OPEN' until an admin has disabled it. Name, address, deliveries and bills stay for the record period.
  // `outer`: as for a rider.
  async eraseRestaurantNow(
    partnerId: string,
    now: Date,
    outer?: Prisma.TransactionClient
  ): Promise<'MISSING' | 'OPEN' | PersonErased<RestaurantErasedNow>> {
    return this.inOneTransaction(outer, async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Partner" WHERE "id" = ${partnerId} FOR UPDATE`
      const restaurant = await tx.partner.findUnique({
        where: { id: partnerId },
        select: { disabledAt: true, personalErasedAt: true, userId: true, user: { select: { role: true } } },
      })
      if (!restaurant) return 'MISSING'
      if (!restaurant.disabledAt) return 'OPEN'

      const savedCustomers = (await tx.savedCustomer.deleteMany({ where: { partnerId } })).count
      const chatThreads = (await tx.chatThread.deleteMany({ where: { partnerId } })).count
      await tx.partner.update({ where: { id: partnerId }, data: REQUESTED_RESTAURANT_VALUES })
      let login = 0
      if (restaurant.userId && restaurant.user && !restaurant.user.role.includes(EnumUserRole.ADMIN)) {
        await tx.user.update({
          where: { id: restaurant.userId },
          data: { ...REQUESTED_RESTAURANT_LOGIN_VALUES, credentialsChangedAt: now },
        })
        login = 1
      }
      return { counts: { savedCustomers, chatThreads, login }, nameGone: restaurant.personalErasedAt !== null }
    })
  }

  // Runs `work` in the caller's transaction when there is one, else in a new one. `<T>` stands for whatever `work` answers.
  private async inOneTransaction<T>(
    outer: Prisma.TransactionClient | undefined,
    work: (tx: Prisma.TransactionClient) => Promise<T>
  ): Promise<T> {
    return outer ? work(outer) : this.prisma.$transaction(work)
  }
}

// The rows whose phone is really this one, once both are in the stored form.
function samePhone(rows: PhoneRow[], phone: string): string[] {
  return rows.filter((row) => row.phone && normalisePhone(row.phone) === phone).map((row) => row.id)
}

