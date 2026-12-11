import { ConfigService } from '@nestjs/config'
import { EnumDeliveryEventSource, EnumDeliveryEventType, EnumDeliveryStatus, EnumEventActor } from '@prisma/types'
import { COMMIT_LOOKUP_GAP_MS, COMMIT_LOOKUP_TRIES } from 'src/constants'
import { DeliveryEventService, EventWithOutcome, unchangedStatusOutcome } from './delivery-event.service'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { OfferPushService } from '../pushNotification/offer-push.service'
import { TaskBusScheduler } from '../taskBus/models/TaskBusScheduler'
import { TaskBusService } from '../taskBus/taskBus.service'
import { PartnerWebhookService } from '../partner-webhooks/partner-webhooks.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'

// Row 210: writeWithEvents (several records with one conditional write), and writeWithEvent as its one record form.
// Written from the row's Done when (clauses 1 to 4), not from the code.
describe('DeliveryEventService.writeWithEvents (row 210)', () => {
  let service: DeliveryEventService
  let deliveryRepository: any
  let deliveryEventRepository: any
  let afterEventSaved: jest.SpyInstance

  const TX = { txName: 'row-210-tx' }
  const where = { foodReadyAt: null }
  const data = { foodReadyAt: new Date('2026-12-04T10:00:00.000Z') }

  const record = (type: EnumDeliveryEventType, message: string, status = EnumDeliveryStatus.ASSIGNING_COURIER) =>
    ({
      event: {
        deliveryId: 'del-1',
        type,
        actor: EnumEventActor.PARTNER,
        source: EnumDeliveryEventSource.PARTNER_APP,
        message,
      },
      outcome: unchangedStatusOutcome(status),
    } as EventWithOutcome)

  const three = () => [
    record(EnumDeliveryEventType.BOX_SIZE_CONFIRMED, 'first'),
    record(EnumDeliveryEventType.TIP_CHANGED, 'second'),
    record(EnumDeliveryEventType.DROPOFF_POINT_CORRECTED, 'third'),
  ]

  beforeEach(() => {
    deliveryRepository = {
      update: jest.fn(),
      updateIfMatches: jest.fn().mockResolvedValue(true),
      inTransaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work(TX)),
    }
    deliveryEventRepository = {
      create: jest.fn().mockResolvedValue({ id: 'made' }),
      existsById: jest.fn().mockResolvedValue(false),
    }
    service = new DeliveryEventService(
      {} as ConfigService,
      {} as WebsocketDispatcher,
      {} as any,
      deliveryRepository,
      deliveryEventRepository,
      { scheduleTask: jest.fn() } as unknown as TaskBusScheduler,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      {} as unknown as PartnerWebhookService,
      {} as any,
      {} as any,
      {} as any,
      {} as unknown as ConfigDomainService,
      {} as any,
      {} as OfferPushService,
      { findOn: jest.fn().mockResolvedValue(null) } as any,
      { getRoute: jest.fn() } as any,
      {} as any,
      {} as any,
      { closeOpenForDelivery: jest.fn().mockResolvedValue(undefined) } as any
    )
    // What runs after a saved row is not under test here; only whether and when it runs.
    afterEventSaved = jest.spyOn(service as any, 'afterEventSaved').mockResolvedValue(undefined)
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  // Enables fake timers before starting the call, then lets the commit-lookup retry loop finish.
  const settle = async (start: () => Promise<unknown>) => {
    jest.useFakeTimers()
    const outcome = start().then(
      (value) => ({ value }),
      (error) => ({ error })
    )
    for (let i = 0; i < COMMIT_LOOKUP_TRIES * 4; i++) {
      for (let j = 0; j < 10; j++) await Promise.resolve()
      jest.advanceTimersByTime(COMMIT_LOOKUP_GAP_MS)
    }
    return outcome as Promise<{ value?: unknown; error?: unknown }>
  }

  describe('clause 4: several records', () => {
    test('one transaction; the write and every create get the same tx; rows in the order passed, each with its own ascending id', async () => {
      const records = three()

      const written = await service.writeWithEvents('del-1', where, data, records)

      expect(written).toBe(true)
      expect(deliveryRepository.inTransaction).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith('del-1', where, data, TX)
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(3)
      const calls = deliveryEventRepository.create.mock.calls as Array<[Record<string, any>, unknown]>
      expect(calls.map(([row]) => row.message)).toEqual(['first', 'second', 'third'])
      expect(calls.map(([row]) => row.type)).toEqual([
        EnumDeliveryEventType.BOX_SIZE_CONFIRMED,
        EnumDeliveryEventType.TIP_CHANGED,
        EnumDeliveryEventType.DROPOFF_POINT_CORRECTED,
      ])
      for (const [, tx] of calls) expect(tx).toBe(TX)
      const ids = calls.map(([row]) => row.id as string)
      for (const id of ids) expect(typeof id).toBe('string')
      expect(new Set(ids).size).toBe(3)
      expect(ids[0]! < ids[1]!).toBe(true)
      expect(ids[1]! < ids[2]!).toBe(true)
      // Each row carries its own outcome: status unchanged, success.
      for (const [row] of calls) {
        expect(row).toEqual(
          expect.objectContaining({
            transitionSuccessful: true,
            oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
            newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          })
        )
      }
    })

    test('the after save work runs for every record, in order, and only after the transaction has finished', async () => {
      const records = three()
      const log: string[] = []
      // Record when work(TX) starts and finishes so calling afterEventSaved inside the transaction fails.
      deliveryRepository.inTransaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => {
        log.push('tx:start')
        const result = await work(TX)
        log.push('tx:done')
        return result
      })
      deliveryEventRepository.create.mockImplementation(async (row: Record<string, any>) => {
        log.push(`create:${row.message}`)
        return { id: row.id }
      })
      afterEventSaved.mockImplementation(async (event: Record<string, any>) => {
        log.push(`after:${event.message}`)
      })

      await service.writeWithEvents('del-1', where, data, records)

      expect(afterEventSaved).toHaveBeenCalledTimes(3)
      expect(afterEventSaved.mock.calls.map(([event]) => (event as any).message)).toEqual(['first', 'second', 'third'])
      expect(afterEventSaved.mock.calls[0]![1]).toEqual(records[0]!.outcome)
      expect(log).toEqual([
        'tx:start',
        'create:first',
        'create:second',
        'create:third',
        'tx:done',
        'after:first',
        'after:second',
        'after:third',
      ])
    })
  })

  describe('clause 2: no records', () => {
    test('an empty list is the plain conditional write: no transaction, no tx argument, no create, nothing after', async () => {
      const written = await service.writeWithEvents('del-1', where, data, [])

      expect(written).toBe(true)
      expect(deliveryRepository.inTransaction).not.toHaveBeenCalled()
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith('del-1', where, data)
      expect(deliveryRepository.updateIfMatches.mock.calls[0]).toHaveLength(3)
      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
      expect(afterEventSaved).not.toHaveBeenCalled()
    })

    test('an empty list returns false when the write did not match', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValue(false)

      expect(await service.writeWithEvents('del-1', where, data, [])).toBe(false)
      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
      expect(afterEventSaved).not.toHaveBeenCalled()
    })
  })

  describe('clause 3: the write did not match', () => {
    test('no row is created, false is returned, nothing runs after', async () => {
      deliveryRepository.updateIfMatches.mockResolvedValue(false)

      const written = await service.writeWithEvents('del-1', where, data, three())

      expect(written).toBe(false)
      expect(deliveryRepository.inTransaction).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
      expect(deliveryEventRepository.existsById).not.toHaveBeenCalled()
      expect(afterEventSaved).not.toHaveBeenCalled()
    })
  })

  describe('clause 3 and 4: a create or write that throws inside the transaction', () => {
    test.each([
      [1, 'first'],
      [2, 'second'],
      [3, 'third'],
    ])(
      'row %s (%s) throws: the call rejects with that error, the commit lookup asks for the first row id only, nothing runs after',
      async (failing, failingMessage) => {
        const boom = new Error(`create ${failing} failed`)
        deliveryEventRepository.create.mockImplementation(async (row: Record<string, any>) => {
          if (row.message === failingMessage) throw boom
          return { id: row.id }
        })

        const result = await settle(() => service.writeWithEvents('del-1', where, data, three()))

        expect(result.error).toBe(boom)
        const createdIds = deliveryEventRepository.create.mock.calls.map(([row]: [Record<string, any>]) => row.id)
        expect(createdIds).toHaveLength(failing)
        expect(deliveryEventRepository.existsById).toHaveBeenCalledTimes(COMMIT_LOOKUP_TRIES)
        for (const [id] of deliveryEventRepository.existsById.mock.calls) expect(id).toBe(createdIds[0])
        expect(afterEventSaved).not.toHaveBeenCalled()
      }
    )

    test('updateIfMatches throws inside the transaction: rejects with that error, no create runs, commit lookup checks the planned first row id, nothing runs after', async () => {
      const boom = new Error('updateIfMatches failed')
      deliveryRepository.updateIfMatches.mockRejectedValue(boom)

      const result = await settle(() => service.writeWithEvents('del-1', where, data, three()))

      expect(result.error).toBe(boom)
      expect(deliveryEventRepository.create).not.toHaveBeenCalled()
      expect(deliveryEventRepository.existsById).toHaveBeenCalledTimes(COMMIT_LOOKUP_TRIES)
      const lookedUpIds = deliveryEventRepository.existsById.mock.calls.map(([id]: [string]) => id)
      expect(typeof lookedUpIds[0]).toBe('string')
      expect(lookedUpIds[0]!.length).toBeGreaterThan(0)
      for (const id of lookedUpIds) expect(id).toBe(lookedUpIds[0])
      expect(afterEventSaved).not.toHaveBeenCalled()
    })
  })

  describe('clause 4: the transaction throws but the first row is there', () => {
    test('returns true, runs the after save work for every record in order, and warns with every event type', async () => {
      const lost = new Error('Connection terminated unexpectedly')
      deliveryRepository.inTransaction.mockImplementation(async (work: (tx: unknown) => Promise<unknown>) => {
        await work(TX)
        throw lost
      })
      deliveryEventRepository.existsById.mockResolvedValue(true)
      const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {})

      const written = await service.writeWithEvents('del-1', where, data, three())

      expect(written).toBe(true)
      const firstId = deliveryEventRepository.create.mock.calls[0]![0].id
      expect(deliveryEventRepository.existsById).toHaveBeenCalledTimes(1)
      expect(deliveryEventRepository.existsById).toHaveBeenCalledWith(firstId)
      expect(afterEventSaved.mock.calls.map(([event]) => (event as any).message)).toEqual(['first', 'second', 'third'])
      expect(warn).toHaveBeenCalledTimes(1)
      const text = String(warn.mock.calls[0]![0])
      expect(text).toContain(EnumDeliveryEventType.BOX_SIZE_CONFIRMED)
      expect(text).toContain(EnumDeliveryEventType.TIP_CHANGED)
      expect(text).toContain(EnumDeliveryEventType.DROPOFF_POINT_CORRECTED)
      expect(text).toContain('del-1')
      expect(text).toContain('Connection terminated unexpectedly')
    })
  })

  describe('writeWithEvent is the one record form', () => {
    test('passes exactly one record with its outcome to the same transaction path', async () => {
      const { event, outcome } = record(EnumDeliveryEventType.READY_DELAYED, 'only')

      const written = await service.writeWithEvent('del-1', where, data, event, outcome)

      expect(written).toBe(true)
      expect(deliveryRepository.inTransaction).toHaveBeenCalledTimes(1)
      expect(deliveryRepository.updateIfMatches).toHaveBeenCalledWith('del-1', where, data, TX)
      expect(deliveryEventRepository.create).toHaveBeenCalledTimes(1)
      const [row, tx] = deliveryEventRepository.create.mock.calls[0]
      expect(tx).toBe(TX)
      expect(row).toEqual(
        expect.objectContaining({ type: EnumDeliveryEventType.READY_DELAYED, message: 'only', transitionSuccessful: true })
      )
      expect(afterEventSaved).toHaveBeenCalledTimes(1)
      expect(afterEventSaved).toHaveBeenCalledWith(event, outcome)
    })

    test('writeWithEvent delegates to writeWithEvents with a list of exactly that one record', async () => {
      const spy = jest.spyOn(service, 'writeWithEvents')
      const { event, outcome } = record(EnumDeliveryEventType.FOOD_READY, 'only')

      await service.writeWithEvent('del-1', where, data, event, outcome)

      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith('del-1', where, data, [{ event, outcome }])
    })
  })

  describe('unchangedStatusOutcome', () => {
    test.each(Object.values(EnumDeliveryStatus))('%s is a success with the status as both old and new', (status) => {
      expect(unchangedStatusOutcome(status)).toEqual({
        transitionSuccessful: true,
        oldStatus: status,
        newStatus: status,
      })
    })
  })
})
