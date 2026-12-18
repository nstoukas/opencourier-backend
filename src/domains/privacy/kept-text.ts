import { Prisma } from '@prisma/types'
import { foldSearchText } from 'src/rest-api/common/search-fold'

// Spec 0078 (AC-27; operator, 18 Dec, decision 46.72): the cleaned copy keeps some text a person types, such as a
// restaurant's order reference. Someone may have typed a customer's name or phone there ("Μαρία 6912345678"), and no
// rule can see that. So before the copy is changed, this text is searched for the customers the database still knows.
// Pure functions: what is found is answered as yes or no, never as a value.

// One kept text to search. `param` reads one value of a Json column instead of the whole column.
export interface KeptText {
  table: Prisma.ModelName
  column: string
  param?: string
  // The column holding the id of the delivery the text is about: its own customer's first name alone counts as a name.
  deliveryIdColumn?: string
}

// Every column the copy keeps that a person (a restaurant, an admin, a payment provider) fills with free text. Codes,
// ids, areas, and the names of restaurants and riders are not here.
export const KEPT_TYPED_TEXT: readonly KeptText[] = [
  { table: 'Delivery', column: 'orderReference', deliveryIdColumn: 'id' },
  { table: 'Delivery', column: 'externalId', deliveryIdColumn: 'id' },
  { table: 'ProductReport', column: 'itemName', deliveryIdColumn: 'deliveryId' },
  { table: 'DeliveryEvent', column: 'messageParams', param: 'itemName', deliveryIdColumn: 'deliveryId' },
  { table: 'PartnerBill', column: 'reference' },
  { table: 'Payout', column: 'description' },
  { table: 'Payout', column: 'statementDescriptor' },
  { table: 'Refund', column: 'description' },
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
const SHORTEST_PHONE = 8
// With a country code: 0030 and ten digits.
const LONGEST_PHONE = 14
const SHORTEST_NAME_WORD = 3

// A Greek mobile, with or without its country code. Found even when the customer was erased long ago.
const GREEK_MOBILE = /^(?:0030|30)?69\d{8}$/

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

// Does this text name a customer? `ownCustomer` is the name on the delivery the text is about, when there is one.
export function namesACustomer(text: string, ownCustomer: string | null, known: KnownCustomers): boolean {
  const textWords = words(text)
  return (
    possiblePhones(text).some((digits) => GREEK_MOBILE.test(digits) || known.phones.has(phoneKey(digits))) ||
    ownName(textWords, ownCustomer) ||
    holdsFullName(textWords, known)
  )
}

// Any one word of the customer's name: "Μαρία #12" on Μαρία Παπαδοπούλου's own order.
function ownName(textWords: string[], ownCustomer: string | null): boolean {
  const nameWords = words(ownCustomer).filter((word) => word.length >= SHORTEST_NAME_WORD && !/\d/.test(word))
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

// The numbers a person could mean: "691 234 5678" is one number, and "1042 6912345678" is an order number beside a
// phone. So neighbouring groups of digits are read alone and joined.
function possiblePhones(text: string): string[] {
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
