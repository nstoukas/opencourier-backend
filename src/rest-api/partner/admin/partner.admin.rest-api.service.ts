import { EnumUserRole } from '@prisma/types'
import { ConflictException, Injectable, Logger } from '@nestjs/common'
import * as errors from 'src/errors'
import { hashApiKey, makeApiKey } from 'src/domains/auth/api-key'
import { PasswordService } from 'src/domains/auth/password.service'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { ILocationCreate } from 'src/domains/location/interfaces/ILocationCreate'
import { LocationEntity } from 'src/domains/location/entities/location.entity'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { RESTAURANT_ERASED_SENTENCE } from 'src/domains/partner/partner-availability'
import { IPartnerUpdate } from 'src/domains/partner/interfaces/IPartnerRepository'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { freeLoginEmail } from 'src/domains/user/login-email'
import { RestaurantLogin } from 'src/domains/user/interfaces/IUserRepository'
import { UserDomainService } from 'src/domains/user/user.domain.service'
import { PartnerCreateAdminInput } from './queries/partner-create.admin.input'
import { PartnerUpdateAdminInput } from './queries/partner-update.admin.input'
import { PickupAddressAdminInput } from './queries/pickup-address.admin.input'
import { PartnerWebhookAdminService } from './partner-webhook.admin.service'

// Row 150 (live check): two coordinates closer than this, in degrees (about 0.1 mm), are the same point.
const SAME_POINT_DEGREES = 1e-9

@Injectable()
export class PartnerAdminRestApiService {
  private readonly logger = new Logger(PartnerAdminRestApiService.name)

  constructor(
    private partnerDomainService: PartnerDomainService,
    private locationDomainService: LocationDomainService,
    private userDomainService: UserDomainService,
    private passwordService: PasswordService,
    private partnerWebhookAdminService: PartnerWebhookAdminService,
  ) {}

  async createRestaurant(input: PartnerCreateAdminInput): Promise<PartnerEntity> {
    const email = input.email.trim().toLowerCase()
    const userExists = await this.userDomainService.findUserWithEmail(email)
    if (userExists) {
      throw new errors.UserExistsException('A partner with this email already exists')
    }

    const hashedPassword = await this.passwordService.hash(input.password)
    // Spec 0037, AC-8: a new restaurant has no API key until an admin makes one.

    let locationId: string | null = null
    if (input.pickupAddress) {
      const location = await this.locationDomainService.create(this.toLocationCreate(input.pickupAddress))
      locationId = location.id
    }

    return this.partnerDomainService.createWithLogin({
      name: input.name.trim(),
      phoneNumber: input.phoneNumber ?? null,
      pickupLocationId: locationId,
      // `?? undefined`: a null from the client counts as not sent, since the column cannot hold null.
      usualPrepMinutes: input.usualPrepMinutes ?? undefined,
      login: {
        email,
        hashedPassword,
      },
    })
  }

  // Row 297: the new login email an admin gives with Enable, checked before anything is written. A restaurant that still has
  // its login keeps it, so an email sent for one is not even checked.
  async newLoginEmail(partner: PartnerEntity, email: string | undefined): Promise<string | null> {
    return partner.userEmail ? null : freeLoginEmail(this.userDomainService, email)
  }

  // Spec 0079: also answers the webhook secret the edit made, if any (shown once).
  async updateRestaurant(
    partnerId: string,
    input: PartnerUpdateAdminInput,
    adminUserId: string,
  ): Promise<{ partner: PartnerEntity; newWebhookSecret: string | null }> {
    const partner = await this.partnerDomainService.getByIdOrThrow(partnerId)
    this.refuseIfErased(partner)

    // Spec 0079 (AC-8, AC-10): the webhook address is checked, and its secret made or cleared with it.
    const webhook =
      input.webhookUrl !== undefined
        ? this.partnerWebhookAdminService.addressUpdate(partner, input.webhookUrl, adminUserId, new Date())
        : null
    // Row 412: before anything is saved.
    if (webhook?.data.webhookUrl) await this.partnerWebhookAdminService.refuseInnerAddress(webhook.data.webhookUrl)

    const newPickup = await this.newPickupOf(partner, input.pickupAddress)

    let updateData: IPartnerUpdate = {}
    if (input.name !== undefined) updateData.name = input.name.trim()
    if (input.phoneNumber !== undefined) updateData.phoneNumber = input.phoneNumber
    if (input.logo !== undefined) updateData.logo = input.logo
    if (webhook) updateData = { ...updateData, ...webhook.data }
    if (input.usualPrepMinutes !== undefined && input.usualPrepMinutes !== null) updateData.usualPrepMinutes = input.usualPrepMinutes

    const newWebhookSecret = webhook?.newWebhookSecret ?? null
    if (Object.keys(updateData).length > 0 || newPickup) {
      // Row 302: refuses (409) when the restaurant was erased since it was read above. Nothing is saved or logged then.
      const saved = await this.partnerDomainService.update(partnerId, updateData, newPickup)
      if (webhook) this.partnerWebhookAdminService.logSaved(webhook)
      return { partner: saved, newWebhookSecret }
    }
    return { partner: await this.partnerDomainService.getByIdOrThrow(partnerId), newWebhookSecret }
  }

  // Row 150: a changed pickup address gets a Location row of its own, and the restaurant points at it. The
  // old row is never written: a Location can be shared (quotes and deliveries find or create one by address
  // and point), so an update in place would move every quote and delivery on it too, as row 102 found for
  // drop offs. An edit that changes nothing keeps the row, and this answers null.
  // Row 302: only what the new row holds; it is made with the restaurant's own write, all or nothing.
  private async newPickupOf(
    partner: PartnerEntity,
    pickupAddress: PartnerUpdateAdminInput['pickupAddress'],
  ): Promise<ILocationCreate | null> {
    if (!pickupAddress) return null
    const current = partner.pickupLocationId ? await this.locationDomainService.getById(partner.pickupLocationId) : null
    if (current && this.isSamePickup(current, pickupAddress)) return null
    return this.toLocationCreate(pickupAddress)
  }

  // Answers the restaurant's new API key when it had one, else null (spec 0037, AC-1).
  async rotatePassword(partnerId: string, newPassword: string, adminUserId: string): Promise<string | null> {
    const login = await this.restaurantLoginNotAdmin(partnerId)

    const hashedPassword = await this.passwordService.hash(newPassword)
    // Spec 0037: a password change also replaces the restaurant's API key, if it has one, so whoever
    // had the old password loses the key too. The key is made first and kept only if it was stored.
    const apiKey = makeApiKey()
    // The time is set with the password, so every older restaurant session is refused (spec 0013,
    // AC-9). `new Date()` is Node's clock, the one that signs each token's issue time.
    const { apiKeyReplaced } = await this.userDomainService.setPasswordAndReplaceApiKey(
      login,
      hashedPassword,
      new Date(),
      hashApiKey(apiKey)
    )
    // Ids only, never the password or the key (spec 0013, AC-10; spec 0037, AC-12).
    this.logger.log(
      `Admin ${adminUserId} set a new password for partner ${partnerId}${apiKeyReplaced ? ' and replaced its API key' : ''}`
    )
    return apiKeyReplaced ? apiKey : null
  }

  // An admin's New API key (spec 0037, AC-3): a new key, shown once in the answer; any earlier key of
  // this restaurant stops working in the same write.
  async createApiKey(partnerId: string, adminUserId: string): Promise<{ apiKey: string; apiKeyCreatedAt: Date }> {
    const login = await this.restaurantLoginNotAdmin(partnerId)
    const apiKey = makeApiKey()
    const apiKeyCreatedAt = new Date()
    const { replaced } = await this.userDomainService.replaceApiKeyHash(login, hashApiKey(apiKey), apiKeyCreatedAt)
    // Ids only, never the key or its hash (AC-12).
    this.logger.log(
      replaced
        ? `Admin ${adminUserId} replaced the API key of partner ${partnerId}`
        : `Admin ${adminUserId} made a new API key for partner ${partnerId}`
    )
    return { apiKey, apiKeyCreatedAt }
  }

  // An admin's Remove key (spec 0037, AC-4). Allowed for any login, even one that is also an admin:
  // removing a key signs nobody out, and a key must always be removable (AC-11).
  async removeApiKey(partnerId: string, adminUserId: string): Promise<void> {
    const partner = await this.partnerDomainService.getByIdOrThrow(partnerId)
    if (!partner.userId) {
      throw new errors.NotFoundException('This partner has no login user')
    }
    const { removed } = await this.userDomainService.removeApiKey(partner.userId)
    // Only when there was a key; a removal with nothing to remove logs nothing (AC-12).
    if (removed) {
      this.logger.log(`Admin ${adminUserId} removed the API key of partner ${partnerId}`)
    }
  }

  // Spec 0078 (AC-19), row 296: nothing new is written on a restaurant whose name was erased (409), the rider's rule.
  private refuseIfErased(partner: PartnerEntity): void {
    if (partner.personalErasedAt) throw new ConflictException(RESTAURANT_ERASED_SENTENCE)
  }

  // The restaurant's login, refusing an erased restaurant (409), one with no login (404) and a login that is also an
  // admin (403). A password change ends every older session (spec 0013) and these routes never sign
  // an admin out (AC-10); a key is never made for an admin login either (spec 0037, AC-11).
  // Row 323: the write asks again about the erase, which is why it also gets the restaurant's id and `hadEmail`.
  private async restaurantLoginNotAdmin(partnerId: string): Promise<RestaurantLogin> {
    const partner = await this.partnerDomainService.getByIdOrThrow(partnerId)
    this.refuseIfErased(partner)
    if (!partner.userId) {
      throw new errors.NotFoundException('This partner has no login user')
    }
    const user = await this.userDomainService.findById(partner.userId)
    if (user.role.includes(EnumUserRole.ADMIN)) {
      throw new errors.ForbiddenException('This login also belongs to an admin.')
    }
    return { partnerId, userId: partner.userId, hadEmail: !!user.email }
  }

  // AIFLOW-NOTE: countryCode is included in formattedAddress for multi-country compatibility across the backend
  private buildFormattedAddress(input: PickupAddressAdminInput): string {
    if (input.formattedAddress && input.formattedAddress.trim() !== '') {
      return input.formattedAddress.trim()
    }
    const streetWithNumber = [input.street, input.houseNumber].filter(Boolean).join(' ')
    const parts = [streetWithNumber, input.city, input.state, input.zipCode, input.countryCode].filter(Boolean)
    return parts.join(', ')
  }

  private toLocationCreate(input: PickupAddressAdminInput): ILocationCreate {
    return {
      street: input.street,
      houseNumber: input.houseNumber,
      city: input.city,
      state: input.state,
      stateCode: input.state,
      zipCode: input.zipCode,
      countryCode: input.countryCode,
      latitude: input.latitude,
      longitude: input.longitude,
      formattedAddress: this.buildFormattedAddress(input),
    }
  }

  // Row 150: whether the saved row already holds this address and point, every field the edit writes.
  private isSamePickup(current: LocationEntity, input: PickupAddressAdminInput): boolean {
    const wanted = this.toLocationCreate(input)
    // `?? null` on both sides: a field left out of the input (undefined) and an empty column (null) match.
    const same = (saved: unknown, sent: unknown) => (saved ?? null) === (sent ?? null)
    const samePoint = (saved: number, sent: number | undefined) =>
      typeof sent === 'number' && Math.abs(saved - sent) < SAME_POINT_DEGREES
    return (
      same(current.street, wanted.street) &&
      same(current.houseNumber, wanted.houseNumber) &&
      same(current.city, wanted.city) &&
      same(current.state, wanted.state) &&
      same(current.zipCode, wanted.zipCode) &&
      same(current.countryCode, wanted.countryCode) &&
      // Live check of row 150: a coordinate comes back from the database slightly rounded (39.360204381044674 is
      // stored as 39.36020438104467), so an exact comparison never matched and every save made a new row.
      // Within a billionth of a degree (about 0.1 mm) counts as the same point.
      samePoint(current.latitude, wanted.latitude) &&
      samePoint(current.longitude, wanted.longitude) &&
      same(current.formattedAddress, wanted.formattedAddress)
    )
  }
}
