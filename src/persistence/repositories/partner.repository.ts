import { ConflictException, Injectable } from '@nestjs/common'
import { EnumUserRole, Location, Partner, Prisma } from '@prisma/types'
import * as errors from 'src/errors'

import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'
import {
  IPartnerCreate,
  IPartnerCreateWithLogin,
  IPartnerRepository,
  IPartnerUpdate,
  NewWebhookSecret,
  PartnerWebhookTarget,
} from 'src/domains/partner/interfaces/IPartnerRepository'
import { ILocationCreate } from 'src/domains/location/interfaces/ILocationCreate'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { RESTAURANT_ERASED_SENTENCE } from 'src/domains/partner/partner-availability'
import { createPaginator } from '../../rest-api/Paginator'
import { Exact } from 'src/types'
import { escapeLikeText, searchWords } from 'src/rest-api/common/search-fold'

@Injectable()
export class PartnerRepository extends EntityRepository implements IPartnerRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  async findById(partnerId: string) {
    const result = await this.prisma.partner.findUnique({
      where: {
        id: partnerId,
      },
    })

    return result ? this.toDomain(result) : null
  }

  // Spec 0079: the address and the encrypted secrets, null for an unknown restaurant. Never mapped to an entity.
  async findWebhookTarget(partnerId: string): Promise<PartnerWebhookTarget | null> {
    return this.prisma.partner.findUnique({
      where: { id: partnerId },
      select: {
        personalErasedAt: true,
        webhookUrl: true,
        webhookSecretEncrypted: true,
        webhookSecretCreatedAt: true,
        webhookPreviousSecretEncrypted: true,
        webhookPreviousSecretUntil: true,
      },
    })
  }

  // Spec 0079: written only while the restaurant still has an address, was not erased, and still has the secret this one
  // replaces (null when it had none), all checked by the write itself.
  // An erase or an address removal that lands after the caller's read would otherwise leave a secret behind on a
  // restaurant that must hold none. `updateMany` takes such conditions and says how many rows it wrote (0 or 1).
  async saveNewWebhookSecret(partnerId: string, secret: NewWebhookSecret): Promise<boolean> {
    const { count } = await this.prisma.partner.updateMany({
      where: {
        id: partnerId,
        personalErasedAt: null,
        webhookUrl: { not: null },
        webhookSecretEncrypted: secret.webhookPreviousSecretEncrypted,
      },
      data: {
        webhookSecretEncrypted: secret.webhookSecretEncrypted,
        webhookSecretCreatedAt: secret.webhookSecretCreatedAt,
        webhookPreviousSecretEncrypted: secret.webhookPreviousSecretEncrypted,
        webhookPreviousSecretUntil: secret.webhookPreviousSecretUntil,
      },
    })
    return count === 1
  }

  async findByIdOrThrow(partnerId: string) {
    const result = await this.prisma.partner.findUniqueOrThrow({
      where: {
        id: partnerId,
      },
      include: {
        user: { select: { email: true, apiKeyCreatedAt: true, apiKeyRemovedByResetAt: true } },
        pickupLocation: true,
      },
    })

    return this.toDomain(result)
  }

  // The restaurant a user signs in as, or null when the user has none.
  async findByUserId(userId: string) {
    const result = await this.prisma.partner.findUnique({ where: { userId } })
    return result ? this.toDomain(result) : null
  }

  async findByUserIdOrThrow(userId: string) {
    const result = await this.prisma.partner.findFirstOrThrow({
      where: {
        userId,
      },
    })

    return this.toDomain(result)
  }

  async findFirst() {
    const result = await this.prisma.partner.findFirst()
    return result ? this.toDomain(result) : null
  }

  // Every restaurant's pickup point, by name, for the courier app's restaurant layer (spec 0018,
  // AC-4). Only the name and the point: nothing else about a restaurant reaches a rider here.
  async findPickupPoints() {
    const partners = await this.prisma.partner.findMany({
      where: { pickupLocationId: { not: null } },
      select: { id: true, name: true, pickupLocation: { select: { latitude: true, longitude: true } } },
      orderBy: { name: 'asc' },
    })
    return partners.flatMap((partner) =>
      partner.pickupLocation
        ? [
            {
              id: partner.id,
              name: partner.name,
              latitude: partner.pickupLocation.latitude,
              longitude: partner.pickupLocation.longitude,
            },
          ]
        : []
    )
  }

  // The restaurants list (row 106): a search keeps only the restaurants whose ids `matchingIds`
  // finds; no search lists them all, as before.
  // Spec 0108 (AC-6): `searchLoginEmails` false for a dispatcher, who may not learn an email by searching for it.
  async findManyPaginated(page?: number, perPage?: number, search?: string, searchLoginEmails = true) {
    const words = searchWords(search)
    const where: Prisma.PartnerWhereInput = words.length > 0 ? { id: { in: await this.matchingIds(words, searchLoginEmails) } } : {}
    const paginator = createPaginator<Partner, Prisma.PartnerFindManyArgs, Prisma.PartnerDelegate>()
    const result = await paginator(
      this.prisma.partner,
      {
        where,
        orderBy: { createdAt: 'desc' },
        include: {
          user: { select: { email: true, apiKeyCreatedAt: true, apiKeyRemovedByResetAt: true } },
          pickupLocation: true,
        },
      },
      { page, perPage },
    )

    return {
      ...result,
      data: this.toDomainMany(result.data),
    }
  }

  // The ids of the restaurants whose name, pickup address or sign in email holds every folded word
  // (decision 106.1). The fold is spec 0025's `oc_search_fold`, applied here at read time because the
  // address and the email live in other tables. The co-op has dozens of restaurants, so the list of
  // ids stays small. Each word is folded and LIKE escaped before it reaches the query, and Prisma's
  // tagged template sends it as a parameter, never as SQL text.
  private async matchingIds(foldedWords: string[], searchLoginEmails: boolean): Promise<string[]> {
    // `Prisma.empty` adds nothing to the query.
    const email = searchLoginEmails ? Prisma.sql`, u."email"` : Prisma.empty
    const conditions = foldedWords.map(
      // chr(10), a newline, between the fields, so a word cannot match across two of them. LIKE's
      // escape character is the backslash by default, which is what escapeLikeText writes.
      (word) => Prisma.sql`oc_search_fold(concat_ws(chr(10), p."name", l."formattedAddress", l."addressLine1", l."street",
        l."houseNumber", l."city"${email})) LIKE ${'%' + escapeLikeText(word) + '%'}`,
    )
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT p."id" FROM "Partner" p
      LEFT JOIN "Location" l ON l."id" = p."pickupLocationId"
      LEFT JOIN "User" u ON u."id" = p."userId"
      WHERE ${Prisma.join(conditions, ' AND ')}`
    return rows.map((row) => row.id)
  }

  // Nested write: Prisma wraps User and Partner creation in a single implicit transaction — either both are created or neither is.
  async createWithLogin(data: IPartnerCreateWithLogin) {
    const user = await this.prisma.user.create({
      data: {
        email: data.login.email,
        password: data.login.hashedPassword,
        role: [EnumUserRole.PARTNER],
        partner: {
          create: {
            name: data.name,
            phoneNumber: data.phoneNumber ?? null,
            pickupLocationId: data.pickupLocationId ?? null,
            // Left out, the column's default (15) applies.
            ...(data.usualPrepMinutes !== undefined && { usualPrepMinutes: data.usualPrepMinutes }),
          },
        },
      },
      include: {
        partner: {
          include: {
            user: { select: { email: true, apiKeyCreatedAt: true, apiKeyRemovedByResetAt: true } },
            pickupLocation: true,
          },
        },
      },
    })

    if (!user.partner) {
      throw new errors.InternalServerError('Failed to create partner record')
    }

    return this.toDomain(user.partner)
  }

  // Row 302 (spec 0078, AC-19): an erase can land after the caller read the restaurant, so the write itself asks again
  // that the name was not erased. `updateMany` takes such a condition and says how many rows it wrote (0 or 1).
  // `newPickup`: a changed pickup address, which gets a Location row of its own. Both writes are one transaction: the
  // throw undoes the new address too, so a refused edit leaves nothing behind.
  async update(partnerId: string, data: Exact<IPartnerUpdate>, newPickup: ILocationCreate | null = null) {
    const result = await this.prisma.$transaction(async (tx) => {
      const pickup = newPickup ? await tx.location.create({ data: newPickup }) : null
      const { count } = await tx.partner.updateMany({
        where: { id: partnerId, personalErasedAt: null },
        // Prisma leaves a column as it is when its value is `undefined`, so a field that was not sent needs no condition.
        data: {
          name: data.name,
          phoneNumber: data.phoneNumber,
          logo: data.logo,
          webhookUrl: data.webhookUrl,
          pickupLocationId: pickup?.id,
          usualPrepMinutes: data.usualPrepMinutes,
          webhookSecretEncrypted: data.webhookSecretEncrypted,
          webhookSecretCreatedAt: data.webhookSecretCreatedAt,
          webhookPreviousSecretEncrypted: data.webhookPreviousSecretEncrypted,
          webhookPreviousSecretUntil: data.webhookPreviousSecretUntil,
        },
      })
      if (count === 0) throw new ConflictException(RESTAURANT_ERASED_SENTENCE)
      return tx.partner.findUniqueOrThrow({
        where: { id: partnerId },
        include: {
          user: { select: { email: true, apiKeyCreatedAt: true, apiKeyRemovedByResetAt: true } },
          pickupLocation: true,
        },
      })
    })

    return this.toDomain(result)
  }

  async create(data: IPartnerCreate) {
    const result = await this.prisma.partner.create({
      data: {
        name: data.name,
        userId: data.userId,
        logo: data.logo ?? null,
        phoneNumber: data.phoneNumber ?? null,
        webhookUrl: data.webhookUrl ?? null,
        pickupLocationId: data.pickupLocationId ?? null,
      },
    })

    return this.toDomain(result)
  }

  private toDomain(
    data: Partner & {
      user?: { email: string | null; apiKeyCreatedAt: Date | null; apiKeyRemovedByResetAt: Date | null } | null
      pickupLocation?: Location | null
    },
  ) {
    return new PartnerEntity(data)
  }

  private toDomainMany(
    data: (Partner & {
      user?: { email: string | null; apiKeyCreatedAt: Date | null; apiKeyRemovedByResetAt: Date | null } | null
      pickupLocation?: Location | null
    })[],
  ) {
    return data.map((d) => this.toDomain(d))
  }
}
