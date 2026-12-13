import { Injectable } from '@nestjs/common'
import { EnumPartnerAvailabilityAction, EnumUserRole, Prisma } from '@prisma/types'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { displayNameOf } from 'src/domains/user/admin-label'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'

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
      // The same relations the page's read loads, so an admin's answer keeps the email and the pickup.
      this.prisma.partner.update({
        where: { id: partnerId },
        data: partnerData,
        include: {
          user: { select: { email: true, apiKeyCreatedAt: true, apiKeyRemovedByResetAt: true } },
          pickupLocation: true,
        },
      }),
      this.prisma.partnerAvailabilityChange.create({ data: { ...change, partnerId } }),
    ])
    return new PartnerEntity(partner)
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
