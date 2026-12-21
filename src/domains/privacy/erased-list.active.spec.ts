import { EnumErasedRecordType } from '@prisma/types'
import { DataRequestRepository } from 'src/persistence/repositories/data-request.repository'
import { ErasedRecordEntry } from 'src/persistence/repositories/data-request.repository'
import { erasedListJson, erasedListSince, mergedErasedList, parseErasedList } from './erased-list'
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
      // In the real schema every ErasedRecord belongs to a DataRequest row.
      db.add('dataRequest', { id: 'request-1' })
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

    test('every record has a type, an id and the moment of its erase and no other key, in the list and in the file', async () => {
      erasedRecord('d-1', 'DELIVERY', new Date(NOW.getTime() - DAY_MS))
      erasedRecord('p-1', 'PARTNER', new Date(NOW.getTime() - DAY_MS))
      const records = await repository.findErasedSince(erasedListSince(NOW))

      for (const record of records) expect(Object.keys(record).sort()).toEqual(['erasedAt', 'recordId', 'recordType'])
      const file = JSON.parse(erasedListJson(records, NOW)) as { records: object[] }
      for (const record of file.records)
        expect(Object.keys(record).sort()).toEqual(['erasedAt', 'recordId', 'recordType'])
      expect(JSON.stringify(file)).not.toContain('request-1')
    })

    test('in a fixed order: by type, then by id, whatever order they were erased in', async () => {
      const recent = new Date(NOW.getTime() - DAY_MS)
      erasedRecord('b', 'QUOTE', recent)
      erasedRecord('z', 'DELIVERY', recent)
      erasedRecord('a', 'QUOTE', recent)
      erasedRecord('c', 'DELIVERY', recent)

      expect(await repository.findErasedSince(erasedListSince(NOW))).toEqual([
        { recordType: 'DELIVERY', recordId: 'c', erasedAt: recent },
        { recordType: 'DELIVERY', recordId: 'z', erasedAt: recent },
        { recordType: 'QUOTE', recordId: 'a', erasedAt: recent },
        { recordType: 'QUOTE', recordId: 'b', erasedAt: recent },
      ])
    })

    test('erasedListSince is exactly 90 days before now', () => {
      expect(erasedListSince(NOW)).toEqual(NINETY_DAYS_AGO)
    })
  })

  describe('reading a list back (parseErasedList)', () => {
    const ERASED = new Date(NOW.getTime() - 3 * DAY_MS)
    const records: ErasedRecordEntry[] = [
      { recordType: EnumErasedRecordType.DELIVERY, recordId: 'cmabc123', erasedAt: ERASED },
      { recordType: EnumErasedRecordType.QUOTE, recordId: 'q_1-b', erasedAt: ERASED },
      { recordType: EnumErasedRecordType.SAVED_CUSTOMER, recordId: 'sc1', erasedAt: ERASED },
      { recordType: EnumErasedRecordType.COURIER, recordId: 'rider-1', erasedAt: ERASED },
      { recordType: EnumErasedRecordType.PARTNER, recordId: 'partner-1', erasedAt: ERASED },
    ]
    const fileWith = (changes: Record<string, unknown>) =>
      JSON.stringify({
        format: 'opencourier-erased-list/2',
        writtenAt: NOW.toISOString(),
        days: 90,
        records,
        ...changes,
      })

    test('gives back exactly what erasedListJson wrote, all five record types', () => {
      expect(parseErasedList(erasedListJson(records, NOW))).toEqual({ writtenAt: NOW, records })
    })

    test('an empty list is a valid list', () => {
      expect(parseErasedList(erasedListJson([], NOW))).toEqual({ writtenAt: NOW, records: [] })
    })

    test('the file says what it is: format, when it was written and the 90 days', () => {
      expect(JSON.parse(erasedListJson(records, NOW))).toMatchObject({
        format: 'opencourier-erased-list/2',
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
      ['another format name', fileWith({ format: 'opencourier-erased-list/1' })],
      ['no format name', JSON.stringify({ records })],
      ['no records list', fileWith({ records: undefined })],
      ['records that are not a list', fileWith({ records: { recordType: 'DELIVERY', recordId: 'd1' } })],
      ['a bare list instead of a file', JSON.stringify(records)],
      ['null', 'null'],
    ])('refuses %s', (_name, text) => {
      expect(() => parseErasedList(text)).toThrow('format')
    })

    test('refuses an unknown record type, and names its position, never its value', () => {
      const text = fileWith({
        records: [records[0], { recordType: 'SECRET-TYPE-Papadaki', recordId: 'd1', erasedAt: ERASED.toISOString() }],
      })
      expect(() => parseErasedList(text)).toThrow('Record 2 ')
      expect(() => parseErasedList(text)).not.toThrow(/Papadaki/)
    })

    test.each([
      ['an id with a space and a name', 'Eleni Papadaki'],
      ['an id with a quote', `d1'; DROP TABLE "Delivery"; --`],
      ['an empty id', ''],
      ['an id of 65 characters', 'a'.repeat(65)],
    ])('refuses %s, without repeating it', (_name, recordId) => {
      const text = fileWith({ records: [{ recordType: 'DELIVERY', recordId, erasedAt: ERASED.toISOString() }] })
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
      const erasedAt = ERASED.toISOString()
      for (const bad of [
        { recordType: 'DELIVERY', recordId: 42, erasedAt },
        'DELIVERY',
        null,
        { recordId: 'd1', erasedAt },
      ]) {
        expect(() => parseErasedList(fileWith({ records: [bad] }))).toThrow('Record 1 ')
      }
    })

    test.each([
      ['no erase moment', undefined],
      ['an erase moment that is not a date', 'yesterday'],
      ['an erase moment that is not in the ISO form', '2026-12-01'],
      ['an erase moment that is not text', 1796000000000],
    ])('refuses a record with %s, and names its position, never its value', (_name, erasedAt) => {
      const text = fileWith({ records: [{ recordType: 'DELIVERY', recordId: 'd1', erasedAt }] })
      expect(() => parseErasedList(text)).toThrow('Record 1 ')
      expect(() => parseErasedList(text)).not.toThrow(/yesterday/)
    })

    test('refuses a file that does not say when it was written', () => {
      expect(() => parseErasedList(fileWith({ writtenAt: undefined }))).toThrow('when it was written')
      expect(() => parseErasedList(fileWith({ writtenAt: 'last week' }))).toThrow('when it was written')
    })

    test('reads the moment of each erase back as the same instant', () => {
      const [first] = parseErasedList(erasedListJson(records, NOW)).records
      expect(first?.erasedAt.getTime()).toBe(ERASED.getTime())
    })

    test('one bad record refuses the whole file: nothing is half read', () => {
      const text = fileWith({
        records: [
          records[0],
          records[1],
          { recordType: 'DELIVERY', recordId: 'bad id', erasedAt: ERASED.toISOString() },
        ],
      })
      expect(() => parseErasedList(text)).toThrow()
    })
  })
  describe('the next list: what the database knows and what the last list knew (A)', () => {
    const entry = (
      recordId: string,
      daysBefore: number,
      recordType: EnumErasedRecordType = EnumErasedRecordType.DELIVERY
    ): ErasedRecordEntry => ({
      recordType,
      recordId,
      erasedAt: new Date(NOW.getTime() - daysBefore * DAY_MS),
    })

    test('a person the restored database forgot stays on the list: the last list still has them', () => {
      const fromRestoredDatabase = [entry('old-one', 40)]
      const fromLastList = [entry('old-one', 40), entry('erased-after-backup', 3)]

      const next = mergedErasedList(fromRestoredDatabase, fromLastList, NOW)

      expect(next.map((r) => r.recordId)).toEqual(['erased-after-backup', 'old-one'])
    })

    test('a person the last list does not have is added from the database', () => {
      const next = mergedErasedList([entry('new-one', 1)], [entry('old-one', 40)], NOW)
      expect(next.map((r) => r.recordId).sort()).toEqual(['new-one', 'old-one'])
    })

    test('a record in both keeps the LATER erase, whichever side holds it', () => {
      const later = entry('same', 2)
      const earlier = entry('same', 30)

      expect(mergedErasedList([later], [earlier], NOW)).toEqual([later])
      expect(mergedErasedList([earlier], [later], NOW)).toEqual([later])
    })

    test('the same id with another type is another record', () => {
      const next = mergedErasedList([entry('x', 1, EnumErasedRecordType.QUOTE)], [entry('x', 1)], NOW)
      expect(next).toHaveLength(2)
    })

    test('a record leaves the list only when it is 90 days old: the day itself stays, a millisecond older goes', () => {
      const onTheEdge: ErasedRecordEntry = { ...entry('edge', 0), erasedAt: NINETY_DAYS_AGO }
      const justOlder: ErasedRecordEntry = { ...entry('older', 0), erasedAt: new Date(NINETY_DAYS_AGO.getTime() - 1) }

      const next = mergedErasedList([], [onTheEdge, justOlder, entry('fresh', 89)], NOW)

      expect(next.map((r) => r.recordId).sort()).toEqual(['edge', 'fresh'])
    })

    test('two lists with the same records come out in the same fixed order', () => {
      const records = [entry('b', 1), entry('a', 1, EnumErasedRecordType.QUOTE), entry('a', 2)]
      expect(mergedErasedList(records, [], NOW)).toEqual(mergedErasedList([...records].reverse(), [], NOW))
    })
  })
})
