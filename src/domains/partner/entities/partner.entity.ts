import { Partner } from '@prisma/types'
import { LocationColumns, LocationEntity } from 'src/domains/location/entities/location.entity'

// Spec 0078: `personalErasedAt` is optional below, so a place that builds a restaurant by hand need not know it.
// Spec 0079: the two encrypted signing secrets are left out; only the webhook sender and the secret route read them
// (`PartnerRepository.findWebhookTarget`), so an entity can never carry one into an answer or a log. The two dates
// beside them are optional here, filled whenever a whole row is read (every repository query reads one).
export type PartnerColumns = Omit<
  Partner,
  | 'personalErasedAt'
  | 'webhookSecretEncrypted'
  | 'webhookPreviousSecretEncrypted'
  | 'webhookSecretCreatedAt'
  | 'webhookPreviousSecretUntil'
>
type PartnerSecretDates = Partial<Pick<Partner, 'webhookSecretCreatedAt' | 'webhookPreviousSecretUntil'>>

export class PartnerEntity implements PartnerColumns {
  id: string
  name: string
  logo: string | null
  phoneNumber: string | null
  webhookUrl: string | null
  // Spec 0079: when the current signing secret was made (null: none), and until when the previous one still signs.
  // Optional only so hand built test entities may leave them out. addressUpdate reads "no secret" from a missing
  // webhookSecretCreatedAt and would then make a new one over the stored secret; that cannot happen with a real row,
  // because PartnerRepository.toDomain takes a whole Partner row, so a partial select fails the typecheck.
  webhookSecretCreatedAt?: Date | null
  webhookPreviousSecretUntil?: Date | null
  // Whole minutes this restaurant usually needs to prepare an order (spec 0023).
  usualPrepMinutes: number

  // Spec 0029: busy mode, a pause and an admin's disable.
  busyExtraMinutes: number | null
  pausedUntil: Date | null
  disabledAt: Date | null
  disabledReason: string | null

  // Set once this former restaurant's name was erased (spec 0078, AC-19): it is never enabled, edited or given a key again.
  personalErasedAt: Date | null

  userId: string | null
  pickupLocationId: string | null

  // Hydrated fields are populated only when the database query explicitly includes the relation.
  userEmail?: string | null
  // When the restaurant's current API key was made; null: no key (spec 0037). Never the key's hash.
  userApiKeyCreatedAt?: Date | null
  // Row 162: when the restaurant's own reset switched its key off; null otherwise.
  userApiKeyRemovedByResetAt?: Date | null
  pickupLocation?: LocationEntity | null

  createdAt: Date
  updatedAt: Date

  constructor(
    data: PartnerColumns &
      PartnerSecretDates & {
        personalErasedAt?: Date | null
        // `apiKeyCreatedAt` is required whenever the user is loaded (spec 0037 review): a query that
        // loads the email but forgets the key's date fails typecheck instead of showing "No API key".
        user?: { email: string | null; apiKeyCreatedAt: Date | null; apiKeyRemovedByResetAt: Date | null } | null
        pickupLocation?: LocationColumns | null
      },
  ) {
    this.id = data.id

    this.name = data.name
    this.logo = data.logo
    this.phoneNumber = data.phoneNumber
    this.webhookUrl = data.webhookUrl
    this.webhookSecretCreatedAt = data.webhookSecretCreatedAt
    this.webhookPreviousSecretUntil = data.webhookPreviousSecretUntil
    this.usualPrepMinutes = data.usualPrepMinutes
    this.busyExtraMinutes = data.busyExtraMinutes
    this.pausedUntil = data.pausedUntil
    this.disabledAt = data.disabledAt
    this.disabledReason = data.disabledReason
    this.personalErasedAt = data.personalErasedAt ?? null

    this.userId = data.userId
    this.pickupLocationId = data.pickupLocationId

    this.userEmail = data.user ? data.user.email : undefined
    this.userApiKeyCreatedAt = data.user ? data.user.apiKeyCreatedAt : undefined
    this.userApiKeyRemovedByResetAt = data.user ? data.user.apiKeyRemovedByResetAt : undefined

    // undefined = relation not loaded; null = loaded, partner has no pickup location
    if (data.pickupLocation) {
      this.pickupLocation = new LocationEntity(data.pickupLocation)
    } else {
      this.pickupLocation = data.pickupLocation === null ? null : undefined
    }

    this.createdAt = data.createdAt
    this.updatedAt = data.updatedAt
  }
}
