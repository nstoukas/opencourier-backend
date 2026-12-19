import { EnumDataRequestActionKind, EnumErasedRecordType } from '@prisma/types'
import { FakeDatabase } from 'src/domains/privacy/privacy-fixtures.spec'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { DataRequestRepository } from './data-request.repository'

// Spec 0078 slice 3, review rulings of 17 December (minor 4): the listing transaction gets a longer time limit, and
// writes its records in one fixed order, so two erases of the same phone wait for each other and never deadlock.
describe('DataRequestRepository (spec 0078, AC-17)', () => {
  test('inTransaction passes the time limit it is given, and none when it is not', async () => {
    const $transaction = jest.fn().mockImplementation(async (work: (tx: unknown) => unknown) => work({}))
    const repository = new DataRequestRepository({ $transaction } as unknown as PrismaService)
    const work = async () => 'done'

    await expect(repository.inTransaction(work, 60_000)).resolves.toBe('done')
    expect($transaction).toHaveBeenLastCalledWith(work, { timeout: 60_000 })

    await repository.inTransaction(work)
    expect($transaction).toHaveBeenLastCalledWith(work, undefined)
  })

  test('addRecords writes by type, then by id, whatever order it is given', async () => {
    const upsert = jest.fn().mockResolvedValue(undefined)
    const tx = { erasedRecord: { upsert } }
    const repository = new DataRequestRepository({} as PrismaService)
    const { DELIVERY, QUOTE, SAVED_CUSTOMER } = EnumErasedRecordType

    await repository.addRecords(
      'req-1',
      [
        { recordType: SAVED_CUSTOMER, recordId: 'sc-1' },
        { recordType: QUOTE, recordId: 'q-b' },
        { recordType: DELIVERY, recordId: 'd-z' },
        { recordType: QUOTE, recordId: 'q-a' },
        { recordType: DELIVERY, recordId: 'd-a' },
      ],
      tx as never
    )

    expect(upsert.mock.calls.map(([args]) => `${args.create.recordType} ${args.create.recordId}`)).toEqual([
      'DELIVERY d-a',
      'DELIVERY d-z',
      'QUOTE q-a',
      'QUOTE q-b',
      'SAVED_CUSTOMER sc-1',
    ])
  })

  test('a record an earlier request named moves to this one and waits again', async () => {
    const upsert = jest.fn().mockResolvedValue(undefined)
    const repository = new DataRequestRepository({} as PrismaService)
    await repository.addRecords('req-2', [{ recordType: EnumErasedRecordType.DELIVERY, recordId: 'd-1' }], {
      erasedRecord: { upsert },
    } as never)
    expect(upsert).toHaveBeenCalledWith({
      where: { recordType_recordId: { recordType: 'DELIVERY', recordId: 'd-1' } },
      create: { requestId: 'req-2', recordType: 'DELIVERY', recordId: 'd-1' },
      update: { requestId: 'req-2', erasedAt: null },
    })
  })
})

// Spec 0078 (AC-28, decision 46.78): a rider or a restaurant is dated by the later of the record's own erasedAt and
// the newest ERASED act on its request; deliveries, quotes and saved customers still waiting stay off the list even
// when their request has an ERASED act.
describe('DataRequestRepository erase date rules (spec 0078, AC-28)', () => {
  const NOW = new Date('2026-12-19T10:00:00.000Z')
  const DAY_MS = 24 * 60 * 60 * 1000
  const SINCE = new Date(NOW.getTime() - 90 * DAY_MS)
  const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS)

  let db: FakeDatabase
  let repository: DataRequestRepository
  let actionSeq: number

  beforeEach(() => {
    db = new FakeDatabase()
    repository = new DataRequestRepository(db.prisma)
    actionSeq = 0
  })

  const addRequestWithRecord = (
    requestId: string,
    recordType: EnumErasedRecordType,
    recordId: string,
    erasedAt: Date | null,
    actions: { action: EnumDataRequestActionKind; createdAt: Date }[] = []
  ) => {
    if (!db.has('dataRequest', requestId)) db.add('dataRequest', { id: requestId })
    db.add('erasedRecord', { id: `er-${recordType}-${recordId}`, requestId, recordType, recordId, erasedAt })
    for (const act of actions) {
      db.add('dataRequestAction', {
        id: `act-${++actionSeq}`,
        requestId,
        action: act.action,
        createdAt: act.createdAt,
      })
    }
  }

  describe.each([EnumErasedRecordType.COURIER, EnumErasedRecordType.PARTNER])(
    '%s uses the later of erasedAt and the newest ERASED action',
    (recordType) => {
      test('erasedAt null with an ERASED action is listed and dated by that action', async () => {
        const ranAt = daysAgo(5)
        addRequestWithRecord('req-1', recordType, 'p-1', null, [
          { action: EnumDataRequestActionKind.ERASED, createdAt: ranAt },
        ])

        expect(await repository.findErasedSince(SINCE)).toEqual([{ recordType, recordId: 'p-1', erasedAt: ranAt }])
        expect(await repository.findErasedAt({ recordType, recordId: 'p-1' })).toEqual(ranAt)
      })

      test('erasedAt set with no ERASED action uses erasedAt', async () => {
        const ownDate = daysAgo(10)
        addRequestWithRecord('req-1', recordType, 'p-1', ownDate, [])

        expect(await repository.findErasedSince(SINCE)).toEqual([{ recordType, recordId: 'p-1', erasedAt: ownDate }])
        expect(await repository.findErasedAt({ recordType, recordId: 'p-1' })).toEqual(ownDate)
      })

      test('when erasedAt is later than the ERASED action, uses erasedAt (even if the action is over 90 days old)', async () => {
        const earlierRun = daysAgo(120)
        const laterOwn = daysAgo(2)
        addRequestWithRecord('req-1', recordType, 'p-1', laterOwn, [
          { action: EnumDataRequestActionKind.ERASED, createdAt: earlierRun },
        ])

        expect(await repository.findErasedSince(SINCE)).toEqual([{ recordType, recordId: 'p-1', erasedAt: laterOwn }])
        expect(await repository.findErasedAt({ recordType, recordId: 'p-1' })).toEqual(laterOwn)
      })

      test('when the ERASED action is later than erasedAt, uses the ERASED action (even if erasedAt is over 90 days old)', async () => {
        const earlierOwn = daysAgo(120)
        const laterRun = daysAgo(2)
        addRequestWithRecord('req-1', recordType, 'p-1', earlierOwn, [
          { action: EnumDataRequestActionKind.ERASED, createdAt: laterRun },
        ])

        expect(await repository.findErasedSince(SINCE)).toEqual([{ recordType, recordId: 'p-1', erasedAt: laterRun }])
        expect(await repository.findErasedAt({ recordType, recordId: 'p-1' })).toEqual(laterRun)
      })

      test('several ERASED runs on one request use the newest run, independent of other requests', async () => {
        const oldestRun = daysAgo(100)
        const newestRun = daysAgo(3)
        const middleRun = daysAgo(20)
        // Added out of chronological order to verify sorting by createdAt desc.
        addRequestWithRecord('req-1', recordType, 'p-1', null, [
          { action: EnumDataRequestActionKind.ERASED, createdAt: oldestRun },
          { action: EnumDataRequestActionKind.ERASED, createdAt: newestRun },
          { action: EnumDataRequestActionKind.ERASED, createdAt: middleRun },
        ])
        // A second request with an even newer ERASED action must not leak into req-1's date.
        const otherRun = daysAgo(1)
        addRequestWithRecord('req-2', recordType, 'p-2', null, [
          { action: EnumDataRequestActionKind.ERASED, createdAt: otherRun },
        ])

        expect(await repository.findErasedSince(SINCE)).toEqual([
          { recordType, recordId: 'p-1', erasedAt: newestRun },
          { recordType, recordId: 'p-2', erasedAt: otherRun },
        ])
        expect(await repository.findErasedAt({ recordType, recordId: 'p-1' })).toEqual(newestRun)
        expect(await repository.findErasedAt({ recordType, recordId: 'p-2' })).toEqual(otherRun)
      })

      test('other action kinds (OPENED, SEARCHED, IDENTITY_CONFIRMED, DOWNLOADED, CLOSED) are ignored', async () => {
        const nonEraseActions = [
          EnumDataRequestActionKind.OPENED,
          EnumDataRequestActionKind.SEARCHED,
          EnumDataRequestActionKind.IDENTITY_CONFIRMED,
          EnumDataRequestActionKind.DOWNLOADED,
          EnumDataRequestActionKind.CLOSED,
        ].map((action) => ({ action, createdAt: daysAgo(1) }))

        // No ERASED action at all -> stays off the list and findErasedAt is null.
        addRequestWithRecord('req-no-erase', recordType, 'p-none', null, nonEraseActions)
        // An ERASED action older than 90 days plus a recent CLOSED action -> stays off the list.
        const oldErase = daysAgo(100)
        addRequestWithRecord('req-old-erase', recordType, 'p-old', null, [
          { action: EnumDataRequestActionKind.ERASED, createdAt: oldErase },
          ...nonEraseActions,
        ])
        // A recent ERASED action plus an even newer CLOSED action -> keeps the ERASED date, not CLOSED.
        const recentErase = daysAgo(10)
        addRequestWithRecord('req-recent-erase', recordType, 'p-recent', null, [
          { action: EnumDataRequestActionKind.ERASED, createdAt: recentErase },
          ...nonEraseActions,
        ])

        expect(await repository.findErasedSince(SINCE)).toEqual([
          { recordType, recordId: 'p-recent', erasedAt: recentErase },
        ])
        expect(await repository.findErasedAt({ recordType, recordId: 'p-none' })).toBeNull()
        expect(await repository.findErasedAt({ recordType, recordId: 'p-old' })).toEqual(oldErase)
        expect(await repository.findErasedAt({ recordType, recordId: 'p-recent' })).toEqual(recentErase)
      })

      test('90-day edge to the millisecond on the ERASED action', async () => {
        const exactEdge = new Date(SINCE.getTime())
        const oneMsInside = new Date(SINCE.getTime() + 1)
        const oneMsOutside = new Date(SINCE.getTime() - 1)

        addRequestWithRecord('req-edge', recordType, 'p-edge', null, [
          { action: EnumDataRequestActionKind.ERASED, createdAt: exactEdge },
        ])
        addRequestWithRecord('req-in', recordType, 'p-in', null, [
          { action: EnumDataRequestActionKind.ERASED, createdAt: oneMsInside },
        ])
        addRequestWithRecord('req-out', recordType, 'p-out', null, [
          { action: EnumDataRequestActionKind.ERASED, createdAt: oneMsOutside },
        ])

        expect(await repository.findErasedSince(SINCE)).toEqual([
          { recordType, recordId: 'p-edge', erasedAt: exactEdge },
          { recordType, recordId: 'p-in', erasedAt: oneMsInside },
        ])
        // findErasedAt still knows when the >90d record was erased, even though it left the 90-day list.
        expect(await repository.findErasedAt({ recordType, recordId: 'p-out' })).toEqual(oneMsOutside)
      })
    }
  )

  test.each([EnumErasedRecordType.DELIVERY, EnumErasedRecordType.QUOTE, EnumErasedRecordType.SAVED_CUSTOMER])(
    '%s still waiting (erasedAt null) stays OFF the list even when its request has a recent ERASED action',
    async (recordType) => {
      addRequestWithRecord('req-wait', recordType, 'r-wait', null, [
        { action: EnumDataRequestActionKind.ERASED, createdAt: daysAgo(1) },
      ])

      expect(await repository.findErasedSince(SINCE)).toEqual([])
      expect(await repository.findErasedAt({ recordType, recordId: 'r-wait' })).toBeNull()
    }
  )

  test.each([EnumErasedRecordType.DELIVERY, EnumErasedRecordType.QUOTE, EnumErasedRecordType.SAVED_CUSTOMER])(
    '%s with erasedAt set ignores a later ERASED action on its request',
    async (recordType) => {
      const ownDate = daysAgo(20)
      const laterAction = daysAgo(1)
      addRequestWithRecord('req-done', recordType, 'r-done', ownDate, [
        { action: EnumDataRequestActionKind.ERASED, createdAt: laterAction },
      ])

      expect(await repository.findErasedSince(SINCE)).toEqual([{ recordType, recordId: 'r-done', erasedAt: ownDate }])
      expect(await repository.findErasedAt({ recordType, recordId: 'r-done' })).toEqual(ownDate)
    }
  )

  test('findErasedAt returns null when no ErasedRecord exists', async () => {
    expect(await repository.findErasedAt({ recordType: EnumErasedRecordType.COURIER, recordId: 'missing' })).toBeNull()
  })
})
