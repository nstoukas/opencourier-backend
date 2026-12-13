import { Logger } from '@nestjs/common'
import { MODULE_METADATA } from '@nestjs/common/constants'
import { DispatchStop, EnumDispatchStopReason, EnumEventActor } from '@prisma/types'
import { DISPATCH_STOP_NOTICE_WAIT_MS } from 'src/constants'
import { stoppedSentence } from 'src/domains/dispatch-stop/dispatch-stop-time'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { OfferPushService } from 'src/services/pushNotification/offer-push.service'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { DispatchStopNoticeMessage } from 'src/shared-types/notification'
import { DispatchStopModule } from './dispatch-stop.module'
import { DispatchStopNoticeService } from './dispatch-stop-notice.service'
import { DispatchStopService } from './dispatch-stop.service'

describe('DispatchStopNoticeService (Scope row 207, follow up of Spec 0014)', () => {
  let service: DispatchStopNoticeService
  let mockCourierRepository: { findOnlineForNotice: jest.Mock }
  let mockWebsocketDispatcher: { sendDispatchStopNotice: jest.Mock }
  let mockOfferPushService: { sendDispatchStopNotice: jest.Mock }

  const now = new Date('2026-07-15T09:00:00.000Z') // 12:00 Athens time
  const adminUserId = 'secret-admin-creator-99'
  const enderAdminUserId = 'secret-admin-ender-88'

  const onlineRiders = [
    { id: 'courier-online-1', userId: 'user-online-1' },
    { id: 'courier-last-call-2', userId: 'user-last-call-2' },
  ]

  function makeStop(overrides: Partial<DispatchStop> = {}): DispatchStop {
    return {
      id: 'stop-207-1',
      reason: EnumDispatchStopReason.HEAT,
      reasonText: null,
      startsAt: now,
      endsAt: new Date('2026-07-15T14:00:00.000Z'), // 17:00 Athens time
      startedAt: null,
      endedAt: null,
      cancelledAt: null,
      createdByUserId: adminUserId,
      createdAt: now,
      endedByUserId: null,
      cancelledByUserId: null,
      endWorkDoneAt: null,
      ...overrides,
    }
  }

  beforeEach(() => {
    mockCourierRepository = {
      findOnlineForNotice: jest.fn().mockResolvedValue(onlineRiders),
    }
    mockWebsocketDispatcher = {
      sendDispatchStopNotice: jest.fn().mockResolvedValue(undefined),
    }
    mockOfferPushService = {
      sendDispatchStopNotice: jest.fn().mockResolvedValue(undefined),
    }

    service = new DispatchStopNoticeService(
      mockCourierRepository as unknown as CourierRepository,
      mockWebsocketDispatcher as unknown as WebsocketDispatcher,
      mockOfferPushService as unknown as OfferPushService
    )
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('STOPPED notice (Clauses 1, 3, 5)', () => {
    test('sends STOPPED notice to every Online rider through both live connection and push, returning rider count', async () => {
      const stop = makeStop()

      const count = await service.stopped(stop, now)

      expect(count).toBe(2)
      expect(mockCourierRepository.findOnlineForNotice).toHaveBeenCalledTimes(1)

      const expectedSentence = stoppedSentence('RIDER', stop, now)
      const expectedMessage: DispatchStopNoticeMessage = {
        kind: 'STOPPED',
        stopId: stop.id,
        message: expectedSentence.message,
        messageCode: expectedSentence.code,
        messageParams: expectedSentence.params,
        sentAt: now.toISOString(),
      }

      // Live connection gets each rider's userId; push gets each rider's courier id
      expect(mockWebsocketDispatcher.sendDispatchStopNotice).toHaveBeenCalledTimes(2)
      expect(mockWebsocketDispatcher.sendDispatchStopNotice).toHaveBeenCalledWith('user-online-1', expectedMessage)
      expect(mockWebsocketDispatcher.sendDispatchStopNotice).toHaveBeenCalledWith('user-last-call-2', expectedMessage)

      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledTimes(2)
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledWith('courier-online-1', expectedMessage)
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledWith('courier-last-call-2', expectedMessage)
    })

    test.each([
      {
        label: 'timed HEAT stop',
        overrides: { reason: EnumDispatchStopReason.HEAT, endsAt: new Date('2026-07-15T14:00:00.000Z') },
        expectedCode: 'DISPATCH_STOPPED_RIDER',
        expectedMessage: 'Dispatch is stopped until 17:00 (heat).',
      },
      {
        label: 'open-ended STORM stop (until co-op restarts)',
        overrides: { reason: EnumDispatchStopReason.STORM, endsAt: null },
        expectedCode: 'DISPATCH_STOPPED_RIDER_OPEN',
        expectedMessage: 'Dispatch is stopped until the co-op restarts it (storm).',
      },
      {
        label: 'open-ended OTHER stop',
        overrides: { reason: EnumDispatchStopReason.OTHER, endsAt: null },
        expectedCode: 'DISPATCH_STOPPED_RIDER_OPEN',
        expectedMessage: 'Dispatch is stopped until the co-op restarts it (other reasons).',
      },
    ])(
      'carries the rider coded sentence in both languages and never leaks who created or ended the stop ($label)',
      async ({ overrides, expectedCode, expectedMessage }) => {
        const stop = makeStop({
          ...overrides,
          createdByUserId: adminUserId,
          endedByUserId: enderAdminUserId,
          cancelledByUserId: 'secret-canceller-77',
        })

        await service.stopped(stop, now)

        const sentMessage: DispatchStopNoticeMessage = mockWebsocketDispatcher.sendDispatchStopNotice.mock.calls[0][1]
        const sentence = stoppedSentence('RIDER', stop, now)

        expect(sentMessage.message).toBe(expectedMessage)
        expect(sentMessage.message).toBe(sentence.message)
        expect(sentMessage.messageCode).toBe(expectedCode)
        expect(sentMessage.messageCode).toBe(sentence.code)
        expect(sentMessage.messageParams).toEqual(sentence.params)

        // Both English and Greek translation tables must contain the code so the mobile app can render both languages
        expect((en.server.notice as Record<string, string>)[sentMessage.messageCode!]).toBeTruthy()
        expect((el.server.notice as Record<string, string>)[sentMessage.messageCode!]).toBeTruthy()

        // Privacy (Spec 0014 AC-10 & Row 207): only notice fields, never who created/ended/cancelled the stop
        expect(Object.keys(sentMessage).sort()).toEqual([
          'kind',
          'message',
          'messageCode',
          'messageParams',
          'sentAt',
          'stopId',
        ])
        const serialized = JSON.stringify(sentMessage)
        expect(serialized).not.toContain(adminUserId)
        expect(serialized).not.toContain(enderAdminUserId)
        expect(serialized).not.toContain('secret-canceller-77')
        expect(serialized).not.toContain('createdByUserId')
        expect(serialized).not.toContain('endedByUserId')
      }
    )

    test('STOPPED notice sentence matches GET courier/v1/dispatch-state current view field for field', async () => {
      const stop = makeStop({ reason: EnumDispatchStopReason.STORM, endsAt: new Date('2026-07-15T15:30:00.000Z') })

      // Build a DispatchStopService to compute the exact same `state('courier', now)` response the controller returns
      const dispatchStopService = new DispatchStopService(
        {
          findOn: jest.fn().mockResolvedValue(stop),
          findScheduled: jest.fn().mockResolvedValue([]),
        } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { registerTaskHandler: jest.fn() } as any,
        service
      )

      const courierState = await dispatchStopService.state('courier', now)
      await service.stopped(stop, now)

      const sentMessage: DispatchStopNoticeMessage = mockWebsocketDispatcher.sendDispatchStopNotice.mock.calls[0][1]
      expect(courierState.current).not.toBeNull()
      expect(sentMessage.message).toBe(courierState.current!.message)
      expect(sentMessage.messageCode).toBe(courierState.current!.messageCode)
      expect(sentMessage.messageParams).toEqual(courierState.current!.messageParams)
    })
  })

  describe('RESTARTED notice (Clauses 2, 5)', () => {
    test('sends RESTARTED notice with no sentence (null message/code, empty params) to every Online rider via both channels', async () => {
      const endedStop = makeStop({
        startedAt: now,
        endedAt: new Date('2026-07-15T11:00:00.000Z'),
        endedByUserId: enderAdminUserId,
      })
      const restartTime = new Date('2026-07-15T11:00:00.000Z')

      const count = await service.restarted(endedStop, restartTime)

      expect(count).toBe(2)

      const expectedMessage: DispatchStopNoticeMessage = {
        kind: 'RESTARTED',
        stopId: endedStop.id,
        message: null,
        messageCode: null,
        messageParams: {},
        sentAt: restartTime.toISOString(),
      }

      expect(mockWebsocketDispatcher.sendDispatchStopNotice).toHaveBeenCalledTimes(2)
      expect(mockWebsocketDispatcher.sendDispatchStopNotice).toHaveBeenCalledWith('user-online-1', expectedMessage)
      expect(mockWebsocketDispatcher.sendDispatchStopNotice).toHaveBeenCalledWith('user-last-call-2', expectedMessage)

      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledTimes(2)
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledWith('courier-online-1', expectedMessage)
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledWith('courier-last-call-2', expectedMessage)

      // Never carries who created or ended the stop
      const serialized = JSON.stringify(expectedMessage)
      expect(serialized).not.toContain(adminUserId)
      expect(serialized).not.toContain(enderAdminUserId)
      expect(Object.keys(expectedMessage).sort()).toEqual([
        'kind',
        'message',
        'messageCode',
        'messageParams',
        'sentAt',
        'stopId',
      ])
    })
  })

  describe('No Online riders (Clause 3)', () => {
    test('sends nothing and returns 0 when no Online or Last call riders exist', async () => {
      mockCourierRepository.findOnlineForNotice.mockResolvedValue([])

      const stoppedCount = await service.stopped(makeStop(), now)
      const restartedCount = await service.restarted(makeStop(), now)

      expect(stoppedCount).toBe(0)
      expect(restartedCount).toBe(0)
      expect(mockWebsocketDispatcher.sendDispatchStopNotice).not.toHaveBeenCalled()
      expect(mockOfferPushService.sendDispatchStopNotice).not.toHaveBeenCalled()
    })
  })

  describe('Failure isolation, immutability, and log privacy (Clause 4)', () => {
    test('returns 0 and never throws when courierRepository.findOnlineForNotice rejects', async () => {
      mockCourierRepository.findOnlineForNotice.mockRejectedValue(new Error('DB connection lost'))
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await expect(service.stopped(makeStop(), now)).resolves.toBe(0)
      await expect(service.restarted(makeStop(), now)).resolves.toBe(0)

      expect(mockWebsocketDispatcher.sendDispatchStopNotice).not.toHaveBeenCalled()
      expect(mockOfferPushService.sendDispatchStopNotice).not.toHaveBeenCalled()
      expect(errorSpy).toHaveBeenCalledTimes(2)
    })

    test('one rider failing on live send (rejection or sync throw) does not stop other riders or push', async () => {
      const threeRiders = [
        { id: 'c-1', userId: 'u-1' },
        { id: 'c-2', userId: 'u-2' },
        { id: 'c-3', userId: 'u-3' },
      ]
      mockCourierRepository.findOnlineForNotice.mockResolvedValue(threeRiders)
      // Rider 1 rejects asynchronously, rider 2 throws synchronously, rider 3 succeeds
      mockWebsocketDispatcher.sendDispatchStopNotice.mockImplementation((userId: string) => {
        if (userId === 'u-1') return Promise.reject(new Error('socket rejected'))
        if (userId === 'u-2') throw new Error('socket sync throw')
        return Promise.resolve()
      })
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)

      const count = await service.stopped(makeStop(), now)

      expect(count).toBe(3)
      // All three riders were attempted on both live connection and push
      expect(mockWebsocketDispatcher.sendDispatchStopNotice).toHaveBeenCalledTimes(3)
      expect(mockWebsocketDispatcher.sendDispatchStopNotice).toHaveBeenCalledWith('u-3', expect.any(Object))
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledTimes(3)
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledWith('c-1', expect.any(Object))
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledWith('c-2', expect.any(Object))
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledWith('c-3', expect.any(Object))
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('2 dispatch stop notice sends failed'))
    })

    test('one rider failing on push does not stop other riders or live connection', async () => {
      mockOfferPushService.sendDispatchStopNotice.mockImplementation((courierId: string) => {
        if (courierId === 'courier-online-1') return Promise.reject(new Error('FCM failure'))
        return Promise.resolve()
      })
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)

      const count = await service.restarted(makeStop(), now)

      expect(count).toBe(2)
      expect(mockWebsocketDispatcher.sendDispatchStopNotice).toHaveBeenCalledTimes(2)
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledTimes(2)
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledWith(
        'courier-last-call-2',
        expect.any(Object)
      )
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('1 dispatch stop notice sends failed'))
    })

    test('does not mutate the DispatchStop object passed to stopped or restarted', async () => {
      const stop = makeStop()
      const snapshot = { ...stop }

      await service.stopped(stop, now)
      await service.restarted(stop, now)

      expect(stop).toEqual(snapshot)
    })

    test('logs stop id, kind, and rider count only — never rider ids, user ids, or admin ids', async () => {
      const logged: string[] = []
      for (const method of ['log', 'warn', 'error'] as const) {
        jest.spyOn(Logger.prototype, method).mockImplementation((...args: unknown[]) => {
          logged.push(args.map((a) => String(a)).join(' '))
        })
      }

      await service.stopped(makeStop(), now)

      const allLogs = logged.join('\n')
      expect(allLogs).toContain('stop-207-1')
      expect(allLogs).toContain('STOPPED')
      expect(allLogs).toContain('2 Online riders')
      expect(allLogs).not.toContain('courier-online-1')
      expect(allLogs).not.toContain('user-online-1')
      expect(allLogs).not.toContain('courier-last-call-2')
      expect(allLogs).not.toContain('user-last-call-2')
      expect(allLogs).not.toContain(adminUserId)
    })
  })

  describe('Bounded send wait (Row 207 review fix 2, fake timers)', () => {
    // Installed Jest (29) has advanceTimersByTimeAsync to move fake timers and flush awaiting promises,
    // while @types/jest (26) does not declare it yet, so we access it through a small typed view.
    const advanceTimersByTimeAsync = (ms: number) =>
      (jest as unknown as { advanceTimersByTimeAsync(ms: number): Promise<void> }).advanceTimersByTimeAsync(ms)

    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    test('hung push send: stopped() resolves with the rider count at DISPATCH_STOP_NOTICE_WAIT_MS and logs a warning naming the stop id', async () => {
      // Simulate a hung FCM call that never resolves or rejects.
      mockOfferPushService.sendDispatchStopNotice.mockImplementation(() => new Promise(() => {}))
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)

      let settled = false
      let resolvedCount: number | undefined
      const done = service.stopped(makeStop({ id: 'stop-hung-push' }), now).then((count) => {
        settled = true
        resolvedCount = count
      })

      // One millisecond before the budget ends, stopped() is still waiting.
      await advanceTimersByTimeAsync(DISPATCH_STOP_NOTICE_WAIT_MS - 1)
      expect(settled).toBe(false)
      expect(warnSpy).not.toHaveBeenCalled()

      // Once DISPATCH_STOP_NOTICE_WAIT_MS passes, stopped() gives up waiting and resolves with the rider count.
      await advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
      expect(resolvedCount).toBe(2)
      await done

      expect(warnSpy).toHaveBeenCalledTimes(1)
      const warningText = String(warnSpy.mock.calls[0]?.[0])
      expect(warningText).toContain('stop-hung-push')
      expect(warningText).not.toContain('courier-online-1')
      expect(warningText).not.toContain('user-online-1')
      expect(jest.getTimerCount()).toBe(0)
    })

    test('hung live send: restarted() resolves with the rider count at DISPATCH_STOP_NOTICE_WAIT_MS and logs a warning naming the stop id', async () => {
      // Simulate a hung live socket/Ably publish that never settles.
      mockWebsocketDispatcher.sendDispatchStopNotice.mockImplementation(() => new Promise(() => {}))
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)

      let settled = false
      let resolvedCount: number | undefined
      const done = service.restarted(makeStop({ id: 'stop-hung-live', startedAt: now }), now).then((count) => {
        settled = true
        resolvedCount = count
      })

      await advanceTimersByTimeAsync(DISPATCH_STOP_NOTICE_WAIT_MS - 1)
      expect(settled).toBe(false)
      expect(warnSpy).not.toHaveBeenCalled()

      await advanceTimersByTimeAsync(1)
      expect(settled).toBe(true)
      expect(resolvedCount).toBe(2)
      await done

      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('stop-hung-live')
      expect(jest.getTimerCount()).toBe(0)
    })

    test('fast sends clear the wait timer immediately (no pending timer left and no timeout warning)', async () => {
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)

      const stoppedCount = await service.stopped(makeStop({ id: 'stop-fast-1' }), now)
      expect(stoppedCount).toBe(2)
      expect(jest.getTimerCount()).toBe(0)

      const restartedCount = await service.restarted(makeStop({ id: 'stop-fast-2', startedAt: now }), now)
      expect(restartedCount).toBe(2)
      expect(jest.getTimerCount()).toBe(0)

      expect(warnSpy).not.toHaveBeenCalled()
    })

    test('a hung send that rejects after the wait ran out logs its failure without becoming an unhandled rejection', async () => {
      const rejectLatePushes: Array<(err: Error) => void> = []
      mockOfferPushService.sendDispatchStopNotice.mockImplementation(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectLatePushes.push(reject)
          })
      )
      const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)

      let settled = false
      const done = service.stopped(makeStop({ id: 'stop-late-reject' }), now).then(() => {
        settled = true
      })

      await advanceTimersByTimeAsync(DISPATCH_STOP_NOTICE_WAIT_MS)
      expect(settled).toBe(true)
      await done
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('stop-late-reject'))

      // Now the hung pushes finally fail in the background: allSettled catches them and logs the failed count cleanly.
      for (const reject of rejectLatePushes) reject(new Error('late FCM timeout'))
      await Promise.resolve()
      await Promise.resolve()
      await Promise.resolve()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('2 dispatch stop notice sends failed'))
    })
  })

  describe('Wired with DispatchStopService: notice failures never break start or end work (Clauses 1, 2, 4)', () => {
    let dispatchStopService: DispatchStopService
    let mockDispatchStopRepository: any
    let mockDeliveryRepository: any
    let mockDeliveryEventService: any

    beforeEach(() => {
      mockDispatchStopRepository = {
        createIfNoOverlap: jest.fn(),
        findById: jest.fn(),
        endOrCancel: jest.fn(),
        findOn: jest.fn().mockResolvedValue(null),
        findScheduled: jest.fn().mockResolvedValue([]),
        findHistory: jest.fn().mockResolvedValue([]),
        findDueToStart: jest.fn().mockResolvedValue([]),
        findDueToEnd: jest.fn().mockResolvedValue([]),
        markStarted: jest.fn().mockResolvedValue(true),
        markEndWorkDone: jest.fn().mockResolvedValue(true),
      }
      mockDeliveryRepository = {
        findAllHeldBeforePickup: jest.fn().mockResolvedValue([]),
        findById: jest.fn(),
        countOpenOffersAndHeldBeforePickup: jest.fn().mockResolvedValue({ offersToEnd: 0, deliveriesToReturn: 0 }),
      }
      mockDeliveryEventService = {
        endAllOpenOffersForDispatchStop: jest.fn().mockResolvedValue(0),
        matchAllWaitingDeliveriesAfterStop: jest.fn().mockResolvedValue(undefined),
        returnToWaitingForDispatchStop: jest.fn().mockResolvedValue({ returned: false }),
      }

      dispatchStopService = new DispatchStopService(
        mockDispatchStopRepository,
        mockDeliveryRepository,
        mockDeliveryEventService,
        {
          instanceConfig: {
            getReassignmentPayoutPolicies: jest.fn().mockResolvedValue({ FULL_COMPENSATION: 100 }),
            getReassignmentPayoutDefaultPolicy: jest.fn().mockResolvedValue('FULL_COMPENSATION'),
          },
        } as any,
        { addRepeatableJob: jest.fn().mockResolvedValue(undefined) } as any,
        { registerTaskHandler: jest.fn() } as any,
        // Real DispatchStopNoticeService wired into DispatchStopService
        service
      )
    })

    test('stop now through create sends STOPPED to every Online rider on both channels and still marks startedAt even if notice fails', async () => {
      const stop = makeStop({ id: 'stop-wired-now' })
      mockDispatchStopRepository.createIfNoOverlap.mockResolvedValue(stop)
      mockDispatchStopRepository.findById.mockResolvedValue({ ...stop, startedAt: new Date() })

      // Happy path: both channels receive STOPPED for all Online riders
      await dispatchStopService.create({ reason: EnumDispatchStopReason.HEAT }, adminUserId)
      expect(mockWebsocketDispatcher.sendDispatchStopNotice).toHaveBeenCalledTimes(2)
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledTimes(2)
      expect(mockDispatchStopRepository.markStarted).toHaveBeenCalledWith('stop-wired-now', expect.any(Date))

      // Failure path: rider query throws, live throws, push rejects — start work still completes and marks startedAt
      jest.clearAllMocks()
      const failingStop = makeStop({ id: 'stop-wired-fail' })
      mockDispatchStopRepository.createIfNoOverlap.mockResolvedValue(failingStop)
      mockDispatchStopRepository.findById.mockResolvedValue({ ...failingStop, startedAt: new Date() })
      mockCourierRepository.findOnlineForNotice.mockRejectedValueOnce(new Error('DB timeout'))
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await expect(
        dispatchStopService.create({ reason: EnumDispatchStopReason.HEAT }, adminUserId)
      ).resolves.toMatchObject({ id: 'stop-wired-fail' })

      expect(mockDeliveryEventService.endAllOpenOffersForDispatchStop).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopRepository.markStarted).toHaveBeenCalledWith('stop-wired-fail', expect.any(Date))
    })

    test('scheduled start and end via tick send STOPPED and RESTARTED via both channels, and failing live/push never stops matching or marking', async () => {
      const dueStart = makeStop({ id: 'stop-tick-start', startedAt: null })
      const dueEnd = makeStop({
        id: 'stop-tick-end',
        startedAt: new Date('2026-07-15T06:00:00.000Z'),
        endsAt: new Date('2026-07-15T08:00:00.000Z'),
        endWorkDoneAt: null,
      })

      mockDispatchStopRepository.findDueToStart.mockResolvedValue([dueStart])
      mockDispatchStopRepository.findDueToEnd.mockResolvedValue([dueEnd])
      mockDispatchStopRepository.findOn.mockResolvedValue(null)

      // Both live send and push fail for every rider
      mockWebsocketDispatcher.sendDispatchStopNotice.mockImplementation(() => {
        throw new Error('live gateway down')
      })
      mockOfferPushService.sendDispatchStopNotice.mockRejectedValue(new Error('FCM down'))
      jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)

      await dispatchStopService.tick(now)

      // Both STOPPED and RESTARTED were attempted for all Online riders on both channels
      expect(mockWebsocketDispatcher.sendDispatchStopNotice).toHaveBeenCalledWith(
        'user-online-1',
        expect.objectContaining({ kind: 'STOPPED', stopId: 'stop-tick-start' })
      )
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledWith(
        'courier-last-call-2',
        expect.objectContaining({ kind: 'STOPPED', stopId: 'stop-tick-start' })
      )
      expect(mockWebsocketDispatcher.sendDispatchStopNotice).toHaveBeenCalledWith(
        'user-online-1',
        expect.objectContaining({ kind: 'RESTARTED', stopId: 'stop-tick-end' })
      )
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledWith(
        'courier-last-call-2',
        expect.objectContaining({ kind: 'RESTARTED', stopId: 'stop-tick-end' })
      )

      // Despite every send failing, start and end work still completed normally
      expect(mockDispatchStopRepository.markStarted).toHaveBeenCalledWith('stop-tick-start', expect.any(Date))
      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopRepository.markEndWorkDone).toHaveBeenCalledWith('stop-tick-end', expect.any(Date))
    })

    test('restart through endOrCancel sends RESTARTED via both channels and still matches & marks when rider query throws', async () => {
      const restartedStop = makeStop({
        id: 'stop-wired-restart',
        startedAt: new Date('2026-07-15T08:00:00.000Z'),
        endedAt: now,
        endedByUserId: enderAdminUserId,
      })
      mockDispatchStopRepository.findById
        .mockResolvedValueOnce(restartedStop)
        .mockResolvedValueOnce({ ...restartedStop, endWorkDoneAt: now })
      mockDispatchStopRepository.endOrCancel.mockResolvedValue(restartedStop)
      mockDispatchStopRepository.findOn.mockResolvedValue(null)
      mockCourierRepository.findOnlineForNotice.mockRejectedValueOnce(new Error('DB error'))
      jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined)

      await expect(dispatchStopService.endOrCancel('stop-wired-restart', enderAdminUserId)).resolves.toMatchObject({
        id: 'stop-wired-restart',
      })

      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopRepository.markEndWorkDone).toHaveBeenCalledWith('stop-wired-restart', expect.any(Date))
    })

    test('startWork writes nothing extra to DispatchStopRepository or DeliveryRepository beyond the stop work itself', async () => {
      const stop = makeStop({ id: 'stop-no-extra-writes' })

      await dispatchStopService.startWork(stop, EnumEventActor.ADMIN)

      // Only markStarted was written to DispatchStopRepository
      expect(mockDispatchStopRepository.markStarted).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopRepository.createIfNoOverlap).not.toHaveBeenCalled()
      expect(mockDispatchStopRepository.endOrCancel).not.toHaveBeenCalled()
      expect(mockDispatchStopRepository.markEndWorkDone).not.toHaveBeenCalled()
      // DeliveryRepository was only read (no writes)
      expect(mockDeliveryRepository.findAllHeldBeforePickup).toHaveBeenCalledTimes(1)
    })

    test('DispatchStopModule registers DispatchStopNoticeService as a provider', () => {
      const providers = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, DispatchStopModule) || []
      expect(providers).toContain(DispatchStopNoticeService)
      expect(providers).toContain(DispatchStopService)
    })

    describe('Hung push through DispatchStopService (Row 207 review fix 2, fake timers)', () => {
      const advanceTimersByTimeAsync = (ms: number) =>
        (jest as unknown as { advanceTimersByTimeAsync(ms: number): Promise<void> }).advanceTimersByTimeAsync(ms)

      beforeEach(() => {
        jest.useFakeTimers()
      })

      afterEach(() => {
        jest.useRealTimers()
      })

      test('startWork with a hung push still reaches markStarted after DISPATCH_STOP_NOTICE_WAIT_MS', async () => {
        mockOfferPushService.sendDispatchStopNotice.mockImplementation(() => new Promise(() => {}))
        const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)
        const stop = makeStop({ id: 'stop-wired-hung-start', startedAt: null })

        let settled = false
        const done = dispatchStopService.startWork(stop, EnumEventActor.ADMIN).then(() => {
          settled = true
        })

        // Sweep runs first, then startWork waits on the notice budget before marking started.
        await advanceTimersByTimeAsync(DISPATCH_STOP_NOTICE_WAIT_MS - 1)
        expect(settled).toBe(false)
        expect(mockDeliveryEventService.endAllOpenOffersForDispatchStop).toHaveBeenCalledTimes(1)
        expect(mockDispatchStopRepository.markStarted).not.toHaveBeenCalled()

        // Once DISPATCH_STOP_NOTICE_WAIT_MS elapses, startWork moves on and marks the stop started.
        await advanceTimersByTimeAsync(1)
        expect(settled).toBe(true)
        await done

        expect(mockDispatchStopRepository.markStarted).toHaveBeenCalledWith('stop-wired-hung-start', expect.any(Date))
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('stop-wired-hung-start'))
        expect(jest.getTimerCount()).toBe(0)
      })

      test('endWork with a hung push still reaches matchAllWaitingDeliveriesAfterStop and markEndWorkDone after DISPATCH_STOP_NOTICE_WAIT_MS', async () => {
        mockOfferPushService.sendDispatchStopNotice.mockImplementation(() => new Promise(() => {}))
        const warnSpy = jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined)
        const stop = makeStop({
          id: 'stop-wired-hung-end',
          startedAt: new Date('2026-07-15T08:00:00.000Z'),
          endedAt: now,
          endWorkDoneAt: null,
        })

        let settled = false
        const done = dispatchStopService.endWork(stop).then(() => {
          settled = true
        })

        // Before the wait budget runs out, matching has not started yet.
        await advanceTimersByTimeAsync(DISPATCH_STOP_NOTICE_WAIT_MS - 1)
        expect(settled).toBe(false)
        expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).not.toHaveBeenCalled()
        expect(mockDispatchStopRepository.markEndWorkDone).not.toHaveBeenCalled()

        // Once DISPATCH_STOP_NOTICE_WAIT_MS elapses, endWork proceeds to match waiting deliveries and mark done.
        await advanceTimersByTimeAsync(1)
        expect(settled).toBe(true)
        await done

        expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).toHaveBeenCalledTimes(1)
        expect(mockDispatchStopRepository.markEndWorkDone).toHaveBeenCalledWith('stop-wired-hung-end', expect.any(Date))
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('stop-wired-hung-end'))
        expect(jest.getTimerCount()).toBe(0)
      })
    })
  })

  // Row 263: the admin's written reason reaches riders on the stop notice, live and by push.
  describe('STOPPED notice with a written reason (Row 263)', () => {
    test('messageParams.reasonText and the message carry the words, to both the live connection and the push', async () => {
      const stop = makeStop({ reason: EnumDispatchStopReason.OTHER, reasonText: 'Road closed at the port' })

      await service.stopped(stop, now)

      const expected: DispatchStopNoticeMessage = {
        kind: 'STOPPED',
        stopId: stop.id,
        message: 'Dispatch is stopped until 17:00 (other reasons): Road closed at the port',
        messageCode: 'DISPATCH_STOPPED_RIDER',
        messageParams: {
          reason: EnumDispatchStopReason.OTHER,
          until: stop.endsAt!.toISOString(),
          reasonText: 'Road closed at the port',
        },
        sentAt: now.toISOString(),
      }
      expect(mockWebsocketDispatcher.sendDispatchStopNotice).toHaveBeenCalledWith('user-online-1', expected)
      expect(mockWebsocketDispatcher.sendDispatchStopNotice).toHaveBeenCalledWith('user-last-call-2', expected)
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledWith('courier-online-1', expected)
      expect(mockOfferPushService.sendDispatchStopNotice).toHaveBeenCalledWith('courier-last-call-2', expected)
    })

    test('the push data a phone receives (through the real OfferPushService) carries reasonText in messageParams', async () => {
      const sendData = jest.fn().mockResolvedValue({ deadTokens: [], failureCodes: [] })
      const realPush = new OfferPushService(
        { isEnabled: () => true, sendData } as any,
        { findTokensForCourier: jest.fn().mockResolvedValue(['token-1']), deleteByTokens: jest.fn() } as any,
        {} as any,
        {} as any,
        { registerTaskHandler: jest.fn() } as any,
        {} as any,
        {} as any
      )
      const noticeWithRealPush = new DispatchStopNoticeService(
        mockCourierRepository as unknown as CourierRepository,
        mockWebsocketDispatcher as unknown as WebsocketDispatcher,
        realPush
      )
      mockCourierRepository.findOnlineForNotice.mockResolvedValue([onlineRiders[0]])
      const stop = makeStop({ reason: EnumDispatchStopReason.STORM, endsAt: null, reasonText: 'Κλειστός δρόμος' })

      await noticeWithRealPush.stopped(stop, now)

      expect(sendData).toHaveBeenCalledTimes(1)
      const data = sendData.mock.calls[0][1] as Record<string, string>
      expect(data.messageCode).toBe('DISPATCH_STOPPED_RIDER_OPEN')
      expect(JSON.parse(data.messageParams as string)).toEqual({
        reason: EnumDispatchStopReason.STORM,
        reasonText: 'Κλειστός δρόμος',
      })
      expect(data.message).toBe('Dispatch is stopped until the co-op restarts it (storm): Κλειστός δρόμος')
    })

    test('a stop with no written reason sends the notice exactly as before (no reasonText key)', async () => {
      await service.stopped(makeStop({ reasonText: null }), now)

      const sent: DispatchStopNoticeMessage = mockWebsocketDispatcher.sendDispatchStopNotice.mock.calls[0][1]
      expect(sent.message).toBe('Dispatch is stopped until 17:00 (heat).')
      expect(sent.messageParams).not.toHaveProperty('reasonText')
    })
  })
})
