import { createHash } from 'crypto'
import { Prisma } from '@prisma/types'
import { renderEventMessage } from 'src/localization/translate'
import { EventMessageCode, EventMessageParams } from 'src/shared-types/event-messages'
import { PERSONAL_DATA_REGISTER, PersonalDataKind, TableRegister } from './personal-data-register'
import { secretCode } from './secret-code'

// Spec 0078 (AC-27): the cleaned copy kept for 5 years, made from a restored throwaway database. No customer details,
// free text, messages, positions, logins, phones or emails, and no name for a rider who has left. Names of current
// riders and of restaurants, pay, hours, bills and event codes stay, and so does every id and date. The ids still lead back
// to a person for someone who also has the live database: the copy holds no names, but it is not anonymous. An admin's code
// alone does not lead back to the admin: it needs a secret that is gone when the run ends (secret-code.ts, spec 0116).
//
// It follows the personal data register: every column the register lists under a kind other than RECORD or PERSON_ID
// has one rule below. A new column in the register with no rule here stops the command before it changes anything
// (`columnsWithoutRule`), so nothing personal can slip into the copy unseen.

// What happens to a column in the copy.
export type CleanedCopyRule =
  // Null, or the empty value of a column that can't be null ('' for text, an empty list for a list).
  | 'CLEAR'
  // Every row of the table is deleted: the table holds nothing the 5 year record needs.
  | 'ROWS_DELETED'
  // Kept on purpose; the comment beside it says why.
  | 'KEEP'
  // A customer's door: cleared, the point rounded to the neighbourhood (2 decimals, about 1 km), unless the address is
  // a restaurant's pickup, which is a business address and stays.
  | 'AREA_ONLY'
  // A rider who has left (deactivated): `Former rider` and a short code instead of the name (formerRiderName).
  | 'FORMER_RIDER_NAME'
  // An admin's name or login copied into a record: `Admin` and a short code (adminCode).
  | 'ADMIN_CODE'
  // An event's sentence and values: the note, the door and the admin go, the rest stays (cleanedEventText).
  | 'EVENT_TEXT'
  // A folded copy the database's trigger writes again whenever its fields change.
  | 'REFOLDED'

// The kinds that stay whole in the copy: ids of things and of people, dates, amounts, codes, the co-op's settings.
const KEPT_KINDS: readonly PersonalDataKind[] = ['RECORD', 'PERSON_ID']

// `Partial<Record<...>>`: only the tables with personal columns are here.
const CLEANED_COPY_RULES: Partial<Record<Prisma.ModelName, Record<string, CleanedCopyRule>>> = {
  User: {
    email: 'CLEAR',
    password: 'CLEAR',
    username: 'CLEAR',
    apiKeyHash: 'CLEAR',
    displayName: 'ADMIN_CODE',
  },
  Courier: {
    // A current rider keeps their name; only one who has left loses it.
    firstName: 'FORMER_RIDER_NAME',
    lastName: 'FORMER_RIDER_NAME',
    phoneNumber: 'CLEAR',
    emergencyContactName: 'CLEAR',
    emergencyContactPhone: 'CLEAR',
    stripeAccountId: 'CLEAR',
    currentLocation: 'CLEAR',
    currentLocationAt: 'CLEAR',
    searchFold: 'REFOLDED',
  },
  CourierSetting: {
    deliveryPolygon: 'ROWS_DELETED',
    vehicleType: 'ROWS_DELETED',
    preferredAreas: 'ROWS_DELETED',
    shiftAvailability: 'ROWS_DELETED',
    deliveryPreferences: 'ROWS_DELETED',
    foodPreferences: 'ROWS_DELETED',
    earningGoals: 'ROWS_DELETED',
    deliverySpeed: 'ROWS_DELETED',
    restaurantTypes: 'ROWS_DELETED',
    cuisineTypes: 'ROWS_DELETED',
    preferredRestaurantPartners: 'ROWS_DELETED',
    dietaryRestrictions: 'ROWS_DELETED',
    payRate: 'ROWS_DELETED',
  },
  CourierDevice: { token: 'ROWS_DELETED' },
  // Who was signed in on what phone (spec 0117): of no use in a copy kept for years.
  CourierLogin: { phoneModel: 'ROWS_DELETED' },
  // A name, a phone or an emergency contact before and after the change; the kind of change and when stay.
  CourierAccountChange: { oldValue: 'CLEAR', newValue: 'CLEAR', reason: 'CLEAR' },
  Partner: {
    name: 'KEEP',
    // The restaurant's own picture, not a person's.
    logo: 'KEEP',
    phoneNumber: 'CLEAR',
    // It can hold a key of the restaurant's own system.
    webhookUrl: 'CLEAR',
    // The keys that sign its messages (spec 0079), encrypted: a login, so none in the copy.
    webhookSecretEncrypted: 'CLEAR',
    webhookPreviousSecretEncrypted: 'CLEAR',
    disabledReason: 'CLEAR',
  },
  PartnerAvailabilityChange: { reason: 'CLEAR' },
  SavedCustomer: {
    name: 'ROWS_DELETED',
    phone: 'ROWS_DELETED',
    notes: 'ROWS_DELETED',
    addressLine1: 'ROWS_DELETED',
    addressLine2: 'ROWS_DELETED',
    city: 'ROWS_DELETED',
    zipCode: 'ROWS_DELETED',
    latitude: 'ROWS_DELETED',
    longitude: 'ROWS_DELETED',
    formattedAddress: 'ROWS_DELETED',
    floor: 'ROWS_DELETED',
    doorbell: 'ROWS_DELETED',
  },
  Delivery: {
    dropoffName: 'CLEAR',
    dropoffPhoneNumber: 'CLEAR',
    dropoffBusinessName: 'CLEAR',
    dropoffNotes: 'CLEAR',
    dropoffSellerNotes: 'CLEAR',
    dropoffVerification: 'CLEAR',
    dropoffFloor: 'CLEAR',
    dropoffDoorbell: 'CLEAR',
    dropoffCorrectedLatitude: 'CLEAR',
    dropoffCorrectedLongitude: 'CLEAR',
    // The id stays; the address it points at is made area only (Location below).
    dropoffLocationId: 'KEEP',
    customerNotes: 'CLEAR',
    undeliverableReason: 'CLEAR',
    pickupNotes: 'CLEAR',
    pickupVerification: 'CLEAR',
    returnVerification: 'CLEAR',
    externalUserInfo: 'CLEAR',
    orderItems: 'CLEAR',
    imageType: 'CLEAR',
    imageName: 'CLEAR',
    imageData: 'CLEAR',
    // Whom the rider asked for at the restaurant, and their phone.
    pickupName: 'CLEAR',
    pickupPhoneNumber: 'CLEAR',
    // The restaurant's name, typed on each order: searched for customers first (kept-text.ts).
    pickupBusinessName: 'KEEP',
    searchFold: 'REFOLDED',
  },
  DeliveryQuote: {
    dropoffName: 'CLEAR',
    dropoffPhoneNumber: 'CLEAR',
    dropoffLocationId: 'KEEP',
    pickupName: 'CLEAR',
    pickupPhoneNumber: 'CLEAR',
  },
  Location: {
    addressLine1: 'AREA_ONLY',
    addressLine2: 'AREA_ONLY',
    street: 'AREA_ONLY',
    houseNumber: 'AREA_ONLY',
    zipCode: 'AREA_ONLY',
    formattedAddress: 'AREA_ONLY',
    longitude: 'AREA_ONLY',
    latitude: 'AREA_ONLY',
  },
  DeliveryEvent: { message: 'EVENT_TEXT', messageParams: 'EVENT_TEXT' },
  OfferReason: {
    // The offered rider's own figures: why the offer went to them, kept with the record (binding value 1).
    values: 'KEEP',
    // The other riders compared: the live database empties it after offerComparisonRetentionMonths, shorter than 5 years.
    candidates: 'CLEAR',
  },
  LocationNote: { note: 'ROWS_DELETED', latitude: 'ROWS_DELETED', longitude: 'ROWS_DELETED' },
  LocationNoteFlag: { reason: 'ROWS_DELETED' },
  Complaint: { text: 'CLEAR', riderReply: 'CLEAR', outcome: 'CLEAR', withdrawnReason: 'CLEAR', photoKey: 'CLEAR' },
  ReviewRequest: { note: 'CLEAR', answer: 'CLEAR' },
  DeliveryRemovalRequest: { note: 'CLEAR', decisionNote: 'CLEAR' },
  DeliveryIssue: { note: 'CLEAR' },
  ProductReport: { note: 'CLEAR', resolution: 'CLEAR' },
  SplitRequest: { adminNote: 'CLEAR' },
  SosIncident: { note: 'CLEAR' },
  SosLocationPoint: {
    latitude: 'ROWS_DELETED',
    longitude: 'ROWS_DELETED',
    accuracyMetres: 'ROWS_DELETED',
    recordedAt: 'ROWS_DELETED',
  },
  ChatMessage: { body: 'ROWS_DELETED' },
  Comment: { text: 'ROWS_DELETED' },
  CourierCompensation: { message: 'CLEAR' },
  PartnerCharge: { waivedByLabel: 'ADMIN_CODE', waiveReason: 'CLEAR' },
  PartnerBill: { billedByLabel: 'ADMIN_CODE', undoneByLabel: 'ADMIN_CODE', undoReason: 'CLEAR' },
  // The rider's account at the payment provider, like Courier.stripeAccountId. The amounts stay.
  Transfer: { destination: 'CLEAR', destinationPayment: 'CLEAR' },
  StripePaymentData: { paymentMethodId: 'CLEAR' },
  DispatchStop: { reasonText: 'CLEAR' },
  DataRequest: { phone: 'CLEAR' },
}

// Where a restaurant's own address is used. A Location row any of these points at is a business address and stays whole.
export const PICKUP_ADDRESS_COLUMNS: readonly [Prisma.ModelName, string][] = [
  ['Partner', 'pickupLocationId'],
  ['Delivery', 'pickupLocationId'],
  ['DeliveryQuote', 'pickupLocationId'],
]

// The date that tells each app a row was erased, set where it is still empty, so the copy reads "Customer details
// erased" and "(text erased)" like the live apps do.
export const ERASED_MARKERS: Partial<Record<Prisma.ModelName, string>> = {
  Delivery: 'customerErasedAt',
  Complaint: 'textErasedAt',
  ReviewRequest: 'textErasedAt',
  DeliveryRemovalRequest: 'textErasedAt',
  DeliveryIssue: 'textErasedAt',
  ProductReport: 'textErasedAt',
  SplitRequest: 'textErasedAt',
  SosIncident: 'textErasedAt',
}

// "Table.column" for every register column that needs a rule and has none, and every rule that names no such column.
// Either one stops the command before it changes anything.
export function columnsWithoutRule(
  register: Partial<Record<string, TableRegister>> = PERSONAL_DATA_REGISTER,
  rules: Partial<Record<string, Record<string, CleanedCopyRule>>> = CLEANED_COPY_RULES
): { missing: string[]; unknown: string[] } {
  const needed = columnsNeedingARule(register)
  const ruled = new Set(
    Object.entries(rules).flatMap(([table, columns]) =>
      Object.keys(columns ?? {}).map((column) => `${table}.${column}`)
    )
  )
  return {
    missing: [...needed].filter((name) => !ruled.has(name)).sort(),
    unknown: [...ruled].filter((name) => !needed.has(name)).sort(),
  }
}

// "Table.column" for every register column under a kind the copy does not keep whole.
function columnsNeedingARule(register: Partial<Record<string, TableRegister>>): Set<string> {
  const needed = new Set<string>()
  for (const [table, kinds] of Object.entries(register)) {
    const personal = Object.entries(kinds ?? {}).filter(([kind]) => !KEPT_KINDS.includes(kind as PersonalDataKind))
    for (const [, columns] of personal) for (const column of columns) needed.add(`${table}.${column}`)
  }
  return needed
}

// The columns of one table under one rule.
export function columnsUnder(table: Prisma.ModelName, rule: CleanedCopyRule): string[] {
  return Object.entries(CLEANED_COPY_RULES[table] ?? {})
    .filter(([, ruleOf]) => ruleOf === rule)
    .map(([column]) => column)
}

// Every table with a column under this rule.
export function tablesUnder(rule: CleanedCopyRule): Prisma.ModelName[] {
  return (Object.keys(CLEANED_COPY_RULES) as Prisma.ModelName[]).filter((table) => columnsUnder(table, rule).length > 0)
}

// The first 8 characters of a plain SHA-256 hash, with no secret. Only for a former rider's record id: the id stays in the
// same row, so there is nothing to guess, and the rider has the same code in every copy. Anything a person typed needs
// `secretCode` instead: a plain hash of a phone or a name can be found by trying them all.
function shortCode(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 8)
}

// Spec 0078, Value sourcing: a former rider's number.
export function formerRiderName(courierId: string): string {
  return `Former rider ${shortCode(courierId)}`
}

export function adminCode(label: string, secret: Buffer): string {
  return isAdminCode(label) ? label : `Admin ${secretCode('Admin', label, secret)}`
}

// Already a code: running the command again leaves it as it is, so a second run changes nothing. The same pattern is
// asked in SQL (cleaned-copy.repository.ts), so it is kept as text.
export const ADMIN_CODE_PATTERN = '^Admin [0-9a-f]{8}$'

function isAdminCode(value: string): boolean {
  return new RegExp(ADMIN_CODE_PATTERN).test(value)
}

// An event as the copy keeps it, or null when it holds nothing to clean. The words and the door go the way the
// nightly erasing does it (`noteErased`, `pointErased`), so every app shows it the same; the English sentence is built
// again from what is left. An event with no code is from before spec 0054 and has only its sentence: it is emptied.
export function cleanedEventText(
  messageCode: string | null,
  params: EventMessageParams | null,
  message: string | null,
  secret: Buffer
): { messageParams: EventMessageParams | null; message: string } | null {
  if (!messageCode) return message ? { messageParams: params, message: '' } : null
  const cleaned = {
    ...(params ?? {}),
    ...wordsErased(params),
    ...doorErased(messageCode, params),
    ...adminCoded(params, secret),
  }
  const changed = Object.keys(cleaned).some((key) => cleaned[key] !== params?.[key])
  return changed ? { messageParams: cleaned, message: renderEventMessage('en', messageCode, cleaned) } : null
}

// Someone's own words: the same mark the nightly erasing leaves (event-notes.ts).
function wordsErased(params: EventMessageParams | null): EventMessageParams {
  return isLeft(params?.note) ? { note: '', noteErased: true } : {}
}

// The events whose `from` and `to` say who cancelled (spec 0110), not a door, so the copy keeps them. On any other event
// the two are cleaned, so a new event that holds a door can't slip through. The same list is asked in SQL (eventTextLeft
// in cleaned-copy.repository.ts). `satisfies` makes TypeScript refuse a code that does not exist.
export const WHO_CANCELLED_CODES = [
  'CANCELLATION_CORRECTED',
  'CANCELLATION_CORRECTED_CHARGE_ADDED',
  'CANCELLATION_CORRECTED_CHARGE_WAIVED',
  'CANCELLATION_CORRECTED_CHARGE_PUT_BACK',
] satisfies EventMessageCode[] as string[]

// The customer's door, twice, on a moved pin (customer-erasing.ts).
function doorErased(messageCode: string, params: EventMessageParams | null): EventMessageParams {
  if (WHO_CANCELLED_CODES.includes(messageCode)) return {}
  return isLeft(params?.from) || isLeft(params?.to) ? { from: '', to: '', pointErased: true } : {}
}

function adminCoded(params: EventMessageParams | null, secret: Buffer): EventMessageParams {
  const admin: unknown = params?.admin
  if (admin === undefined || admin === null) return {}
  const label = typeof admin === 'string' ? admin : JSON.stringify(admin)
  return isAdminCode(label) ? {} : { admin: adminCode(label, secret) }
}

// Anything but nothing: the same question the database is asked (eventTextLeft in cleaned-copy.repository.ts), so an event
// it finds is always one this cleans.
function isLeft(value: unknown): boolean {
  return value !== undefined && value !== null && value !== ''
}
