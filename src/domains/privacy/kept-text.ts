import { Prisma } from '@prisma/types'
import { foldSearchText } from 'src/rest-api/common/search-fold'
import { secretCode } from './secret-code'

// Spec 0078 (AC-27; operator, 18 Dec, decisions 46.72 and 46.75): the cleaned copy keeps some text a person types, such
// as a restaurant's order reference. Someone may have typed a customer's name or phone there ("Μαρία 6912345678"), and
// no rule can see that. So while the database still knows its customers, this text is searched for them, and a text that
// names one is replaced in the copy by a code. Pure functions, no database.
// Spec 0113 adds what an admin types: the note of a shift's date and the labels of the removal reasons, with their copies
// in the histories. The policies' names and the chat replies, deeper in the settings, are in kept-settings.ts (spec 0114).

// One kept text to search. `param` reads one value of a Json column instead of the whole column.
export interface KeptText {
  table: Prisma.ModelName
  column: string
  param?: string
  // A reference on the delivery itself: one word of that delivery's customer's name is enough ("Μαρία #12").
  onItsDelivery?: true
  // A restaurant's name is expected here: a text that is exactly one stays, also when a customer has the same name (a
  // restaurant that orders for itself).
  restaurantNamesStay?: true
}

// Every column the copy keeps that a person or another system (a restaurant, an admin, a payment provider) fills with
// free text. Codes, ids, areas, and the names of restaurants and riders are not here. An item's name is searched for full
// names only: "Πίτσα Μαργαρίτα" is not about a customer called Μαργαρίτα.
export const KEPT_TYPED_TEXT: readonly KeptText[] = [
  { table: 'Delivery', column: 'orderReference', onItsDelivery: true },
  { table: 'Delivery', column: 'externalId', onItsDelivery: true },
  { table: 'Delivery', column: 'externalStoreId', onItsDelivery: true },
  { table: 'Delivery', column: 'idempotencyKey', onItsDelivery: true },
  // Typed on every order in the portal's form.
  { table: 'Delivery', column: 'pickupBusinessName', restaurantNamesStay: true },
  { table: 'ProductReport', column: 'itemName' },
  { table: 'DeliveryEvent', column: 'messageParams', param: 'itemName' },
  { table: 'PartnerBill', column: 'reference' },
  { table: 'Payout', column: 'description' },
  { table: 'Payout', column: 'statementDescriptor' },
  { table: 'Refund', column: 'description' },
  // Spec 0113: a shift date's note, on the date itself, in the shift's history and in the settings history. The two
  // histories are searched whatever the row's action or key, so a later setting with a `note` or a `label` is too.
  { table: 'ShiftDateChange', column: 'note' },
  { table: 'ShiftSlotChange', column: 'before', param: 'note' },
  { table: 'ShiftSlotChange', column: 'after', param: 'note' },
  { table: 'SettingChange', column: 'oldValue', param: 'note' },
  { table: 'SettingChange', column: 'newValue', param: 'note' },
  // Spec 0113: a removal reason's label in English and Greek, each judged alone, and its copies on the riders' requests,
  // in the orders' events and in the settings history.
  { table: 'RemovalReason', column: 'label' },
  { table: 'RemovalReason', column: 'labelEl' },
  { table: 'DeliveryRemovalRequest', column: 'label' },
  { table: 'DeliveryRemovalRequest', column: 'labelEl' },
  { table: 'DeliveryEvent', column: 'messageParams', param: 'label' },
  { table: 'DeliveryEvent', column: 'messageParams', param: 'labelEl' },
  { table: 'SettingChange', column: 'oldValue', param: 'label' },
  { table: 'SettingChange', column: 'oldValue', param: 'labelEl' },
  { table: 'SettingChange', column: 'newValue', param: 'label' },
  { table: 'SettingChange', column: 'newValue', param: 'labelEl' },
]

// Where the database still holds a customer's name and phone.
export const CUSTOMER_SOURCES: readonly { table: Prisma.ModelName; name?: string; phone: string }[] = [
  { table: 'Delivery', name: 'dropoffName', phone: 'dropoffPhoneNumber' },
  { table: 'DeliveryQuote', name: 'dropoffName', phone: 'dropoffPhoneNumber' },
  { table: 'SavedCustomer', name: 'name', phone: 'phone' },
  { table: 'DataRequest', phone: 'phone' },
]

export interface CustomerRow {
  name: string | null
  phone: string | null
}

// `Set`: a list without repeats that answers "is this in it?" at once, however long it is.
export interface KnownCustomers {
  fullNames: Set<string>
  // How many words the longest of them has, so no longer run of words is looked up.
  longestName: number
  phones: Set<string>
}

// A shorter number is too easily an order number.
const SHORTEST_PHONE = 10
// With a country code: 0030 and ten digits.
const LONGEST_PHONE = 14
const SHORTEST_NAME_WORD = 3

// Short words a name can share with any text ("Άννα του Νίκου").
const JOINING_WORDS = new Set(['του', 'τησ', 'των', 'τον', 'την', 'και', 'the', 'and', 'von', 'van', 'der'])

// Spec 0115: the ways people write a Greek mobile. The pattern is built from the small pieces below and kept as text, because
// the database is asked the very same one (cleaned-copy.repository.ts). So it may use only what both JavaScript and Postgres
// understand: [0-9] and not \d, no \s, no \p{L}, no flags.
//
// The signs between the digits. Text pasted from a phone or a web page often holds other characters that only look like a
// space (\u00a0, \u2009, \u202f) or a dash (\u2010 to \u2013). The plain dash stands last, where it means itself.
const SPACE = '[ \t\u00a0\u2009\u202f]'
const SPACE_OR_DASH = '[ \t\u00a0\u2009\u202f\u2010\u2011\u2012\u2013-]'
const SEPARATOR = '[ \t\u00a0\u2009\u202f.\u2010\u2011\u2012\u2013-]'

// Six digits that can be a date: 18-12-26, or 26-12-18 with the year first.
const DAY = '(?:0[1-9]|[12][0-9]|3[01])'
const MONTH = '(?:0[1-9]|1[0-2])'
const DATE = `(?:${DAY}[^0-9]${MONTH}[^0-9][0-9]{2}|[0-9]{2}[^0-9]${MONTH}[^0-9]${DAY})`

// The digits after 69, cut by one kind of sign: cut(SEPARATOR, 3, 4) is a sign, 3 digits, a sign, 4 digits.
// `...sizes` takes any number of sizes as one list.
const cut = (sign: string, ...sizes: number[]) => sizes.map((size) => `${sign}[0-9]{${size}}`).join('')

// What may follow the first three digits and a bracket or a slash.
const LAST_SEVEN_CUTS = [
  '[0-9]{7}',
  `[0-9]{3}${cut(SEPARATOR, 4)}`,
  `[0-9]{3}${cut(SEPARATOR, 2, 2)}`,
  `[0-9]{2}${cut(SEPARATOR, 2, 3)}`,
].join('|')
const LAST_SEVEN = `${SEPARATOR}?(?:${LAST_SEVEN_CUTS})`

// Every way that counts, one a line. With spaces only, any split does, so no way is forgotten; the price is that an order
// number and a date typed with spaces only ("6912 18 12 26") count too, which costs one text in the copy. Dates and machine
// references use dashes and dots, so with those only the usual ways count. `(?!...)` means "not right before" and `(?<!...)`
// "not right after".
const WAYS = [
  `69(?:${SPACE}{0,2}[0-9]){8}`,
  // One gap: never a dot, since 69.12345678 is a decimal number.
  `69[0-9]${cut(SPACE_OR_DASH, 7)}`,
  `69[0-9]{2}${cut(SPACE_OR_DASH, 6)}`,
  `69[0-9]{3}${cut(SPACE_OR_DASH, 5)}`,
  `69${cut(SPACE_OR_DASH, 8)}`,
  // Two gaps or more.
  `69[0-9]${cut(SEPARATOR, 3, 4)}`,
  `69[0-9]${cut(SEPARATOR, 4, 3)}`,
  `69[0-9]{2}${cut(SEPARATOR, 3, 3)}`,
  `69[0-9]${cut(SEPARATOR, 3, 2, 2)}`,
  `69[0-9]${cut(SEPARATOR, 2, 2, 3)}`,
  `69[0-9]${cut(SEPARATOR, 2, 3, 2)}`,
  // 6941-23-45-67, but not where the last six can be a date: "6912 18-12-26" is an order number beside one.
  `69[0-9]{2}(?!${SEPARATOR}${DATE})${cut(SEPARATOR, 2, 2, 2)}`,
  `69${cut(SEPARATOR, 2, 2, 2, 2)}`,
  // (694) 123 4567 and 694/1234567. A slash only when no other touches the number or the country code in front of it, or it
  // is a part of a web address (x.gr/img/30694/1234567.jpg).
  `69[0-9][)](?:${SPACE}{0,2}[0-9]){7}`,
  `69[0-9][)]${LAST_SEVEN}`,
  `(?<!/)(?<!/(?:[+]|00)?30${SEPARATOR}?)69[0-9]/${LAST_SEVEN}(?!/)`,
].join('|')

// A mobile in any of these ways, with or without its country code, anyone's: found even when the customer was erased long
// ago. Not inside a longer number, and not beside a Latin letter, because ids made by machines hold such digits by chance.
// A Greek letter may touch it ("Νίκος6941234567"): no machine writes one, so a person typed it.
export const GREEK_MOBILE_PATTERN = `(?<![0-9][.])(?<![0-9A-Za-z])(?:(?:[+]|00)?30${SEPARATOR}?)?(?:${WAYS})(?![0-9A-Za-z])`

// An address of a person, written the usual ways. Asked of the database too. It starts only where a run of such characters
// starts: tried again from each character of a long run, the time grew with the square of the text.
export const EMAIL_PATTERN = '(?<![a-z0-9._%+-])[a-z0-9._%+-]+@[a-z0-9.-]+[.][a-z]{2,}'

const GREEK_MOBILE = new RegExp(GREEK_MOBILE_PATTERN)
const EMAIL = new RegExp(EMAIL_PATTERN, 'i')

// What a text that names a customer becomes: with one run's secret the same text always gets the same code, so the legs of
// one order still share one reference and two bills can still be told apart. The next copy has another secret, so there
// the code is another one (spec 0116).
export function textCode(text: string, secret: Buffer): string {
  return `Ref ${secretCode('Ref', text, secret)}`
}

// Already a code: never taken for a customer's text, also when the customer is called "Ref".
const TEXT_CODE = /^Ref [0-9a-f]{8}$/

export function knownCustomers(rows: readonly CustomerRow[]): KnownCustomers {
  const known: KnownCustomers = { fullNames: new Set(), longestName: 0, phones: new Set() }
  for (const { name, phone } of rows) {
    const nameWords = words(name)
    // One word alone ("Μαρία") would be found everywhere; it counts only beside its own delivery (ownName below).
    if (nameWords.length > 1) {
      known.fullNames.add(nameWords.join(' '))
      known.longestName = Math.max(known.longestName, nameWords.length)
    }
    const digits = (phone ?? '').replace(/\D/g, '')
    if (digits.length >= SHORTEST_PHONE) known.phones.add(phoneKey(digits))
  }
  return known
}

// Does this text name a customer, or hold a phone or an email address? `ownCustomer` is the name on the text's own
// delivery, when it has one.
export function namesACustomer(text: string, ownCustomer: string | null, known: KnownCustomers): boolean {
  if (TEXT_CODE.test(text)) return false
  const textWords = words(text)
  return (
    GREEK_MOBILE.test(text) ||
    EMAIL.test(text) ||
    numbersIn(text).some((digits) => known.phones.has(phoneKey(digits))) ||
    ownName(textWords, ownCustomer) ||
    holdsFullName(textWords, known)
  )
}

// Any one word of the customer's name: "Μαρία #12" on Μαρία Παπαδοπούλου's own order.
function ownName(textWords: string[], ownCustomer: string | null): boolean {
  const nameWords = words(ownCustomer).filter(
    (word) => word.length >= SHORTEST_NAME_WORD && !/\d/.test(word) && !JOINING_WORDS.has(word)
  )
  return nameWords.some((word) => textWords.includes(word))
}

// Every run of two or more words in a row is looked up, so the time does not grow with the number of customers.
function holdsFullName(textWords: string[], { fullNames, longestName }: KnownCustomers): boolean {
  for (let start = 0; start < textWords.length; start++) {
    const last = Math.min(start + longestName, textWords.length)
    for (let end = start + 2; end <= last; end++) {
      if (fullNames.has(textWords.slice(start, end).join(' '))) return true
    }
  }
  return false
}

// The numbers a person could mean, looked up among the phones of known customers: "691 234 5678" is one number, and "1042 6912345678" is an order number beside a
// phone. So neighbouring groups of digits are read alone and joined.
function numbersIn(text: string): string[] {
  const runs = text.match(/\d[\d\s.\-/()+]*/g) ?? []
  return runs.flatMap((run) => {
    const groups = run.match(/\d+/g) ?? []
    // A phone has at most LONGEST_PHONE digits, so at most that many groups.
    return groups.flatMap((_, start) => joinedFrom(groups.slice(start, start + LONGEST_PHONE)))
  })
}

// The first group, the first two joined, the first three...: those as long as a phone. ['691', '234', '5678'] answers
// ['6912345678'].
function joinedFrom(groups: string[]): string[] {
  return groups
    .map((_, index) => groups.slice(0, index + 1).join(''))
    .filter((digits) => digits.length >= SHORTEST_PHONE && digits.length <= LONGEST_PHONE)
}

// The last ten digits: the same phone with and without its country code.
function phoneKey(digits: string): string {
  return digits.slice(-10)
}

// Lower case, no accents, cut at anything that is not a letter or a digit. `\p{L}` is any letter, Greek ones too.
function words(text: string | null): string[] {
  return foldSearchText(text ?? '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
}
