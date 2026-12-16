import { LivePositionEraserService } from 'src/domains/privacy/live-position-eraser.service'
import * as fs from 'fs'
import * as path from 'path'
import { Queue } from 'bullmq'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { ConfigDomainModule } from 'src/domains/config/config.domain.module'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DispatchStopRepository } from 'src/persistence/repositories/dispatch-stop.repository'
import { DeliveryEventService, noCourierRetryJobIdPrefix } from 'src/services/delivery-event/delivery-event.service'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { WaitingOrderSweepModule } from './waiting-order-sweep.module'
import {
  LATE_OFFER_GRACE_MS,
  WAITING_ORDER_SWEEP_CAP,
  WAITING_ORDER_SWEEP_JOB,
  WaitingOrderSweepService,
} from './waiting-order-sweep.service'

describe('WaitingOrderSweepService (Spec 0061, AC-4, AC-5, AC-7, AC-8)', () => {
  const fixedNow = new Date('2026-12-03T12:00:00.000Z')
  const retrySeconds = 30 // R = 30 s, so 2R = 60 s

  let service: WaitingOrderSweepService
  let mockDeliveryRepository: {
    findLateOffers: jest.Mock
    findWaitingForCourier: jest.Mock
  }
  let mockDeliveryEventRepository: {
    findNewestCreatedAtByDelivery: jest.Mock
    create: jest.Mock
  }
  let mockDispatchStopRepository: {
    findOn: jest.Mock
  }
  let mockDeliveryEventService: {
    handleOfferExpiryJob: jest.Mock
    offerOrWait: jest.Mock
    processDeliveryEvent: jest.Mock
  }
  let mockConfigDomainService: {
    instanceConfig: {
      getNoCourierRetrySeconds: jest.Mock
      getOfferExpiryEnabled: jest.Mock
    }
  }
  let mockBullMQService: {
    addRepeatableJob: jest.Mock
    findPendingJobIds: jest.Mock
  }
  let mockTaskBusService: {
    registerTaskHandler: jest.Mock
  }
  let registeredHandler: (() => Promise<void>) | undefined
  let loggerLogSpy: jest.SpyInstance
  let loggerErrorSpy: jest.SpyInstance

  function buildService(bullMQOverride?: BullMQService): WaitingOrderSweepService {
    const instance = new WaitingOrderSweepService(
      mockDeliveryRepository as unknown as DeliveryRepository,
      mockDeliveryEventRepository as unknown as DeliveryEventRepository,
      mockDispatchStopRepository as unknown as DispatchStopRepository,
      mockDeliveryEventService as unknown as DeliveryEventService,
      mockConfigDomainService as unknown as ConfigDomainService,
      (bullMQOverride ?? mockBullMQService) as unknown as BullMQService,
      mockTaskBusService as unknown as TaskBusService,
      { eraseStale: jest.fn().mockResolvedValue(undefined) } as unknown as LivePositionEraserService
    )
    loggerLogSpy = jest.spyOn((instance as any).logger, 'log').mockImplementation(() => {})
    loggerErrorSpy = jest.spyOn((instance as any).logger, 'error').mockImplementation(() => {})
    return instance
  }

  beforeEach(() => {
    registeredHandler = undefined

    mockDeliveryRepository = {
      findLateOffers: jest.fn().mockResolvedValue([]),
      findWaitingForCourier: jest.fn().mockResolvedValue([]),
    }

    mockDeliveryEventRepository = {
      findNewestCreatedAtByDelivery: jest.fn().mockResolvedValue(new Map<string, Date>()),
      create: jest.fn(),
    }

    mockDispatchStopRepository = {
      findOn: jest.fn().mockResolvedValue(null),
    }

    mockDeliveryEventService = {
      handleOfferExpiryJob: jest.fn().mockResolvedValue(undefined),
      offerOrWait: jest.fn().mockResolvedValue(undefined),
      processDeliveryEvent: jest.fn(),
    }

    mockConfigDomainService = {
      instanceConfig: {
        getNoCourierRetrySeconds: jest.fn().mockResolvedValue(retrySeconds),
        // Present to confirm Part 1 never consults offerExpiryEnabled.
        getOfferExpiryEnabled: jest.fn().mockResolvedValue(false),
      },
    }

    mockBullMQService = {
      addRepeatableJob: jest.fn().mockResolvedValue(undefined),
      findPendingJobIds: jest.fn().mockResolvedValue([]),
    }

    mockTaskBusService = {
      registerTaskHandler: jest.fn((name: string, handler: () => Promise<void>) => {
        if (name === WAITING_ORDER_SWEEP_JOB) registeredHandler = handler
      }),
    }

    service = buildService()
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('Startup, registration, and module wiring', () => {
    it('registers the "waiting-order-sweep" handler on TaskBusService in the constructor', async () => {
      expect(WAITING_ORDER_SWEEP_JOB).toBe('waiting-order-sweep')
      expect(mockTaskBusService.registerTaskHandler).toHaveBeenCalledWith('waiting-order-sweep', expect.any(Function))
      expect(registeredHandler).toBeDefined()

      // Invoking the registered handler executes sweep().
      await registeredHandler!()
      expect(mockDeliveryRepository.findLateOffers).toHaveBeenCalledTimes(1)
    })

    it('schedules repeatable job "waiting-order-sweep" every minute ("* * * * *") on module init', async () => {
      service.onModuleInit()
      await Promise.resolve()

      expect(mockBullMQService.addRepeatableJob).toHaveBeenCalledWith('waiting-order-sweep', {}, '* * * * *')
    })

    it('logs and does not throw when scheduling fails (e.g. Redis down at startup)', async () => {
      mockBullMQService.addRepeatableJob.mockRejectedValueOnce(new Error('Command timed out'))

      await expect(service.schedule()).resolves.toBeUndefined()
      expect(loggerErrorSpy).toHaveBeenCalledWith(expect.stringContaining('Could not schedule the waiting order sweep'))
    })

    it('wires WaitingOrderSweepService in WaitingOrderSweepModule and imports it in AppModule', () => {
      const providers = Reflect.getMetadata('providers', WaitingOrderSweepModule) as unknown[]
      const imports = Reflect.getMetadata('imports', WaitingOrderSweepModule) as unknown[]
      expect(providers).toContain(WaitingOrderSweepService)
      expect(imports).toContain(ConfigDomainModule)

      // Confirm AppModule registers WaitingOrderSweepModule so the minute job actually runs in production.
      const appModuleSource = fs.readFileSync(path.resolve(__dirname, '../../app.module.ts'), 'utf8')
      expect(appModuleSource).toContain('WaitingOrderSweepModule')
    })
  })

  describe('Part 1: endLateOffers (AC-5, AC-7, AC-8)', () => {
    it('ends a late offer (past now - 60 s) through handleOfferExpiryJob with exact ISO offeredAt and matchedCourierId', async () => {
      const offeredAt = new Date('2026-12-03T11:57:59.123Z')
      mockDeliveryRepository.findLateOffers.mockResolvedValueOnce([
        { id: 'del-late-1', matchedCourierId: 'courier-7', offeredAt },
      ])

      await service.sweep(fixedNow)

      expect(LATE_OFFER_GRACE_MS).toBe(60_000)
      expect(WAITING_ORDER_SWEEP_CAP).toBe(50)
      expect(mockDeliveryRepository.findLateOffers).toHaveBeenCalledWith(new Date(fixedNow.getTime() - 60_000), 50)
      expect(mockDeliveryEventService.handleOfferExpiryJob).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventService.handleOfferExpiryJob).toHaveBeenCalledWith({
        deliveryId: 'del-late-1',
        courierId: 'courier-7',
        offeredAt: '2026-12-03T11:57:59.123Z',
      })
    })

    it('never reads offerExpiryEnabled (a late offer with a deadline is ended even when the switch is off)', async () => {
      const offeredAt = new Date('2026-12-03T11:57:00.000Z')
      mockConfigDomainService.instanceConfig.getOfferExpiryEnabled.mockResolvedValue(false)
      mockDeliveryRepository.findLateOffers.mockResolvedValueOnce([
        { id: 'del-late-switch-off', matchedCourierId: 'courier-9', offeredAt },
      ])

      await service.sweep(fixedNow)

      expect(mockConfigDomainService.instanceConfig.getOfferExpiryEnabled).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.handleOfferExpiryJob).toHaveBeenCalledWith({
        deliveryId: 'del-late-switch-off',
        courierId: 'courier-9',
        offeredAt: offeredAt.toISOString(),
      })
    })

    it('still runs Part 1 during a dispatch stop while skipping Part 2', async () => {
      const offeredAt = new Date('2026-12-03T11:56:00.000Z')
      mockDispatchStopRepository.findOn.mockResolvedValueOnce({ id: 'stop-1' })
      mockDeliveryRepository.findLateOffers.mockResolvedValueOnce([
        { id: 'del-late-during-stop', matchedCourierId: 'courier-3', offeredAt },
      ])
      mockDeliveryRepository.findWaitingForCourier.mockResolvedValueOnce([
        { id: 'del-waiting-during-stop', createdAt: new Date(fixedNow.getTime() - 300_000) },
      ])

      await service.sweep(fixedNow)

      // Part 1 still ended the late offer during the dispatch stop.
      expect(mockDeliveryEventService.handleOfferExpiryJob).toHaveBeenCalledWith({
        deliveryId: 'del-late-during-stop',
        courierId: 'courier-3',
        offeredAt: offeredAt.toISOString(),
      })
      // Part 2 offered nothing.
      expect(mockDeliveryEventService.offerOrWait).not.toHaveBeenCalled()
    })

    it('continues ending remaining late offers when one handleOfferExpiryJob throws', async () => {
      const offeredAt1 = new Date('2026-12-03T11:55:00.000Z')
      const offeredAt2 = new Date('2026-12-03T11:56:00.000Z')
      mockDeliveryRepository.findLateOffers.mockResolvedValueOnce([
        { id: 'del-bad', matchedCourierId: 'courier-1', offeredAt: offeredAt1 },
        { id: 'del-good', matchedCourierId: 'courier-2', offeredAt: offeredAt2 },
      ])
      mockDeliveryEventService.handleOfferExpiryJob
        .mockRejectedValueOnce(new Error('DB transient error'))
        .mockResolvedValueOnce(undefined)

      await expect(service.sweep(fixedNow)).resolves.toBeUndefined()

      expect(mockDeliveryEventService.handleOfferExpiryJob).toHaveBeenCalledTimes(2)
      expect(mockDeliveryEventService.handleOfferExpiryJob).toHaveBeenNthCalledWith(2, {
        deliveryId: 'del-good',
        courierId: 'courier-2',
        offeredAt: offeredAt2.toISOString(),
      })
      expect(loggerErrorSpy).toHaveBeenCalledWith(expect.stringContaining('del-bad'))
    })

    it('catches a findLateOffers read error and still proceeds to Part 2', async () => {
      mockDeliveryRepository.findLateOffers.mockRejectedValueOnce(new Error('Postgres read error'))
      mockDeliveryRepository.findWaitingForCourier.mockResolvedValueOnce([
        { id: 'del-wait-ok', createdAt: new Date(fixedNow.getTime() - (2 * retrySeconds + 1) * 1000) },
      ])

      await expect(service.sweep(fixedNow)).resolves.toBeUndefined()

      expect(mockDeliveryEventService.handleOfferExpiryJob).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.offerOrWait).toHaveBeenCalledWith('del-wait-ok')
    })
  })

  describe('Part 2: offerOrdersWithoutTimer (AC-4, AC-7, AC-8)', () => {
    it('offers a waiting order quiet for 2R + 1 s with no retry job, using newest event createdAt from repository', async () => {
      // Order was created long ago; its newest event createdAt is 2R + 1 s (61 s) ago.
      const createdAt = new Date(fixedNow.getTime() - 600_000)
      const newestEventAt = new Date(fixedNow.getTime() - (2 * retrySeconds + 1) * 1000)
      mockDeliveryRepository.findWaitingForCourier.mockResolvedValueOnce([{ id: 'del-quiet-61s', createdAt }])
      mockDeliveryEventRepository.findNewestCreatedAtByDelivery.mockResolvedValueOnce(
        new Map([['del-quiet-61s', newestEventAt]])
      )
      mockBullMQService.findPendingJobIds.mockResolvedValueOnce([])

      await service.sweep(fixedNow)

      expect(mockDeliveryEventRepository.findNewestCreatedAtByDelivery).toHaveBeenCalledWith(['del-quiet-61s'])
      expect(mockDeliveryEventService.offerOrWait).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventService.offerOrWait).toHaveBeenCalledWith('del-quiet-61s')
    })

    it('falls back to delivery.createdAt when a waiting order has no entry in findNewestCreatedAtByDelivery', async () => {
      const createdAt = new Date(fixedNow.getTime() - (2 * retrySeconds + 5) * 1000)
      mockDeliveryRepository.findWaitingForCourier.mockResolvedValueOnce([{ id: 'del-no-events', createdAt }])
      mockDeliveryEventRepository.findNewestCreatedAtByDelivery.mockResolvedValueOnce(new Map())
      mockBullMQService.findPendingJobIds.mockResolvedValueOnce([])

      await service.sweep(fixedNow)

      expect(mockDeliveryEventService.offerOrWait).toHaveBeenCalledWith('del-no-events')
    })

    it('skips a waiting order quiet for 2R - 1 s (and one quiet for exactly 2R)', async () => {
      const createdAt = new Date(fixedNow.getTime() - 600_000)
      const at59s = new Date(fixedNow.getTime() - (2 * retrySeconds - 1) * 1000)
      const atExact60s = new Date(fixedNow.getTime() - 2 * retrySeconds * 1000)
      mockDeliveryRepository.findWaitingForCourier.mockResolvedValueOnce([
        { id: 'del-59s', createdAt },
        { id: 'del-60s', createdAt },
      ])
      mockDeliveryEventRepository.findNewestCreatedAtByDelivery.mockResolvedValueOnce(
        new Map([
          ['del-59s', at59s],
          ['del-60s', atExact60s],
        ])
      )

      await service.sweep(fixedNow)

      expect(mockDeliveryEventService.offerOrWait).not.toHaveBeenCalled()
      // No quiet candidates, so queue read is unnecessary.
      expect(mockBullMQService.findPendingJobIds).not.toHaveBeenCalled()
    })

    it.each(['delayed', 'waiting', 'active', 'prioritized'] as const)(
      'skips a quiet waiting order when its retry job is in the "%s" queue list (real BullMQService)',
      async (listName) => {
        // Real BullMQService over a fake Queue that returns the retry job id ONLY if `listName` is requested
        // across the full range (0 to -1).
        const fakeQueue = {
          getRanges: jest.fn(async (types: string[], start: number, end: number) => {
            if (types.includes(listName) && start === 0 && end === -1) {
              return [`${noCourierRetryJobIdPrefix('del-has-job')}1700000000000`]
            }
            return []
          }),
          add: jest.fn(),
        }
        const realBullMQ = new BullMQService(fakeQueue as unknown as Queue)
        const sweepWithRealQueue = buildService(realBullMQ)

        const quietAt = new Date(fixedNow.getTime() - (2 * retrySeconds + 10) * 1000)
        mockDeliveryRepository.findWaitingForCourier.mockResolvedValueOnce([
          { id: 'del-has-job', createdAt: quietAt },
          { id: 'del-no-job', createdAt: quietAt },
        ])
        mockDeliveryEventRepository.findNewestCreatedAtByDelivery.mockResolvedValueOnce(
          new Map([
            ['del-has-job', quietAt],
            ['del-no-job', quietAt],
          ])
        )

        await sweepWithRealQueue.sweep(fixedNow)

        expect(fakeQueue.getRanges).toHaveBeenCalledWith(['delayed', 'waiting', 'active', 'prioritized'], 0, -1)
        expect(mockDeliveryEventService.offerOrWait).toHaveBeenCalledTimes(1)
        expect(mockDeliveryEventService.offerOrWait).toHaveBeenCalledWith('del-no-job')
      }
    )

    it('matches retry job ids by full prefix with trailing dash so del-10 does not hide del-1', async () => {
      const quietAt = new Date(fixedNow.getTime() - (2 * retrySeconds + 10) * 1000)
      mockDeliveryRepository.findWaitingForCourier.mockResolvedValueOnce([
        { id: 'del-1', createdAt: quietAt },
        { id: 'del-10', createdAt: quietAt },
      ])
      mockDeliveryEventRepository.findNewestCreatedAtByDelivery.mockResolvedValueOnce(
        new Map([
          ['del-1', quietAt],
          ['del-10', quietAt],
        ])
      )
      mockBullMQService.findPendingJobIds.mockResolvedValueOnce(['no-courier-retry-del-10-1700000000000'])

      await service.sweep(fixedNow)

      expect(mockDeliveryEventService.offerOrWait).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventService.offerOrWait).toHaveBeenCalledWith('del-1')
    })

    it('offers nothing during a dispatch stop', async () => {
      mockDispatchStopRepository.findOn.mockResolvedValueOnce({ id: 'stop-heat' })
      mockDeliveryRepository.findWaitingForCourier.mockResolvedValueOnce([
        { id: 'del-quiet', createdAt: new Date(fixedNow.getTime() - 300_000) },
      ])

      await service.sweep(fixedNow)

      expect(mockDispatchStopRepository.findOn).toHaveBeenCalledWith(fixedNow)
      expect(mockDeliveryRepository.findWaitingForCourier).not.toHaveBeenCalled()
      expect(mockBullMQService.findPendingJobIds).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.offerOrWait).not.toHaveBeenCalled()
    })

    it('offers nothing when findPendingJobIds throws (unknown counts as pending)', async () => {
      const quietAt = new Date(fixedNow.getTime() - (2 * retrySeconds + 10) * 1000)
      mockDeliveryRepository.findWaitingForCourier.mockResolvedValueOnce([{ id: 'del-1', createdAt: quietAt }])
      mockDeliveryEventRepository.findNewestCreatedAtByDelivery.mockResolvedValueOnce(new Map([['del-1', quietAt]]))
      mockBullMQService.findPendingJobIds.mockRejectedValueOnce(new Error('Command timed out'))

      await expect(service.sweep(fixedNow)).resolves.toBeUndefined()

      expect(mockDeliveryEventService.offerOrWait).not.toHaveBeenCalled()
      expect(loggerErrorSpy).toHaveBeenCalledWith(expect.stringContaining('could not read the queue'))
    })

    it('caps at 50 waiting orders per run, offering the quietest (oldest event) first', async () => {
      // Build 65 quiet orders in scrambled order so the sort by oldest event createdAt is exercised.
      const total = 65
      const waiting: Array<{ id: string; createdAt: Date }> = []
      const newestMap = new Map<string, Date>()
      for (let i = 0; i < total; i++) {
        // Scramble indices: higher `rank` means older (quieter).
        const rank = (i * 17) % total
        const id = `del-rank-${String(rank).padStart(2, '0')}`
        // rank 0 is quietest (oldest timestamp), rank 64 is least quiet (still > 2R = 60s old).
        const eventAt = new Date(fixedNow.getTime() - (2 * retrySeconds + 1000 - rank * 10) * 1000)
        waiting.push({ id, createdAt: new Date(fixedNow.getTime() - 3_600_000) })
        newestMap.set(id, eventAt)
      }

      mockDeliveryRepository.findWaitingForCourier.mockResolvedValueOnce(waiting)
      mockDeliveryEventRepository.findNewestCreatedAtByDelivery.mockResolvedValueOnce(newestMap)
      mockBullMQService.findPendingJobIds.mockResolvedValueOnce([])

      await service.sweep(fixedNow)

      expect(mockDeliveryEventService.offerOrWait).toHaveBeenCalledTimes(50)
      const offeredIds = mockDeliveryEventService.offerOrWait.mock.calls.map((call) => call[0])
      const expectedFirst50 = Array.from({ length: 50 }, (_, idx) => `del-rank-${String(idx).padStart(2, '0')}`)
      expect(offeredIds).toEqual(expectedFirst50)
    })

    it('continues offering remaining waiting orders when one offerOrWait throws', async () => {
      const t1 = new Date(fixedNow.getTime() - 300_000)
      const t2 = new Date(fixedNow.getTime() - 200_000)
      mockDeliveryRepository.findWaitingForCourier.mockResolvedValueOnce([
        { id: 'del-fail', createdAt: t1 },
        { id: 'del-ok', createdAt: t2 },
      ])
      mockDeliveryEventRepository.findNewestCreatedAtByDelivery.mockResolvedValueOnce(
        new Map([
          ['del-fail', t1],
          ['del-ok', t2],
        ])
      )
      mockDeliveryEventService.offerOrWait
        .mockRejectedValueOnce(new Error('Matcher DB timeout'))
        .mockResolvedValueOnce(undefined)

      await expect(service.sweep(fixedNow)).resolves.toBeUndefined()

      expect(mockDeliveryEventService.offerOrWait).toHaveBeenCalledTimes(2)
      expect(mockDeliveryEventService.offerOrWait).toHaveBeenNthCalledWith(1, 'del-fail')
      expect(mockDeliveryEventService.offerOrWait).toHaveBeenNthCalledWith(2, 'del-ok')
      expect(loggerErrorSpy).toHaveBeenCalledWith(expect.stringContaining('del-fail'))
    })
  })

  describe('Logging and no new event type (AC-7)', () => {
    it('logs one summary line per run with both candidate counts and writes no events directly', async () => {
      const offeredAt = new Date('2026-12-03T11:57:00.000Z')
      const quietAt = new Date(fixedNow.getTime() - 180_000)
      mockDeliveryRepository.findLateOffers.mockResolvedValueOnce([
        { id: 'del-late-1', matchedCourierId: 'courier-1', offeredAt },
        { id: 'del-late-2', matchedCourierId: 'courier-2', offeredAt },
      ])
      mockDeliveryRepository.findWaitingForCourier.mockResolvedValueOnce([{ id: 'del-wait-1', createdAt: quietAt }])
      mockDeliveryEventRepository.findNewestCreatedAtByDelivery.mockResolvedValueOnce(
        new Map([['del-wait-1', quietAt]])
      )

      await service.sweep(fixedNow)

      expect(loggerLogSpy).toHaveBeenCalledTimes(1)
      expect(loggerLogSpy).toHaveBeenCalledWith('Waiting order sweep: late offers 2, orders with no retry timer 1')

      // AC-7: sweep only calls handleOfferExpiryJob and offerOrWait — never writes a DeliveryEvent on its own.
      expect(mockDeliveryEventService.handleOfferExpiryJob).toHaveBeenCalledTimes(2)
      expect(mockDeliveryEventService.offerOrWait).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventService.processDeliveryEvent).not.toHaveBeenCalled()
      expect(mockDeliveryEventRepository.create).not.toHaveBeenCalled()
    })
  })
})
