import {
  EnumDataRequestActionKind,
  EnumDataRequestKind,
  EnumDataRequestOutcome,
  EnumDataRequestStatus,
  EnumErasedRecordType,
  Prisma,
} from '@prisma/types'
import { FakeDatabase } from 'src/domains/privacy/privacy-fixtures.spec'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { DataRequestRepository, settleErasedPerson } from './data-request.repository'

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
      create: { requestId: 'req-2', recordType: 'DELIVERY', recordId: 'd-1', erasedAt: null },
      update: { requestId: 'req-2', erasedAt: null },
    })
  })

  // Row 296 (b): when a person's name was already erased for good, addRecords dates the record at once so it does not wait.
  test('addRecords with an erasedAt date stores the record as already erased on both create and update', async () => {
    const upsert = jest.fn().mockResolvedValue(undefined)
    const repository = new DataRequestRepository({} as PrismaService)
    const doneAt = new Date('2026-12-19T08:00:00Z')
    await repository.addRecords(
      'req-3',
      [{ recordType: EnumErasedRecordType.COURIER, recordId: 'c-1' }],
      { erasedRecord: { upsert } } as never,
      doneAt
    )
    expect(upsert).toHaveBeenCalledWith({
      where: { recordType_recordId: { recordType: 'COURIER', recordId: 'c-1' } },
      create: { requestId: 'req-3', recordType: 'COURIER', recordId: 'c-1', erasedAt: doneAt },
      update: { requestId: 'req-3', erasedAt: doneAt },
    })
  })
})

// Row 296: an erase locks the person before the request, as a return does, so the two can never wait for each other.
describe('lockPersonOf (spec 0078, AC-20, row 296)', () => {
  let db: FakeDatabase
  let repository: DataRequestRepository

  beforeEach(() => {
    db = new FakeDatabase()
    repository = new DataRequestRepository(db.prisma)
    db.add('courier', { id: 'rider-1' })
    db.add('courier', { id: 'rider-2' })
    db.add('partner', { id: 'shop-1' })
    db.add('partner', { id: 'shop-2' })
    db.add('dataRequest', { id: 'req-rider', courierId: 'rider-1', partnerId: null, phone: null })
    db.add('dataRequest', { id: 'req-shop', courierId: null, partnerId: 'shop-1', phone: null })
    db.add('dataRequest', { id: 'req-customer', courierId: null, partnerId: null, phone: '+306912345678' })
  })

  test.each([
    ['req-rider', 'lock Courier rider-1'],
    ['req-shop', 'lock Partner shop-1'],
  ])('for %s: exactly one lock, %s, and the request itself is not locked by it', async (id, lock) => {
    await repository.lockPersonOf(id, db.prisma as unknown as Prisma.TransactionClient)
    expect(db.log).toEqual([lock])
  })

  // Counts the statements sent, because a lock on nobody (`"id" = NULL`) would leave no trace in the fake's log.
  test.each(['req-customer', 'req-that-is-not-there'])('for %s: no lock at all is sent', async (id) => {
    const $queryRaw = jest.fn().mockResolvedValue([])
    const tx = { dataRequest: db.prisma.dataRequest, $queryRaw } as unknown as Prisma.TransactionClient
    await expect(repository.lockPersonOf(id, tx)).resolves.toBeUndefined()
    expect($queryRaw).not.toHaveBeenCalled()
  })
})

// Row 296 (d): a rider who is reactivated or a restaurant that is enabled settles its waiting erase record and closes
// every open erasure request of theirs, run or not, as withdrawn, in the name of the admin who brought them back.
// The record stays (never deleted) and gets the date of the last ERASED action on that request, not today.
describe('settleErasedPerson (spec 0078, AC-19, AC-20, row 296)', () => {
  const RAN_AT = new Date('2026-10-05T11:30:00.000Z')
  const EARLIER_RUN = new Date('2026-09-01T09:00:00.000Z')
  const LATER_CLOSED = new Date('2026-10-06T14:00:00.000Z')
  const TODAY = new Date('2026-12-19T10:00:00.000Z')
  const ADMIN_ID = 'admin-return-1'

  let db: FakeDatabase

  // Whose request it is, by the column a request names them in.
  const subjectOf = (recordType: EnumErasedRecordType, personId: string) => ({
    courierId: recordType === EnumErasedRecordType.COURIER ? personId : null,
    partnerId: recordType === EnumErasedRecordType.PARTNER ? personId : null,
  })

  const closedActsOf = (requestId: string) =>
    (db.tables.dataRequestAction ?? []).filter(
      (action) => action.requestId === requestId && action.action === EnumDataRequestActionKind.CLOSED
    )

  const STILL_OPEN = { status: EnumDataRequestStatus.OPEN, outcome: null, closedAt: null, closedByUserId: null }

  // An open request that was never run: no erase record names it.
  const addOpenRequest = (id: string, subject: object, kind: EnumDataRequestKind = EnumDataRequestKind.ERASURE) =>
    db.add('dataRequest', { id, kind, ...subject, ...STILL_OPEN })

  beforeEach(() => {
    jest.useFakeTimers('modern')
    jest.setSystemTime(TODAY)
    db = new FakeDatabase()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  test.each([EnumErasedRecordType.COURIER, EnumErasedRecordType.PARTNER])(
    '%s: keeps the waiting record and dates it with the last ERASED action on its request, not today',
    async (recordType) => {
      db.add('dataRequest', {
        id: 'req-1',
        kind: EnumDataRequestKind.ERASURE,
        ...subjectOf(recordType, 'person-1'),
        status: EnumDataRequestStatus.OPEN,
        outcome: null,
        closedAt: null,
        closedByUserId: null,
      })
      db.add('erasedRecord', {
        id: 'er-1',
        requestId: 'req-1',
        recordType,
        recordId: 'person-1',
        erasedAt: null,
        createdAt: EARLIER_RUN,
      })
      db.add('dataRequestAction', {
        id: 'act-1',
        requestId: 'req-1',
        action: EnumDataRequestActionKind.ERASED,
        createdAt: EARLIER_RUN,
      })
      db.add('dataRequestAction', {
        id: 'act-2',
        requestId: 'req-1',
        action: EnumDataRequestActionKind.ERASED,
        createdAt: RAN_AT,
      })
      // A newer non-ERASED action must not be picked as the date.
      db.add('dataRequestAction', {
        id: 'act-3',
        requestId: 'req-1',
        action: EnumDataRequestActionKind.SEARCHED,
        createdAt: LATER_CLOSED,
      })

      await settleErasedPerson(db.prisma, recordType, 'person-1', ADMIN_ID, TODAY)

      expect(db.has('erasedRecord', 'er-1')).toBe(true)
      expect(db.get('erasedRecord', 'er-1').erasedAt).toEqual(RAN_AT)
      expect(db.get('erasedRecord', 'er-1').erasedAt).not.toEqual(TODAY)
    }
  )

  test.each([EnumErasedRecordType.COURIER, EnumErasedRecordType.PARTNER])(
    '%s: closes an open erasure request as WITHDRAWN with that admin, that moment and exactly one CLOSED action',
    async (recordType) => {
      db.add('dataRequest', {
        id: 'req-open',
        kind: EnumDataRequestKind.ERASURE,
        ...subjectOf(recordType, 'person-1'),
        status: EnumDataRequestStatus.OPEN,
        outcome: null,
        closedAt: null,
        closedByUserId: null,
      })
      db.add('erasedRecord', {
        id: 'er-open',
        requestId: 'req-open',
        recordType,
        recordId: 'person-1',
        erasedAt: null,
        createdAt: EARLIER_RUN,
      })
      db.add('dataRequestAction', {
        id: 'act-erased',
        requestId: 'req-open',
        action: EnumDataRequestActionKind.ERASED,
        createdAt: RAN_AT,
      })

      await settleErasedPerson(db.prisma, recordType, 'person-1', ADMIN_ID, TODAY)

      expect(db.get('dataRequest', 'req-open')).toMatchObject({
        status: EnumDataRequestStatus.CLOSED,
        outcome: EnumDataRequestOutcome.WITHDRAWN,
        closedByUserId: ADMIN_ID,
        closedAt: TODAY,
      })
      const closedActions = (db.tables.dataRequestAction ?? []).filter(
        (action) => action.requestId === 'req-open' && action.action === EnumDataRequestActionKind.CLOSED
      )
      expect(closedActions).toHaveLength(1)
      expect(closedActions[0]).toMatchObject({
        requestId: 'req-open',
        adminUserId: ADMIN_ID,
        action: EnumDataRequestActionKind.CLOSED,
        counts: { waiting: 0 },
      })
    }
  )

  test.each([EnumErasedRecordType.COURIER, EnumErasedRecordType.PARTNER])(
    '%s: a request already closed keeps its own outcome, admin and time and gets no CLOSED action',
    async (recordType) => {
      const earlierAdmin = 'admin-earlier'
      db.add('dataRequest', {
        id: 'req-closed',
        kind: EnumDataRequestKind.ERASURE,
        ...subjectOf(recordType, 'person-1'),
        status: EnumDataRequestStatus.CLOSED,
        outcome: EnumDataRequestOutcome.PARTLY_DONE,
        closedAt: LATER_CLOSED,
        closedByUserId: earlierAdmin,
      })
      db.add('erasedRecord', {
        id: 'er-waiting',
        requestId: 'req-closed',
        recordType,
        recordId: 'person-1',
        erasedAt: null,
        createdAt: EARLIER_RUN,
      })
      db.add('dataRequestAction', {
        id: 'act-erased',
        requestId: 'req-closed',
        action: EnumDataRequestActionKind.ERASED,
        createdAt: RAN_AT,
      })

      await settleErasedPerson(db.prisma, recordType, 'person-1', ADMIN_ID, TODAY)

      // The waiting record itself is still settled to the real erase date...
      expect(db.get('erasedRecord', 'er-waiting').erasedAt).toEqual(RAN_AT)
      // ...while the already closed request keeps its own outcome, admin and time, with no extra CLOSED action.
      expect(db.get('dataRequest', 'req-closed')).toMatchObject({
        status: EnumDataRequestStatus.CLOSED,
        outcome: EnumDataRequestOutcome.PARTLY_DONE,
        closedByUserId: earlierAdmin,
        closedAt: LATER_CLOSED,
      })
      expect(db.log).not.toContain('dataRequestAction.create')
    }
  )

  test.each([EnumErasedRecordType.COURIER, EnumErasedRecordType.PARTNER])(
    '%s: a record that is already dated keeps its date untouched, while its request, still open, is closed as WITHDRAWN',
    async (recordType) => {
      const existingDate = new Date('2026-08-15T12:00:00.000Z')
      db.add('dataRequest', {
        id: 'req-1',
        kind: EnumDataRequestKind.ERASURE,
        ...subjectOf(recordType, 'person-1'),
        status: EnumDataRequestStatus.OPEN,
        outcome: null,
        closedAt: null,
        closedByUserId: null,
      })
      db.add('erasedRecord', {
        id: 'er-1',
        requestId: 'req-1',
        recordType,
        recordId: 'person-1',
        erasedAt: existingDate,
        createdAt: existingDate,
      })
      db.add('dataRequestAction', {
        id: 'act-1',
        requestId: 'req-1',
        action: EnumDataRequestActionKind.ERASED,
        createdAt: RAN_AT,
      })

      await settleErasedPerson(db.prisma, recordType, 'person-1', ADMIN_ID, TODAY)

      expect(db.get('erasedRecord', 'er-1').erasedAt).toEqual(existingDate)
      expect(db.log.filter((entry) => entry.startsWith('erasedRecord.'))).toEqual([])
      // Every erase request still open is closed, so this one can't be run on somebody who came back (AC-19).
      expect(db.get('dataRequest', 'req-1')).toMatchObject({
        status: EnumDataRequestStatus.CLOSED,
        outcome: EnumDataRequestOutcome.WITHDRAWN,
        closedByUserId: ADMIN_ID,
        closedAt: TODAY,
      })
      expect(closedActsOf('req-1')).toHaveLength(1)
    }
  )

  test('a person with no erase record and no request has nothing locked, closed or written, and other people are untouched', async () => {
    db.add('dataRequest', {
      id: 'req-other',
      kind: EnumDataRequestKind.ERASURE,
      ...subjectOf(EnumErasedRecordType.PARTNER, 'partner-other'),
      status: EnumDataRequestStatus.OPEN,
      outcome: null,
      closedAt: null,
      closedByUserId: null,
    })
    db.add('erasedRecord', {
      id: 'er-other',
      requestId: 'req-other',
      recordType: EnumErasedRecordType.PARTNER,
      recordId: 'partner-other',
      erasedAt: null,
      createdAt: EARLIER_RUN,
    })

    await settleErasedPerson(db.prisma, EnumErasedRecordType.PARTNER, 'partner-never-erased', ADMIN_ID, TODAY)

    expect(db.log).toEqual([])
    expect(db.get('erasedRecord', 'er-other').erasedAt).toBeNull()
    expect(db.get('dataRequest', 'req-other').status).toBe(EnumDataRequestStatus.OPEN)
  })

  test.each([EnumErasedRecordType.COURIER, EnumErasedRecordType.PARTNER])(
    '%s: an ACCESS request for the same person and another person’s request are not touched',
    async (recordType) => {
      db.add('dataRequest', {
        id: 'req-access-same-person',
        kind: EnumDataRequestKind.ACCESS,
        ...subjectOf(recordType, 'person-1'),
        status: EnumDataRequestStatus.OPEN,
        outcome: null,
        closedAt: null,
        closedByUserId: null,
      })
      db.add('dataRequest', {
        id: 'req-erasure-other-person',
        kind: EnumDataRequestKind.ERASURE,
        ...subjectOf(recordType, 'person-2'),
        status: EnumDataRequestStatus.OPEN,
        outcome: null,
        closedAt: null,
        closedByUserId: null,
      })
      db.add('erasedRecord', {
        id: 'er-other-person',
        requestId: 'req-erasure-other-person',
        recordType,
        recordId: 'person-2',
        erasedAt: null,
        createdAt: EARLIER_RUN,
      })
      db.add('dataRequest', {
        id: 'req-erasure-same-person',
        kind: EnumDataRequestKind.ERASURE,
        ...subjectOf(recordType, 'person-1'),
        status: EnumDataRequestStatus.OPEN,
        outcome: null,
        closedAt: null,
        closedByUserId: null,
      })
      db.add('erasedRecord', {
        id: 'er-same-person',
        requestId: 'req-erasure-same-person',
        recordType,
        recordId: 'person-1',
        erasedAt: null,
        createdAt: EARLIER_RUN,
      })
      db.add('dataRequestAction', {
        id: 'act-erased-same',
        requestId: 'req-erasure-same-person',
        action: EnumDataRequestActionKind.ERASED,
        createdAt: RAN_AT,
      })

      await settleErasedPerson(db.prisma, recordType, 'person-1', ADMIN_ID, TODAY)

      // Only the waiting erasure request for person-1 was closed: one write to requests, one act.
      expect(db.log.filter((entry) => entry.startsWith('dataRequest'))).toEqual([
        'dataRequest.updateMany',
        'dataRequestAction.create',
      ])
      expect(db.get('dataRequest', 'req-erasure-same-person').status).toBe(EnumDataRequestStatus.CLOSED)
      // The ACCESS request for person-1 stays open with no CLOSED action.
      expect(db.get('dataRequest', 'req-access-same-person')).toMatchObject({
        status: EnumDataRequestStatus.OPEN,
        outcome: null,
        closedAt: null,
        closedByUserId: null,
      })
      // The other person's erasure request and waiting record stay untouched.
      expect(db.get('dataRequest', 'req-erasure-other-person')).toMatchObject({
        status: EnumDataRequestStatus.OPEN,
        outcome: null,
        closedAt: null,
        closedByUserId: null,
      })
      expect(db.get('erasedRecord', 'er-other-person').erasedAt).toBeNull()
      const otherActions = (db.tables.dataRequestAction ?? []).filter(
        (a) => a.requestId !== 'req-erasure-same-person'
      )
      expect(otherActions).toEqual([])
    }
  )

  test.each([EnumErasedRecordType.COURIER, EnumErasedRecordType.PARTNER])(
    '%s: a person with only an open ACCESS request has nothing locked, closed or written',
    async (recordType) => {
      db.add('dataRequest', {
        id: 'req-access-only',
        kind: EnumDataRequestKind.ACCESS,
        ...subjectOf(recordType, 'person-1'),
        status: EnumDataRequestStatus.OPEN,
        outcome: null,
        closedAt: null,
        closedByUserId: null,
      })

      await settleErasedPerson(db.prisma, recordType, 'person-1', ADMIN_ID, TODAY)

      expect(db.log).toEqual([])
      expect(db.get('dataRequest', 'req-access-only').status).toBe(EnumDataRequestStatus.OPEN)
    }
  )

  // Agy's review, finding 2: coming back cancels what they asked, whether an admin had run it or not.
  describe.each([EnumErasedRecordType.COURIER, EnumErasedRecordType.PARTNER])('%s: every open erase request', (recordType) => {
    const person = subjectOf(recordType, 'person-1')

    const expectWithdrawn = (id: string) => {
      expect(db.get('dataRequest', id)).toMatchObject({
        status: EnumDataRequestStatus.CLOSED,
        outcome: EnumDataRequestOutcome.WITHDRAWN,
        closedByUserId: ADMIN_ID,
        closedAt: TODAY,
      })
      expect(closedActsOf(id)).toEqual([
        expect.objectContaining({ adminUserId: ADMIN_ID, createdAt: TODAY, counts: { waiting: 0 } }),
      ])
    }

    test('one that was never run (no erase record) is closed as WITHDRAWN with one act, and no erase record is made', async () => {
      addOpenRequest('req-never-run', person)

      await settleErasedPerson(db.prisma, recordType, 'person-1', ADMIN_ID, TODAY)

      expectWithdrawn('req-never-run')
      expect(db.tables.erasedRecord).toEqual([])
    })

    test('both of two are closed, each with exactly one act: one that had run and one that had not', async () => {
      addOpenRequest('req-b-run', person)
      addOpenRequest('req-a-never-run', person)
      db.add('erasedRecord', {
        id: 'er-1',
        requestId: 'req-b-run',
        recordType,
        recordId: 'person-1',
        erasedAt: null,
        createdAt: RAN_AT,
      })
      db.add('dataRequestAction', {
        id: 'act-erased',
        requestId: 'req-b-run',
        action: EnumDataRequestActionKind.ERASED,
        createdAt: RAN_AT,
      })

      await settleErasedPerson(db.prisma, recordType, 'person-1', ADMIN_ID, TODAY)

      expectWithdrawn('req-a-never-run')
      expectWithdrawn('req-b-run')
      expect(db.get('erasedRecord', 'er-1').erasedAt).toEqual(RAN_AT)
    })

    test.each([EnumDataRequestKind.ACCESS, EnumDataRequestKind.CORRECTION, EnumDataRequestKind.OBJECTION])(
      'their %s request stays open beside it, with no act',
      async (kind) => {
        addOpenRequest('req-erasure', person)
        addOpenRequest('req-kind', person, kind)

        await settleErasedPerson(db.prisma, recordType, 'person-1', ADMIN_ID, TODAY)

        expectWithdrawn('req-erasure')
        expect(db.get('dataRequest', 'req-kind')).toMatchObject(STILL_OPEN)
        expect(closedActsOf('req-kind')).toEqual([])
      }
    )

    test("other people's erase requests stay open: another of the same kind, a namesake id of the other kind, a customer", async () => {
      const otherType =
        recordType === EnumErasedRecordType.COURIER ? EnumErasedRecordType.PARTNER : EnumErasedRecordType.COURIER
      addOpenRequest('req-mine', person)
      addOpenRequest('req-person-2', subjectOf(recordType, 'person-2'))
      addOpenRequest('req-same-id-other-type', subjectOf(otherType, 'person-1'))
      addOpenRequest('req-customer', { courierId: null, partnerId: null, phone: '+306912345678' })

      await settleErasedPerson(db.prisma, recordType, 'person-1', ADMIN_ID, TODAY)

      expectWithdrawn('req-mine')
      for (const id of ['req-person-2', 'req-same-id-other-type', 'req-customer']) {
        expect(db.get('dataRequest', id)).toMatchObject(STILL_OPEN)
        expect(closedActsOf(id)).toEqual([])
      }
    })

    test('one another admin closed meanwhile keeps its own outcome and gets no second act; the other one is still closed', async () => {
      addOpenRequest('req-a', person)
      addOpenRequest('req-b', person)
      // The other admin's close lands after the open ones were read and before this one is written.
      db.failOn = (write, where) => {
        if (write === 'dataRequest.updateMany' && where.id === 'req-a') {
          Object.assign(db.get('dataRequest', 'req-a'), {
            status: EnumDataRequestStatus.CLOSED,
            outcome: EnumDataRequestOutcome.REFUSED,
            closedAt: LATER_CLOSED,
            closedByUserId: 'admin-other',
          })
        }
        return false
      }

      await settleErasedPerson(db.prisma, recordType, 'person-1', ADMIN_ID, TODAY)

      expect(db.get('dataRequest', 'req-a')).toMatchObject({
        status: EnumDataRequestStatus.CLOSED,
        outcome: EnumDataRequestOutcome.REFUSED,
        closedAt: LATER_CLOSED,
        closedByUserId: 'admin-other',
      })
      expect(closedActsOf('req-a')).toEqual([])
      expectWithdrawn('req-b')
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
