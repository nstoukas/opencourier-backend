import { PaginatedResult } from 'src/core/models/Pagination'
import { ILocationCreate } from 'src/domains/location/interfaces/ILocationCreate'
import { PartnerEntity } from '../entities/partner.entity'

export interface IPartnerCreate {
  name: string
  userId: string
  logo?: string | null
  phoneNumber?: string | null
  webhookUrl?: string | null
  pickupLocationId?: string | null
}

export interface IPartnerUpdate {
  name?: string
  phoneNumber?: string | null
  logo?: string | null
  webhookUrl?: string | null
  usualPrepMinutes?: number
  // Spec 0079: the signing secrets, already encrypted. Written together, or all four cleared (null).
  webhookSecretEncrypted?: string | null
  webhookSecretCreatedAt?: Date | null
  webhookPreviousSecretEncrypted?: string | null
  webhookPreviousSecretUntil?: Date | null
}

// Spec 0079: what the webhook sender and the secret route need, read apart from the entity so the encrypted
// secrets never reach one.
export interface PartnerWebhookTarget {
  // Set once the restaurant's name was erased (spec 0078, AC-19): it gets no new secret. Optional, so only a caller that
  // needs it has to know it.
  personalErasedAt?: Date | null
  webhookUrl: string | null
  webhookSecretEncrypted: string | null
  webhookSecretCreatedAt: Date | null
  webhookPreviousSecretEncrypted: string | null
  webhookPreviousSecretUntil: Date | null
}

// Spec 0079: the four columns a new secret writes; the previous pair is null when there was no secret before.
export interface NewWebhookSecret {
  webhookSecretEncrypted: string
  webhookSecretCreatedAt: Date
  webhookPreviousSecretEncrypted: string | null
  webhookPreviousSecretUntil: Date | null
}

export interface IPartnerCreateWithLogin {
  name: string
  phoneNumber?: string | null
  usualPrepMinutes?: number
  pickupLocationId?: string | null
  login: {
    email: string
    hashedPassword: string
  }
}

export interface IPartnerRepository {
  findById(partnerId: string): Promise<PartnerEntity | null>
  findByUserIdOrThrow(userId: string): Promise<PartnerEntity>
  findByIdOrThrow(partnerId: string): Promise<PartnerEntity>
  create(data: IPartnerCreate): Promise<PartnerEntity>
  createWithLogin(data: IPartnerCreateWithLogin): Promise<PartnerEntity>
  // Refuses (409) a restaurant whose name was erased, and then writes nothing, `newPickup` included (row 302).
  update(partnerId: string, data: IPartnerUpdate, newPickup?: ILocationCreate | null): Promise<PartnerEntity>
  // `search`: name, pickup address or sign in email, every word folded and matched (row 106).
  findManyPaginated(page?: number, perPage?: number, search?: string): Promise<PaginatedResult<PartnerEntity>>
  // Spec 0018 (AC-4): every restaurant's name and pickup point, for the courier map.
  findPickupPoints(): Promise<{ id: string; name: string; latitude: number; longitude: number }[]>
}
