import { Injectable } from '@nestjs/common'
import { EnumErasedRecordType, EnumPartnerAvailabilityAction, EnumUserRole, Prisma } from '@prisma/types'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { displayNameOf } from 'src/domains/user/admin-label'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'
import { REQUESTED_RESTAURANT_LOGIN_VALUES } from 'src/domains/privacy/requested-erasure'
import { settleErasedPerson } from './data-request.repository'

// The same relations the page's read loads, so an admin's answer keeps the email and the pickup.
const PAGE_INCLUDE = {
  user: { select: { email: true, apiKeyCreatedAt: true, apiKeyRemovedByResetAt: true } },
  pickupLocation: true,
} satisfies Prisma.PartnerInclude

// What an enable answers: the restaurant, or why nothing was written.
export type EnableOutcome = PartnerEntity | 'ERASED' | 'NEEDS_EMAIL'

export type PartnerAvailabilityChangeData = {
  action: EnumPartnerAvailabilityAction
  actorRole: EnumUserRole
  actorUserId: string
  extraMinutes?: number
  pausedUntil?: Date
  reason?: string
}

@Injectable()
export class PartnerAvailabilityChangeRepository extends EntityRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  // Spec 0029, AC-10: the change and its record are one transaction, so neither exists without the other.
  async applyChange(
    partnerId: string,
    partnerData: Prisma.PartnerUncheckedUpdateInput,
    change: PartnerAvailabilityChangeData
  ): Promise<PartnerEntity> {
    const [partner] = await this.prisma.$transaction([
      this.prisma.partner.update({ where: { id: partnerId }, data: partnerData, include: PAGE_INCLUDE }),
      this.prisma.partnerAvailabilityChange.create({ data: { ...change, partnerId } }),
    ])
    return new PartnerEntity(partner)
  }

  // Row 296. An admin enables a restaurant again: the change, its record, and the end of anything it asked to erase before,
  // all in one transaction. Takes the lock the erasing steps take (data-subject.repository.ts,
  // former-people-erasure.repository.ts), so none of them can cross it. 'ERASED': its name has gone for good, and nothing
  // is written. Another admin's enable that came first is answered as it is, with no second record.
  // 'NEEDS_EMAIL' (row 297): its login was erased at its request and no new email came with this, so nothing is written. A
  // login that is also an admin's was never erased and is never touched.
  async enable(
    partnerId: string,
    actorRole: EnumUserRole,
    actorUserId: string,
    now: Date = new Date(),
    newEmail: string | null = null
  ): Promise<EnableOutcome> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Partner" WHERE "id" = ${partnerId} FOR UPDATE`
      const partner = await tx.partner.findUniqueOrThrow({ where: { id: partnerId }, include: PAGE_INCLUDE })
      if (partner.personalErasedAt) return 'ERASED'
      if (!partner.disabledAt) return new PartnerEntity(partner)
      const login = partner.userId
        ? await tx.user.findUnique({ where: { id: partner.userId }, select: { id: true, email: true, role: true } })
        : null
      if (login && !login.email && !login.role.includes(EnumUserRole.ADMIN)) {
        if (!newEmail) return 'NEEDS_EMAIL'
        // It starts afresh, as a rider does: a password or key an admin made while there was no email does not go live by
        // itself now. The login has no lock of its own: whatever writes a restaurant login's email holds the Partner's.
        await tx.user.update({
          where: { id: login.id },
          data: { ...REQUESTED_RESTAURANT_LOGIN_VALUES, email: newEmail, credentialsChangedAt: now },
        })
      }
      const enabled = await tx.partner.update({
        where: { id: partnerId },
        data: { disabledAt: null, disabledReason: null },
        include: PAGE_INCLUDE,
      })
      await tx.partnerAvailabilityChange.create({
        data: { partnerId, action: EnumPartnerAvailabilityAction.ENABLED, actorRole, actorUserId },
      })
      await settleErasedPerson(tx, EnumErasedRecordType.PARTNER, partnerId, actorUserId, now)
      return new PartnerEntity(enabled)
    })
  }

  // The newest changes, each with the sign in email of who made it (AC-9).
  async findLatest(partnerId: string, take: number) {
    const rows = await this.prisma.partnerAvailabilityChange.findMany({
      where: { partnerId },
      orderBy: { createdAt: 'desc' },
      take,
    })
    const users = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map((row) => row.actorUserId))] } },
      select: { id: true, email: true, displayName: true },
    })
    const userOf = new Map(users.map((user) => [user.id, user]))
    // Row 268: with the admin's display name (null when not set, and always for a restaurant).
    return rows.map((row) => {
      const user = userOf.get(row.actorUserId)
      return { ...row, actorEmail: user?.email ?? null, actorName: displayNameOf(user) }
    })
  }
}
