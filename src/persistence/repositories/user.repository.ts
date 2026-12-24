import { BadRequestException, ConflictException, Injectable } from '@nestjs/common'
import { Prisma, User } from '@prisma/types'
import { Language } from 'src/localization/translate'
import { DASHBOARD_ROLES } from 'src/domains/user/dashboard-login'
import { ADMIN_LABEL_SELECT, AdminLabelSource } from 'src/domains/user/admin-label'
import { RESTAURANT_ERASED_SENTENCE, RESTAURANT_NEEDS_EMAIL_SENTENCE } from 'src/domains/partner/partner-availability'
import { assign } from 'lodash'
import { UserEntity } from '../../domains/user/entities/user.entity'
import { IUserRepository, RestaurantLogin } from '../../domains/user/interfaces/IUserRepository'
import { PrismaService } from '../../services/prisma/prisma.service'
import { EntityRepository } from '../EntityRepository'
import { Exact } from 'src/types'
import { IUserCreate } from 'src/domains/user/interfaces/IUserCreate'

// The last erase of a restaurant can hold its row for up to 2 minutes. A password or a key waits that long, so the admin reads
// why it was refused and not a plain error (row 323). Prisma alone would give up after 5 seconds.
const WAIT_FOR_ERASE = { timeout: 125_000 }

@Injectable()
export class UserRepository extends EntityRepository implements IUserRepository {
  constructor(prisma: PrismaService) {
    super(prisma)
  }

  async create(data: Exact<IUserCreate>) {
    const result = await this.prisma.user.create({
      data: {
        ...data,
      },
    })
    return this.toDomain(result)
  }

  async findById(userId: string) {
    const result = await this.prisma.user.findUniqueOrThrow({
      where: {
        id: userId,
      },
    })
    return this.toDomain(result)
  }

  // The one key lookup (spec 0037): by the hash of the sent key, never the key itself. The column is
  // unique, so `findUnique` reads at most one row through its index.
  async findByApiKeyHash(apiKeyHash: string) {
    const result = await this.prisma.user.findUnique({
      where: { apiKeyHash },
    })
    return result ? this.toDomain(result) : null
  }

  // Row 323 (spec 0078, AC-19): a restaurant's login as stored now, for a password or a key about to be written in `tx`.
  // Takes the lock every erase of a restaurant takes, so none can land between this read and the write. The restaurant
  // first, then its login: the erases' own order, so the two can't deadlock.
  // NO KEY: still waits for the erases, but lets a new order that points at this restaurant be saved meanwhile.
  private async lockRestaurantLogin(partnerId: string, tx: Prisma.TransactionClient) {
    await tx.$queryRaw`SELECT "id" FROM "Partner" WHERE "id" = ${partnerId} FOR NO KEY UPDATE`
    return tx.partner.findUniqueOrThrow({
      where: { id: partnerId },
      select: { personalErasedAt: true, user: { select: { email: true } } },
    })
  }

  // For the admin's two writes below: refuses when an erase landed since the admin's page was checked. A restaurant that
  // had no email then already was erased at its own request, and may still be given a key or a password on purpose.
  private async refuseIfErasedSince(login: RestaurantLogin, tx: Prisma.TransactionClient): Promise<void> {
    const stored = await this.lockRestaurantLogin(login.partnerId, tx)
    if (stored.personalErasedAt) throw new ConflictException(RESTAURANT_ERASED_SENTENCE)
    if (login.hadEmail && !stored.user?.email) throw new BadRequestException(RESTAURANT_NEEDS_EMAIL_SENTENCE)
  }

  // An admin's New API key (spec 0037): the hash and its time are always written together. Answers
  // whether a key was there before, for the log line. The first write only matches a login that has a
  // key; if it matched nothing, the second gives the login its first key.
  // A Remove landing between the two writes is overwritten by the new key: the last admin action wins,
  // as spec 0037 accepts (the admin did ask for a new key). Both writes clear row 162's reset note: the page
  // then shows the key, not why an older one went.
  async replaceApiKeyHash(
    login: RestaurantLogin,
    apiKeyHash: string,
    apiKeyCreatedAt: Date
  ): Promise<{ replaced: boolean }> {
    const data = { apiKeyHash, apiKeyCreatedAt, apiKeyRemovedByResetAt: null }
    return this.prisma.$transaction(async (tx) => {
      await this.refuseIfErasedSince(login, tx)
      const replaced = await tx.user.updateMany({ where: { id: login.userId, apiKeyHash: { not: null } }, data })
      if (replaced.count > 0) return { replaced: true }
      await tx.user.update({ where: { id: login.userId }, data })
      return { replaced: false }
    }, WAIT_FOR_ERASE)
  }

  // An admin's Remove key (spec 0037). Answers whether there was a key to remove, for the log line.
  // An admin's removal is not the reset's, so it clears row 162's note. With no key it matches nothing, and a
  // reset's note (still the reason there is no key) stays.
  async removeApiKey(userId: string): Promise<{ removed: boolean }> {
    const result = await this.prisma.user.updateMany({
      where: { id: userId, apiKeyHash: { not: null } },
      data: { apiKeyHash: null, apiKeyCreatedAt: null, apiKeyRemovedByResetAt: null },
    })
    return { removed: result.count > 0 }
  }

  // Row 153: a restaurant's own reset by emailed code. The password, the time older sessions stop
  // working, and the API key switched off (row 110's rule: whoever had the old password loses the key too).
  // No new key: only an admin makes one, shown once to them (spec 0037). Answers whether a key was removed.
  // Null: the login was erased since the code was claimed, and nothing was saved (row 323).
  async setPasswordAndRemoveApiKey(
    login: { partnerId: string; userId: string },
    password: string,
    credentialsChangedAt: Date
  ): Promise<{ apiKeyRemoved: boolean } | null> {
    // One transaction, like setPasswordAndReplaceApiKey below: the key is switched off only where one exists,
    // and the count says whether it was. Only then is the time noted for the admin page (row 162): a reset of a
    // login with no key leaves the note as it was.
    return this.prisma.$transaction(async (tx) => {
      const stored = await this.lockRestaurantLogin(login.partnerId, tx)
      if (!stored.user?.email) return null
      await tx.user.update({ where: { id: login.userId }, data: { password, credentialsChangedAt } })
      const keyWrite = await tx.user.updateMany({
        where: { id: login.userId, apiKeyHash: { not: null } },
        data: { apiKeyHash: null, apiKeyCreatedAt: null, apiKeyRemovedByResetAt: credentialsChangedAt },
      })
      return { apiKeyRemoved: keyWrite.count > 0 }
    }, WAIT_FOR_ERASE)
  }

  // An admin's Set New Password (specs 0013 and 0037). One database transaction (both writes land or
  // neither does): the password and its time, then the key replaced only where one exists. So the new
  // password never works beside the old key, and a Remove made at the same moment is never undone:
  // whichever lands second sees the other's result. Answers whether the new key was stored.
  async setPasswordAndReplaceApiKey(
    login: RestaurantLogin,
    password: string,
    credentialsChangedAt: Date,
    apiKeyHash: string
  ): Promise<{ apiKeyReplaced: boolean }> {
    return this.prisma.$transaction(async (tx) => {
      await this.refuseIfErasedSince(login, tx)
      await tx.user.update({ where: { id: login.userId }, data: { password, credentialsChangedAt } })
      const keyWrite = await tx.user.updateMany({
        where: { id: login.userId, apiKeyHash: { not: null } },
        data: { apiKeyHash, apiKeyCreatedAt: credentialsChangedAt, apiKeyRemovedByResetAt: null },
      })
      return { apiKeyReplaced: keyWrite.count > 0 }
    }, WAIT_FOR_ERASE)
  }

  async findByIdWithCourier(userId: string) {
    const result = await this.prisma.user.findUniqueOrThrow({
      where: {
        id: userId,
      },
      include: {
        courier: true,
      },
    })
    return assign(this.toDomain(result))
  }

  async findUserWithEmail(email: string) {
    const result = await this.prisma.user.findUnique({
      where: {
        email,
      },
    })
    return result ? this.toDomain(result) : undefined
  }

  // Any account with this email, whatever its capitals (spec 0013): stored emails may predate the
  // lower casing, and "Nikos@x.gr" and "nikos@x.gr" must not become two logins.
  async findUserWithEmailIgnoringCase(email: string) {
    const result = await this.prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
    })
    return result ? this.toDomain(result) : undefined
  }

  async findByEmail(email: string) {
    const result = await this.prisma.user.findUniqueOrThrow({
      where: {
        email,
      },
    })
    return this.toDomain(result)
  }

  async findByUsername(username: string) {
    const result = await this.prisma.user.findUnique({
      where: {
        username,
      },
    })
    if (!result) {
      throw new Error('No User found')
    }
    return this.toDomain(result)
  }

  findByCustomerPhone(number: string) {
    throw new Error('Not implemented')
  }

  findByGroupId(groupId: string) {
    throw new Error('Not implemented')
  }

  // Spec 0054 (AC-1, AC-2): the language a person chose. Only this column, nothing else from a request.
  // The data goes through a plain record because the generated client learns the column only at the
  // `prisma generate` after its migration; until then the typed input has no `language` field.
  async setLanguage(userId: string, language: Language): Promise<void> {
    const data: Record<string, unknown> = { language }
    await this.prisma.user.update({ where: { id: userId }, data: data as Prisma.UserUpdateInput, select: { id: true } })
  }

  // Row 268: stores the admin's own display name (already trimmed; null clears it).
  async setDisplayName(userId: string, displayName: string | null): Promise<void> {
    await this.prisma.user.update({ where: { id: userId }, data: { displayName }, select: { id: true } })
  }

  async countAll() {
    return this.prisma.user.count()
  }

  // Row 255: the login fields of the admins among `ids`, for naming who acted on a record that keeps only a user id
  // (a dispatch stop, a shift slot change, a hand offer's reason). Only dashboard logins (an admin's or, spec 0108, a dispatcher's, closed ones
  // too): a rider's or a restaurant's id gets nothing.
  // Row 268: with the display name, which the label prefers.
  async findAdminLogins(ids: string[]): Promise<AdminLabelSource[]> {
    if (ids.length === 0) return []
    return this.prisma.user.findMany({
      where: { id: { in: ids }, role: { hasSome: DASHBOARD_ROLES } },
      select: ADMIN_LABEL_SELECT,
    })
  }

  // Spec 0107: every admin account, for the History page's picker. Spec 0108: dispatchers and closed logins too, since their
  // acts stay in the history.
  async findAllAdmins(): Promise<(AdminLabelSource & { closedAt: Date | null })[]> {
    return this.prisma.user.findMany({
      where: { role: { hasSome: DASHBOARD_ROLES } },
      select: { ...ADMIN_LABEL_SELECT, closedAt: true },
    })
  }

  // Spec 0107: whether this account is there.
  async exists(userId: string): Promise<boolean> {
    return (await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true } })) !== null
  }

  private toDomain(data: User) {
    return new UserEntity(data)
  }

  private toDomainMany(data: User[]) {
    return data.map((d) => this.toDomain(d))
  }
}
