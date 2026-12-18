import { EnumErasedRecordType } from '@prisma/types'
import { DataRequestRepository } from 'src/persistence/repositories/data-request.repository'
import { erasedListJson, erasedListSince, parseErasedList } from './erased-list'
import { FakeDatabase } from './privacy-fixtures.spec'

// Spec 0078 (row 46 slice 5), AC-28: the list of records erased on request, kept beside the backups. Written from the
// AC and decision 46.64 to 46.70, not from the code: the list holds the last 90 days, types and ids only, and is read
// back whole or not at all. The repository runs on the fake database of privacy-fixtures.spec.ts.

const NOW = new Date('2026-12-18T10:00:00Z')
const DAY_MS = 24 * 60 * 60 * 1000
const NINETY_DAYS_AGO = new Date(NOW.getTime() - 90 * DAY_MS)

describe('The erased list (spec 0078, AC-28)', () => {
  describe('which records are on it', () => {
    let db: FakeDatabase
    let repository: DataRequestRepository

    beforeEach(() => {
      db = new FakeDatabase()
      repository = new DataRequestRepository(db.prisma)
    })

    // A record as the request page leaves it once erased, with a request id and a time that must NOT reach the list.
    const erasedRecord = (id: string, recordType: string, erasedAt: Date | null) =>
      db.add('erasedRecord', { id: `row-${id}`, requestId: 'request-1', recordType, recordId: id, erasedAt })
    const listed = async () => (await repository.findErasedSince(erasedListSince(NOW))).map((r) => r.recordId)

    test('the last 90 days: the very moment is on the list, one millisecond before it is not', async () => {
      erasedRecord('on-the-edge', 'DELIVERY', NINETY_DAYS_AGO)
      erasedRecord('just-inside', 'DELIVERY', new Date(NINETY_DAYS_AGO.getTime() + 1))
      erasedRecord('just-outside', 'DELIVERY', new Date(NINETY_DAYS_AGO.getTime() - 1))
      erasedRecord('long-ago', 'QUOTE', new Date(NOW.getTime() - 200 * DAY_MS))
      erasedRecord('yesterday', 'COURIER', new Date(NOW.getTime() - DAY_MS))

      expect((await listed()).sort()).toEqual(['just-inside', 'on-the-edge', 'yesterday'])
    })

    test('a record still waiting to be erased (no erased time) is not on it', async () => {
      erasedRecord('waiting', 'DELIVERY', null)
      erasedRecord('done', 'DELIVERY', new Date(NOW.getTime() - DAY_MS))

      expect(await listed()).toEqual(['done'])
    })

    test('every record has a type and an id and no other key, in the list and in the file', async () => {
      erasedRecord('d-1', 'DELIVERY', new Date(NOW.getTime() - DAY_MS))
      erasedRecord('p-1', 'PARTNER', new Date(NOW.getTime() - DAY_MS))
      const records = await repository.findErasedSince(erasedListSince(NOW))

      for (const record of records) expect(Object.keys(record).sort()).toEqual(['recordId', 'recordType'])
      const file = JSON.parse(erasedListJson(records, NOW)) as { records: object[] }
      for (const record of file.records) expect(Object.keys(record).sort()).toEqual(['recordId', 'recordType'])
      expect(JSON.stringify(file)).not.toContain('request-1')
    })

    test('in a fixed order: by type, then by id, whatever order they were erased in', async () => {
      const recent = new Date(NOW.getTime() - DAY_MS)
      erasedRecord('b', 'QUOTE', recent)
      erasedRecord('z', 'DELIVERY', recent)
      erasedRecord('a', 'QUOTE', recent)
      erasedRecord('c', 'DELIVERY', recent)

      expect(await repository.findErasedSince(erasedListSince(NOW))).toEqual([
        { recordType: 'DELIVERY', recordId: 'c' },
        { recordType: 'DELIVERY', recordId: 'z' },
        { recordType: 'QUOTE', recordId: 'a' },
        { recordType: 'QUOTE', recordId: 'b' },
      ])
    })

    test('erasedListSince is exactly 90 days before now', () => {
      expect(erasedListSince(NOW)).toEqual(NINETY_DAYS_AGO)
    })
  })

  describe('reading a list back (parseErasedList)', () => {
    const records = [
      { recordType: EnumErasedRecordType.DELIVERY, recordId: 'cmabc123' },
      { recordType: EnumErasedRecordType.QUOTE, recordId: 'q_1-b' },
      { recordType: EnumErasedRecordType.SAVED_CUSTOMER, recordId: 'sc1' },
      { recordType: EnumErasedRecordType.COURIER, recordId: 'rider-1' },
      { recordType: EnumErasedRecordType.PARTNER, recordId: 'partner-1' },
    ]
    const fileWith = (changes: Record<string, unknown>) =>
      JSON.stringify({
        format: 'opencourier-erased-list/1',
        writtenAt: NOW.toISOString(),
        days: 90,
        records,
        ...changes,
      })

    test('gives back exactly what erasedListJson wrote, all five record types', () => {
      expect(parseErasedList(erasedListJson(records, NOW))).toEqual(records)
    })

    test('an empty list is a valid list', () => {
      expect(parseErasedList(erasedListJson([], NOW))).toEqual([])
    })

    test('the file says what it is: format, when it was written and the 90 days', () => {
      expect(JSON.parse(erasedListJson(records, NOW))).toMatchObject({
        format: 'opencourier-erased-list/1',
        writtenAt: NOW.toISOString(),
        days: 90,
      })
    })

    test('refuses text that is not JSON, without repeating it', () => {
      const text = 'Eleni Papadaki {not json'
      expect(() => parseErasedList(text)).toThrow('not JSON')
      expect(() => parseErasedList(text)).not.toThrow(/Eleni/)
    })

    test.each([
      ['another format name', fileWith({ format: 'opencourier-erased-list/2' })],
      ['no format name', JSON.stringify({ records })],
      ['no records list', fileWith({ records: undefined })],
      ['records that are not a list', fileWith({ records: { recordType: 'DELIVERY', recordId: 'd1' } })],
      ['a bare list instead of a file', JSON.stringify(records)],
      ['null', 'null'],
    ])('refuses %s', (_name, text) => {
      expect(() => parseErasedList(text)).toThrow('format')
    })

    test('refuses an unknown record type, and names its position, never its value', () => {
      const text = fileWith({ records: [records[0], { recordType: 'SECRET-TYPE-Papadaki', recordId: 'd1' }] })
      expect(() => parseErasedList(text)).toThrow('Record 2 ')
      expect(() => parseErasedList(text)).not.toThrow(/Papadaki/)
    })

    test.each([
      ['an id with a space and a name', 'Eleni Papadaki'],
      ['an id with a quote', `d1'; DROP TABLE "Delivery"; --`],
      ['an empty id', ''],
      ['an id of 65 characters', 'a'.repeat(65)],
    ])('refuses %s, without repeating it', (_name, recordId) => {
      const text = fileWith({ records: [{ recordType: 'DELIVERY', recordId }] })
      expect(() => parseErasedList(text)).toThrow('Record 1 ')
      let message = ''
      try {
        parseErasedList(text)
      } catch (error) {
        message = (error as Error).message
      }
      if (recordId !== '') expect(message).not.toContain(recordId)
    })

    test('refuses an id that is not text, a record that is not an object, and a record without a type', () => {
      for (const bad of [{ recordType: 'DELIVERY', recordId: 42 }, 'DELIVERY', null, { recordId: 'd1' }]) {
        expect(() => parseErasedList(fileWith({ records: [bad] }))).toThrow('Record 1 ')
      }
    })

    test('one bad record refuses the whole file: nothing is half read', () => {
      const text = fileWith({ records: [records[0], records[1], { recordType: 'DELIVERY', recordId: 'bad id' }] })
      expect(() => parseErasedList(text)).toThrow()
    })
  })
})
