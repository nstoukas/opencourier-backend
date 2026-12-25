import { EnumErasedRecordType, ErasedRecord } from '@prisma/types'
import { ChatDomainService } from 'src/domains/chat/chat.domain.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { CustomerErasureRepository } from 'src/persistence/repositories/customer-erasure.repository'
import { DataRequestRepository } from 'src/persistence/repositories/data-request.repository'
import { DataSubjectRepository, DeliveryState } from 'src/persistence/repositories/data-subject.repository'
import { StorageProvider } from 'src/services/storage/models/StorageProvider'
import { requestedErasureDryRun } from './requested-erasure-dry-run'
import { RequestedErasureService } from './requested-erasure.service'
import { RETENTION_BATCH_SIZE } from './retention-steps'

// Spec 0078 (AC-17), scope row 293: the requested-erasure dry run counts what RequestedErasureService.eraseWaiting
// would erase on the next run, without writing anything.

const { DELIVERY, QUOTE, SAVED_CUSTOMER, COURIER, PARTNER } = EnumErasedRecordType
const CREATED = new Date('2026-12-20T09:00:00Z')

function waitingRecord(id: string, recordType: EnumErasedRecordType, recordId: string): ErasedRecord {
  return {
    id,
    requestId: 'req-1',
    recordType,
    recordId,
    createdAt: CREATED,
    erasedAt: null,
  }
}

// A small in-memory table of ErasedRecord rows that mirrors DataRequestRepository.findWaiting's paging and filtering.
function inMemoryWaiting(rows: ErasedRecord[], states: Record<string, DeliveryState>) {
  const marked = new Set<string>()
  const findWaiting = jest.fn(
    (types: EnumErasedRecordType[], requestId: string | null, afterId: string | null, take: number) =>
      Promise.resolve(
        rows
          .filter(
            (row) =>
              !marked.has(row.id) &&
              row.erasedAt === null &&
              types.includes(row.recordType) &&
              (requestId === null || row.requestId === requestId) &&
              (afterId === null || row.id > afterId)
          )
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          .slice(0, take)
      )
  )
  const deliveryState = jest.fn((deliveryId: string): Promise<DeliveryState> => Promise.resolve(states[deliveryId] ?? 'GONE'))
  const markErased = jest.fn((id: string) => {
    if (marked.has(id)) return Promise.resolve(false)
    marked.add(id)
    return Promise.resolve(true)
  })
  return { findWaiting, deliveryState, markErased, marked }
}

describe('requestedErasureDryRun (spec 0078, AC-17)', () => {
  test('counts a WAITING delivery as waiting and every other customer record as due', async () => {
    const rows = [
      waitingRecord('rec-1', DELIVERY, 'del-waiting'),
      waitingRecord('rec-2', DELIVERY, 'del-erasable'),
      waitingRecord('rec-3', DELIVERY, 'del-already-erased'),
      waitingRecord('rec-4', DELIVERY, 'del-missing'),
      waitingRecord('rec-5', QUOTE, 'quote-1'),
      waitingRecord('rec-6', SAVED_CUSTOMER, 'saved-1'),
      // Rider and restaurant records wait for the record period, never for requested-erasure.
      waitingRecord('rec-7', COURIER, 'courier-1'),
      waitingRecord('rec-8', PARTNER, 'partner-1'),
    ]
    const states: Record<string, DeliveryState> = {
      'del-waiting': 'WAITING',
      'del-erasable': 'ERASABLE',
      'del-already-erased': 'ERASED',
      'del-missing': 'GONE',
    }
    const store = inMemoryWaiting(rows, states)

    const counts = await requestedErasureDryRun(
      { findWaiting: store.findWaiting } as unknown as DataRequestRepository,
      { deliveryState: store.deliveryState } as unknown as DataSubjectRepository
    )

    expect(counts).toEqual({ due: 5, waiting: 1 })
    // Asks for customer record types only, across every request, in RETENTION_BATCH_SIZE pages.
    expect(store.findWaiting).toHaveBeenCalledTimes(1)
    expect(store.findWaiting).toHaveBeenCalledWith([DELIVERY, QUOTE, SAVED_CUSTOMER], null, null, RETENTION_BATCH_SIZE)
    // Only deliveries need a deliveryState lookup; quotes and saved customers always count as due.
    expect(store.deliveryState.mock.calls.map(([id]) => id)).toEqual([
      'del-waiting',
      'del-erasable',
      'del-already-erased',
      'del-missing',
    ])
  })

  test('returns zeros when nothing is waiting', async () => {
    const store = inMemoryWaiting([], {})

    const counts = await requestedErasureDryRun(
      { findWaiting: store.findWaiting } as unknown as DataRequestRepository,
      { deliveryState: store.deliveryState } as unknown as DataSubjectRepository
    )

    expect(counts).toEqual({ due: 0, waiting: 0 })
    expect(store.findWaiting).toHaveBeenCalledTimes(1)
    expect(store.deliveryState).not.toHaveBeenCalled()
  })

  test('pages past RETENTION_BATCH_SIZE (500) without losing or repeating any record', async () => {
    // 1,203 records = 500 + 500 + 203 across 3 batches, with zero-padded ids so string order is numeric order.
    const total = RETENTION_BATCH_SIZE * 2 + 203
    const rows: ErasedRecord[] = []
    const states: Record<string, DeliveryState> = {}
    let expectedWaiting = 0
    for (let i = 1; i <= total; i++) {
      const id = `rec-${String(i).padStart(4, '0')}`
      if (i % 4 === 0) {
        rows.push(waitingRecord(id, DELIVERY, `del-${i}`))
        states[`del-${i}`] = 'WAITING'
        expectedWaiting++
      } else if (i % 4 === 1) {
        rows.push(waitingRecord(id, DELIVERY, `del-${i}`))
        states[`del-${i}`] = 'ERASABLE'
      } else if (i % 4 === 2) {
        rows.push(waitingRecord(id, QUOTE, `quote-${i}`))
      } else {
        rows.push(waitingRecord(id, SAVED_CUSTOMER, `saved-${i}`))
      }
    }
    const store = inMemoryWaiting(rows, states)

    const counts = await requestedErasureDryRun(
      { findWaiting: store.findWaiting } as unknown as DataRequestRepository,
      { deliveryState: store.deliveryState } as unknown as DataSubjectRepository
    )

    expect(counts).toEqual({ due: total - expectedWaiting, waiting: expectedWaiting })
    expect(store.findWaiting).toHaveBeenCalledTimes(3)
    expect(store.findWaiting.mock.calls.map((call) => call[2])).toEqual([null, 'rec-0500', 'rec-1000'])
    // Every delivery id was checked once and only once (no repeats across page boundaries).
    const checkedIds = store.deliveryState.mock.calls.map(([id]) => id)
    expect(new Set(checkedIds).size).toBe(checkedIds.length)
  })

  test('when the count is an exact multiple of RETENTION_BATCH_SIZE, fetches one empty trailing page and stops', async () => {
    const rows = Array.from({ length: RETENTION_BATCH_SIZE }, (_, idx) =>
      waitingRecord(`rec-${String(idx + 1).padStart(4, '0')}`, QUOTE, `quote-${idx + 1}`)
    )
    const store = inMemoryWaiting(rows, {})

    const counts = await requestedErasureDryRun(
      { findWaiting: store.findWaiting } as unknown as DataRequestRepository,
      { deliveryState: store.deliveryState } as unknown as DataSubjectRepository
    )

    expect(counts).toEqual({ due: RETENTION_BATCH_SIZE, waiting: 0 })
    expect(store.findWaiting).toHaveBeenCalledTimes(2)
    expect(store.findWaiting.mock.calls[1]?.[2]).toBe(`rec-${String(RETENTION_BATCH_SIZE).padStart(4, '0')}`)
  })

  test('agrees with RequestedErasureService.eraseWaiting on every record kind and writes nothing itself', async () => {
    const rows = [
      waitingRecord('rec-01', DELIVERY, 'del-waiting-1'),
      waitingRecord('rec-02', DELIVERY, 'del-waiting-2'),
      waitingRecord('rec-03', DELIVERY, 'del-erasable'),
      waitingRecord('rec-04', DELIVERY, 'del-erased'),
      waitingRecord('rec-05', DELIVERY, 'del-gone'),
      waitingRecord('rec-06', QUOTE, 'quote-1'),
      waitingRecord('rec-07', SAVED_CUSTOMER, 'saved-1'),
      waitingRecord('rec-08', COURIER, 'courier-1'),
      waitingRecord('rec-09', PARTNER, 'partner-1'),
    ]
    const states: Record<string, DeliveryState> = {
      'del-waiting-1': 'WAITING',
      'del-waiting-2': 'WAITING',
      'del-erasable': 'ERASABLE',
      'del-erased': 'ERASED',
      'del-gone': 'GONE',
    }
    const store = inMemoryWaiting(rows, states)

    // 1. Run the dry run first on read-only stand-ins (no write methods even exist on them).
    const dryRun = await requestedErasureDryRun(
      { findWaiting: store.findWaiting } as unknown as DataRequestRepository,
      { deliveryState: store.deliveryState } as unknown as DataSubjectRepository
    )
    expect(store.marked.size).toBe(0)

    // 2. Run the real RequestedErasureService.eraseWaiting on the exact same waiting rows.
    const service = new RequestedErasureService(
      { findWaiting: store.findWaiting, markErased: store.markErased } as unknown as DataRequestRepository,
      {
        deliveryState: store.deliveryState,
        eraseQuote: jest.fn().mockResolvedValue('DELETED'),
        findSavedCustomer: jest.fn().mockResolvedValue(null),
        deleteSavedCustomer: jest.fn().mockResolvedValue(undefined),
      } as unknown as DataSubjectRepository,
      { eraseCustomer: jest.fn().mockResolvedValue(true) } as unknown as CustomerErasureRepository,
      {
        findComplaintsDue: jest.fn().mockResolvedValue([]),
        eraseReviewRequests: jest.fn().mockResolvedValue(0),
        eraseRemovalRequests: jest.fn().mockResolvedValue(0),
        eraseSplitRequests: jest.fn().mockResolvedValue(0),
        eraseDeliveryIssues: jest.fn().mockResolvedValue(0),
        eraseProductReports: jest.fn().mockResolvedValue(0),
        eraseSosIncidents: jest.fn().mockResolvedValue(0),
        eraseWaiveReasons: jest.fn().mockResolvedValue(0),
        findEventNotesDue: jest.fn().mockResolvedValue([]),
      } as unknown as CaseTextErasureRepository,
      { instanceConfig: { getTownName: jest.fn().mockResolvedValue('Volos') } } as unknown as ConfigDomainService,
      { addRestaurantSystemLine: jest.fn().mockResolvedValue(undefined) } as unknown as ChatDomainService,
      { deleteFile: jest.fn().mockResolvedValue(undefined) } as unknown as StorageProvider
    )

    const erased = await service.eraseWaiting(null, new Date('2026-12-22T02:40:00Z'))

    // What the dry run promised is exactly what the nightly service erased.
    expect(dryRun.due).toBe(erased)
    const customerTypes: EnumErasedRecordType[] = [DELIVERY, QUOTE, SAVED_CUSTOMER]
    const remainingCustomerRecords = rows.filter(
      (r) => customerTypes.includes(r.recordType) && !store.marked.has(r.id)
    )
    expect(dryRun.waiting).toBe(remainingCustomerRecords.length)
    // Rider and restaurant records were never asked for or marked.
    expect(store.marked.has('rec-08')).toBe(false)
    expect(store.marked.has('rec-09')).toBe(false)
  })

  test('surfaces a repository failure when reading waiting records', async () => {
    const findWaiting = jest.fn().mockRejectedValue(new Error('read failed'))
    const deliveryState = jest.fn()

    await expect(
      requestedErasureDryRun(
        { findWaiting } as unknown as DataRequestRepository,
        { deliveryState } as unknown as DataSubjectRepository
      )
    ).rejects.toThrow('read failed')
    expect(deliveryState).not.toHaveBeenCalled()
  })

  test('surfaces a failure when checking a delivery state', async () => {
    const store = inMemoryWaiting([waitingRecord('rec-1', DELIVERY, 'del-1')], {})
    store.deliveryState.mockRejectedValue(new Error('state lookup failed'))

    await expect(
      requestedErasureDryRun(
        { findWaiting: store.findWaiting } as unknown as DataRequestRepository,
        { deliveryState: store.deliveryState } as unknown as DataSubjectRepository
      )
    ).rejects.toThrow('state lookup failed')
  })
})
