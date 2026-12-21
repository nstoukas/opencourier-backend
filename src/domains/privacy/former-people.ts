import { Prisma } from '@prisma/types'

// Spec 0078 (AC-11, AC-19): what is left of a rider or a restaurant once their record period is over. A fixed Greek name
// for everyone, so every screen that prints a name keeps working.
const FORMER_RIDER_NAME = 'Πρώην διανομέας'
const FORMER_RESTAURANT_NAME = 'Πρώην κατάστημα'

// The rider's fields an admin's edit records with the value before and after.
export const EMERGENCY_CONTACT_FIELDS = ['emergencyContactName', 'emergencyContactPhone']

// AC-11: at once when a rider leaves, and again whenever they are erased.
export const NO_EMERGENCY_CONTACT = {
  emergencyContactName: null,
  emergencyContactPhone: null,
} satisfies Prisma.CourierUncheckedUpdateInput

// AC-11, the last step. Pay, deliveries and every other row of the rider stay, and their id with them.
export const ERASED_COURIER_VALUES = {
  firstName: FORMER_RIDER_NAME,
  lastName: '',
  phoneNumber: null,
  ...NO_EMERGENCY_CONTACT,
  stripeAccountId: null,
} satisfies Prisma.CourierUncheckedUpdateInput

export const ERASED_LOGIN_VALUES = {
  email: null,
  username: null,
  password: null,
} satisfies Prisma.UserUncheckedUpdateInput

// AC-19, the last step. The pickup address stays: a business address, shared, and the paid distance is checked against it.
export const ERASED_PARTNER_VALUES = {
  name: FORMER_RESTAURANT_NAME,
  logo: null,
  phoneNumber: null,
  webhookUrl: null,
  // Spec 0079: the signing secrets go with the address.
  webhookSecretEncrypted: null,
  webhookSecretCreatedAt: null,
  webhookPreviousSecretEncrypted: null,
  webhookPreviousSecretUntil: null,
  disabledReason: null,
} satisfies Prisma.PartnerUncheckedUpdateInput

// On its deliveries. Their quotes lose the last two.
export const ERASED_PICKUP_VALUES = {
  pickupBusinessName: FORMER_RESTAURANT_NAME,
  pickupName: '',
  pickupPhoneNumber: '',
} satisfies Prisma.DeliveryUncheckedUpdateManyInput
