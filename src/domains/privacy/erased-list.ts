import { EnumErasedRecordType } from '@prisma/types'
import { ErasedRecordKey } from 'src/persistence/repositories/data-request.repository'

// Spec 0078 (AC-28): the list of records erased on request, kept beside the backups. A backup holds what was erased
// after it was made, so a restore brings those people back; the list is how erase again finds them. It holds record
// types and ids only, never a name, a phone or an address, so it can sit beside the backups in plain text.

// Backups are kept about two months (30 days, plus the 35 day lock of spec 0067); 90 days covers the oldest one.
const ERASED_LIST_DAYS = 90

// Names the file's shape. A file with any other value is refused, so a later shape can never be read as this one.
const ERASED_LIST_FORMAT = 'opencourier-erased-list/1'

// Every id in this database is a cuid (letters and digits); this refuses anything that could be something else.
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/

const RECORD_TYPES: readonly string[] = Object.values(EnumErasedRecordType)

export function erasedListSince(now: Date): Date {
  return new Date(now.getTime() - ERASED_LIST_DAYS * 24 * 60 * 60 * 1000)
}

export function erasedListJson(records: ErasedRecordKey[], now: Date): string {
  const file = { format: ERASED_LIST_FORMAT, writtenAt: now.toISOString(), days: ERASED_LIST_DAYS, records }
  return JSON.stringify(file, null, 2) + '\n'
}

// Reads a list file back. Throws on anything unexpected rather than erase from a half read list. The error names the
// position of a bad record, never its content.
export function parseErasedList(text: string): ErasedRecordKey[] {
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
  return file.records.map((record: unknown, index: number) => {
    if (
      !isObject(record) ||
      typeof record.recordType !== 'string' ||
      !RECORD_TYPES.includes(record.recordType) ||
      typeof record.recordId !== 'string' ||
      !RECORD_ID.test(record.recordId)
    ) {
      throw new Error(`Record ${index + 1} of the erased list is not a record type and id`)
    }
    return { recordType: record.recordType as EnumErasedRecordType, recordId: record.recordId }
  })
}

// `value is Record<string, unknown>` tells TypeScript that after a true answer, `value` may be read by key.
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
