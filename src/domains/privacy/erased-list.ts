import { EnumErasedRecordType } from '@prisma/types'
import { ErasedRecordEntry } from 'src/persistence/repositories/data-request.repository'

// Spec 0078 (AC-28): the list of records erased on request, kept beside the backups. A backup holds what was erased
// after it was made, so a restore brings those people back; the list is how erase again finds them. It holds record
// types, ids and the moment of each erase only, never a name, a phone or an address, so it can sit beside the backups in
// plain text.

// Backups are kept about two months (30 days, plus the 35 day lock of spec 0067); 90 days covers the oldest one.
const ERASED_LIST_DAYS = 90

// Names the file's shape. A file with any other value is refused, so a later shape can never be read as this one.
const ERASED_LIST_FORMAT = 'opencourier-erased-list/2'

// Every id in this database is a cuid (letters and digits); this refuses anything that could be something else.
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/

const RECORD_TYPES: readonly string[] = Object.values(EnumErasedRecordType)

export interface ErasedList {
  writtenAt: Date
  records: ErasedRecordEntry[]
}

export function erasedListSince(now: Date): Date {
  return new Date(now.getTime() - ERASED_LIST_DAYS * 24 * 60 * 60 * 1000)
}

// The next list: what this database knows, and what the last list knew. A restored database has forgotten every erase
// made after its backup, so its own records alone would drop those people from the list, and the next restore would
// bring them back for good (operator, 18 Dec, decision 46.71). A record leaves the list only by age.
export function mergedErasedList(
  fromDatabase: ErasedRecordEntry[],
  fromLastList: ErasedRecordEntry[],
  now: Date
): ErasedRecordEntry[] {
  // `Map`: one entry per key. A record in both keeps its later erase.
  const byKey = new Map<string, ErasedRecordEntry>()
  for (const record of [...fromLastList, ...fromDatabase]) {
    const known = byKey.get(keyOf(record))
    if (!known || known.erasedAt < record.erasedAt) byKey.set(keyOf(record), record)
  }
  const since = erasedListSince(now)
  // Always in the same order, so two lists can be compared.
  return [...byKey.values()].filter((record) => record.erasedAt >= since).sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1))
}

function keyOf({ recordType, recordId }: ErasedRecordEntry): string {
  return `${recordType} ${recordId}`
}

export function erasedListJson(records: ErasedRecordEntry[], now: Date): string {
  const file = { format: ERASED_LIST_FORMAT, writtenAt: now.toISOString(), days: ERASED_LIST_DAYS, records }
  // JSON.stringify writes each date the way toISOString does.
  return JSON.stringify(file, null, 2) + '\n'
}

// Reads a list file back. Throws on anything unexpected rather than erase from a half read list. The error names the
// position of a bad record, never its content.
export function parseErasedList(text: string): ErasedList {
  // `unknown`: what JSON.parse returns is checked piece by piece before it is used.
  let file: unknown
  try {
    file = JSON.parse(text)
  } catch {
    throw new Error('The erased list is not JSON')
  }
  if (!isObject(file) || file.format !== ERASED_LIST_FORMAT || !Array.isArray(file.records)) {
    throw new Error(`The erased list is not in the ${ERASED_LIST_FORMAT} format`)
  }
  const writtenAt = dateOf(file.writtenAt)
  if (!writtenAt) throw new Error('The erased list does not say when it was written')
  return { writtenAt, records: file.records.map(recordOf) }
}

function recordOf(record: unknown, index: number): ErasedRecordEntry {
  const erasedAt = isObject(record) ? dateOf(record.erasedAt) : null
  if (
    !isObject(record) ||
    typeof record.recordType !== 'string' ||
    !RECORD_TYPES.includes(record.recordType) ||
    typeof record.recordId !== 'string' ||
    !RECORD_ID.test(record.recordId) ||
    !erasedAt
  ) {
    throw new Error(`Record ${index + 1} of the erased list is not a record type, an id and a date`)
  }
  return { recordType: record.recordType as EnumErasedRecordType, recordId: record.recordId, erasedAt }
}

// Only the exact form toISOString writes; null for anything else.
function dateOf(value: unknown): Date | null {
  if (typeof value !== 'string') return null
  const date = new Date(value)
  return !Number.isNaN(date.getTime()) && date.toISOString() === value ? date : null
}

// `value is Record<string, unknown>` tells TypeScript that after a true answer, `value` may be read by key.
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
