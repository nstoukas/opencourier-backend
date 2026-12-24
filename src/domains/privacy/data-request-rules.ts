import {
  EnumDataRequestOutcome,
  EnumDataRequestRefusalReason,
  EnumDataRequestStatus,
  EnumDataRequestSubjectKind,
} from '@prisma/types'
import { INSTANCE_TIMEZONE } from 'src/constants'
import { dayjs } from 'src/core/utils/time'

// Spec 0078 (AC-13 to AC-20): the rules of a person's request about their data, with no database, so they can be read
// and tested on their own.

// What an admin reads when a step is refused. Each has its code in src/localization/error-sentences.ts, and its Greek
// in el.ts.
export const DATA_REQUEST_SENTENCES = {
  notFound: 'This request does not exist.',
  phone: 'Write the whole phone number. A number from another country needs its country code.',
  subject: 'Say who the request is about: a phone number for a customer, or the rider, or the restaurant.',
  receivedDay: 'The day the request arrived must be a real day, today or earlier.',
  closed: 'This request is closed.',
  identity: 'First confirm that you checked who is asking.',
  format: 'Choose a PDF or a data file, in Greek or English.',
  confirm: "Confirm that you want to erase. It can't be undone.",
  notErasure: 'This request does not ask to erase anything.',
  riderActive: "This rider is still a member. End the membership first: deactivate the rider's account.",
  restaurantOpen: 'This restaurant is still active. Disable it first.',
  outcome: 'Choose how the request ended, and a reason only when it was refused.',
  identityWasConfirmed: 'Who is asking was already confirmed, so choose another reason.',
  stillWaiting: 'Something still waits to be erased. Close the request as partly done.',
}

const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

// The day a request arrived (YYYY-MM-DD, Athens) as the moment that day began; null when it is no real day or is still
// to come.
export function receivedAtOf(day: string, now: Date): Date | null {
  if (!DAY_PATTERN.test(day) || dayjs.utc(day).format('YYYY-MM-DD') !== day) return null
  if (day > dayjs(now).tz(INSTANCE_TIMEZONE).format('YYYY-MM-DD')) return null
  return dayjs.tz(day, INSTANCE_TIMEZONE).toDate()
}

// AC-13: one calendar month after it arrived, the whole of that day included: a request of 16 December can be answered
// until the end of 16 January. 31 January becomes 28 February (dayjs takes the month's last day).
export function dueAtOf(receivedAt: Date): Date {
  const day = dayjs(receivedAt).tz(INSTANCE_TIMEZONE).format('YYYY-MM-DD')
  const dayAfterDue = dayjs.utc(day).add(1, 'month').add(1, 'day').format('YYYY-MM-DD')
  return new Date(dayjs.tz(dayAfterDue, INSTANCE_TIMEZONE).valueOf() - 1)
}

// AC-13: "due soon" is the next 7 days; past its due day a request is overdue, and counted there instead.
export const DUE_SOON_DAYS = 7

// Who a request is about, as an admin sends it: exactly the one field that fits the kind of person.
export interface DataRequestSubject {
  subjectKind: EnumDataRequestSubjectKind
  phone?: string | null
  courierId?: string | null
  partnerId?: string | null
}

export function namesOnePerson(subject: DataRequestSubject): boolean {
  const given = {
    [EnumDataRequestSubjectKind.CUSTOMER]: subject.phone,
    [EnumDataRequestSubjectKind.RIDER]: subject.courierId,
    [EnumDataRequestSubjectKind.RESTAURANT]: subject.partnerId,
  }
  // `Object.entries` lists each key with its value.
  return Object.entries(given).every(([kind, value]) => (kind === subject.subjectKind ? !!value : !value))
}

// A refused request says why; any other outcome carries no reason.
export function outcomeFits(
  outcome: EnumDataRequestOutcome,
  refusalReason: EnumDataRequestRefusalReason | null
): boolean {
  return (outcome === EnumDataRequestOutcome.REFUSED) === (refusalReason !== null)
}

// Row 400: once an admin confirmed who is asking, the request can't be refused because that could not be confirmed.
export function reasonIsRuledOut(
  refusalReason: EnumDataRequestRefusalReason | null,
  request: { identityConfirmedAt: Date | null }
): boolean {
  return refusalReason === EnumDataRequestRefusalReason.IDENTITY_NOT_CONFIRMED && request.identityConfirmedAt !== null
}

export function isOpen(request: { status: EnumDataRequestStatus }): boolean {
  return request.status === EnumDataRequestStatus.OPEN
}
