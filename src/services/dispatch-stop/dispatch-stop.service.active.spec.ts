import { ArgumentsHost, ConflictException, HttpException } from '@nestjs/common'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import {
  DispatchStop,
  EnumCourierCompensationReason,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumDispatchStopReason,
  EnumEventActor,
} from '@prisma/types'
import { DispatchStopService } from './dispatch-stop.service'
import { eventText } from 'src/domains/delivery-event/event-text'
import { BadRequestException, NotFoundException } from 'src/errors'
import { dayjs } from 'src/core/utils/time'
import { INSTANCE_TIMEZONE } from 'src/constants'

describe('DispatchStopService (Spec 0014, AC-1, AC-2, AC-3, AC-5, AC-10, AC-11)', () => {
  let service: DispatchStopService

  let mockDispatchStopRepository: any
  let mockDeliveryRepository: any
  let mockDeliveryEventService: any
  let mockCourierCompensationRepository: any
  let mockConfigDomainService: any
  let mockBullMQService: any
  let mockTaskBusService: any
  let mockDispatchStopNoticeService: any

  const adminUserId = 'admin-user-1'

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
      countOpenOffersAndHeldBeforePickup: jest.fn().mockResolvedValue({ offersToEnd: 1, deliveriesToReturn: 2 }),
    }

    mockDeliveryEventService = {
      endAllOpenOffersForDispatchStop: jest.fn().mockResolvedValue(1),
      matchAllWaitingDeliveriesAfterStop: jest.fn().mockResolvedValue(undefined),
      processDeliveryEvent: jest.fn().mockResolvedValue(undefined),
      returnToWaitingForDispatchStop: jest.fn().mockResolvedValue({
        returned: true,
        payoutFailed: false,
        totalCompensation: 800,
        currencyCode: 'EUR',
      }),
    }

    mockCourierCompensationRepository = {
      create: jest.fn().mockResolvedValue({ id: 'comp-1' }),
    }

    mockConfigDomainService = {
      instanceConfig: {
        getReassignmentPayoutPolicies: jest.fn().mockResolvedValue({
          FULL_COMPENSATION: 100,
          NO_COMPENSATION: 0,
        }),
        getReassignmentPayoutDefaultPolicy: jest.fn().mockResolvedValue('FULL_COMPENSATION'),
      },
    }

    mockBullMQService = {
      addRepeatableJob: jest.fn().mockResolvedValue(undefined),
    }

    // Row 207: the riders' notice; its own tests are elsewhere.
    mockDispatchStopNoticeService = {
      stopped: jest.fn().mockResolvedValue(0),
      restarted: jest.fn().mockResolvedValue(0),
    }
    mockTaskBusService = {
      registerTaskHandler: jest.fn(),
    }

    service = new DispatchStopService(
      mockDispatchStopRepository,
      mockDeliveryRepository,
      mockDeliveryEventService,
      mockConfigDomainService,
      mockBullMQService,
      mockTaskBusService,
      mockDispatchStopNoticeService
    )
  })

  describe('create (AC-1, AC-2)', () => {
    test('stop now (no startsOn) runs startWork inline with actor ADMIN before returning', async () => {
      const createdStop: DispatchStop = {
        id: 'stop-now-1',
        reason: EnumDispatchStopReason.HEAT,
        reasonText: null,
        startsAt: new Date(),
        endsAt: null,
        startedAt: null,
        endedAt: null,
        cancelledAt: null,
        createdByUserId: adminUserId,
        createdAt: new Date(),
        endedByUserId: null,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }
      mockDispatchStopRepository.createIfNoOverlap.mockResolvedValue(createdStop)
      mockDispatchStopRepository.findById.mockResolvedValue({ ...createdStop, startedAt: new Date() })

      const result = await service.create({ reason: EnumDispatchStopReason.HEAT }, adminUserId)

      expect(mockDispatchStopRepository.createIfNoOverlap).toHaveBeenCalledWith(
        expect.objectContaining({ reason: EnumDispatchStopReason.HEAT }),
        { stopNow: true }
      )
      // startWork ran inline!
      expect(mockDispatchStopRepository.markStarted).toHaveBeenCalledWith('stop-now-1', expect.any(Date))
      expect(mockDeliveryEventService.endAllOpenOffersForDispatchStop).toHaveBeenCalledWith(
        eventText('DISPATCH_STOP_OFFER_ENDED', { reason: EnumDispatchStopReason.HEAT })
      )
      expect(result.id).toBe('stop-now-1')
    })

    test('scheduled stop requires startsOn in the future and an endsOn', async () => {
      // Past startsOn
      await expect(
        service.create(
          {
            reason: EnumDispatchStopReason.STORM,
            startsOn: { date: '2020-01-01', time: '12:00' },
            endsOn: { date: '2020-01-01', time: '17:00' },
          },
          adminUserId
        )
      ).rejects.toThrow(new BadRequestException('A scheduled stop must start in the future.'))

      // Missing endsOn
      const futureDate = dayjs().add(2, 'day').format('YYYY-MM-DD')
      await expect(
        service.create(
          {
            reason: EnumDispatchStopReason.STORM,
            startsOn: { date: futureDate, time: '12:00' },
          },
          adminUserId
        )
      ).rejects.toThrow(new BadRequestException('A scheduled stop needs an end time.'))
    })

    test('refuses end before start', async () => {
      const futureDate = dayjs().add(2, 'day').format('YYYY-MM-DD')
      await expect(
        service.create(
          {
            reason: EnumDispatchStopReason.HEAT,
            startsOn: { date: futureDate, time: '15:00' },
            endsOn: { date: futureDate, time: '12:00' },
          },
          adminUserId
        )
      ).rejects.toThrow(
        new BadRequestException(
          'The end must come after the start. For a stop through midnight, set the end on the next day.'
        )
      )
    })

    test('refuses nonexistent Athens time with 400 naming start or end', async () => {
      // 2027-03-28 03:30 is the skipped spring forward hour
      await expect(
        service.create(
          {
            reason: EnumDispatchStopReason.HEAT,
            startsOn: { date: '2027-03-28', time: '03:30' },
            endsOn: { date: '2027-03-28', time: '05:00' },
          },
          adminUserId
        )
      ).rejects.toThrow(new BadRequestException('The start time does not exist in Athens time.'))

      const futureDate = dayjs().add(2, 'day').format('YYYY-MM-DD')
      await expect(
        service.create(
          {
            reason: EnumDispatchStopReason.HEAT,
            startsOn: { date: futureDate, time: '12:00' },
            endsOn: { date: '2027-03-28', time: '03:30' },
          },
          adminUserId
        )
      ).rejects.toThrow(new BadRequestException('The end time does not exist in Athens time.'))
    })

    test('stop now (no startsOn) calls createIfNoOverlap with { stopNow: true } and throws 409 naming restart when repository returns null (Decision 29.6)', async () => {
      mockDispatchStopRepository.createIfNoOverlap.mockResolvedValue(null)

      await expect(
        service.create({ reason: EnumDispatchStopReason.HEAT }, adminUserId)
      ).rejects.toThrow(new ConflictException('Dispatch is already stopped. Restart it first, or change that stop.'))

      expect(mockDispatchStopRepository.createIfNoOverlap).toHaveBeenCalledWith(
        expect.objectContaining({ reason: EnumDispatchStopReason.HEAT }),
        { stopNow: true }
      )
    })

    test('scheduled stop (with startsOn) calls createIfNoOverlap with { stopNow: false } and throws 409 naming time overlap when repository returns null (Decision 29.6)', async () => {
      mockDispatchStopRepository.createIfNoOverlap.mockResolvedValue(null)
      const futureDate = dayjs().add(2, 'day').format('YYYY-MM-DD')

      await expect(
        service.create(
          {
            reason: EnumDispatchStopReason.STORM,
            startsOn: { date: futureDate, time: '12:00' },
            endsOn: { date: futureDate, time: '17:00' },
          },
          adminUserId
        )
      ).rejects.toThrow(new ConflictException('Another dispatch stop already covers part of that time.'))

      expect(mockDispatchStopRepository.createIfNoOverlap).toHaveBeenCalledWith(
        expect.objectContaining({ reason: EnumDispatchStopReason.STORM }),
        { stopNow: false }
      )
    })

    test('scheduled stop does NOT run startWork inline', async () => {
      const futureDate = dayjs().add(2, 'day').format('YYYY-MM-DD')
      const scheduledStop: DispatchStop = {
        id: 'stop-sched-1',
        reason: EnumDispatchStopReason.STORM,
        reasonText: null,
        startsAt: new Date('2026-08-01T12:00:00Z'),
        endsAt: new Date('2026-08-01T17:00:00Z'),
        startedAt: null,
        endedAt: null,
        cancelledAt: null,
        createdByUserId: adminUserId,
        createdAt: new Date(),
        endedByUserId: null,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }
      mockDispatchStopRepository.createIfNoOverlap.mockResolvedValue(scheduledStop)
      mockDispatchStopRepository.findById.mockResolvedValue(scheduledStop)

      const result = await service.create(
        {
          reason: EnumDispatchStopReason.STORM,
          startsOn: { date: futureDate, time: '12:00' },
          endsOn: { date: futureDate, time: '17:00' },
        },
        adminUserId
      )

      expect(mockDispatchStopRepository.createIfNoOverlap).toHaveBeenCalledWith(
        expect.objectContaining({ reason: EnumDispatchStopReason.STORM }),
        { stopNow: false }
      )
      expect(mockDispatchStopRepository.markStarted).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.endAllOpenOffersForDispatchStop).not.toHaveBeenCalled()
      expect(result.id).toBe('stop-sched-1')
    })
  })

  // Row 387: what the admin's browser gets for each refusal: the service's own exception through the real filter.
  describe('row 387: every refusal of planning or ending a stop has a code', () => {
    async function answerOf(call: Promise<unknown>) {
      const refusal = await call.then(
        () => {
          throw new Error('expected a refusal')
        },
        (error: HttpException) => error
      )
      const json = jest.fn()
      const status = jest.fn().mockReturnValue({ json })
      const host = { getType: () => 'http', switchToHttp: () => ({ getResponse: () => ({ status }) }) }
      new HttpExceptionFilter().catch(refusal as HttpException, host as unknown as ArgumentsHost)
      return [status.mock.calls[0][0], json.mock.calls[0][0].code]
    }
    const later = () => dayjs().add(2, 'day').format('YYYY-MM-DD')
    const plan = (startsOn?: { date: string; time: string }, endsOn?: { date: string; time: string }) =>
      service.create({ reason: EnumDispatchStopReason.HEAT, startsOn, endsOn }, adminUserId)

    test.each([
      [400, 'DISPATCH_STOP_START_PAST', () => plan({ date: '2020-01-01', time: '12:00' }, { date: '2020-01-01', time: '17:00' })],
      [400, 'DISPATCH_STOP_NEEDS_END', () => plan({ date: later(), time: '12:00' })],
      [400, 'DISPATCH_STOP_END_NOT_AFTER_START', () => plan({ date: later(), time: '15:00' }, { date: later(), time: '12:00' })],
      [409, 'DISPATCH_STOP_OVERLAP', () => plan({ date: later(), time: '12:00' }, { date: later(), time: '17:00' })],
      [409, 'DISPATCH_STOP_ALREADY_ON', () => plan()],
      // 28 March 2027, 03:30, is inside the hour the clocks skip.
      [400, 'DISPATCH_STOP_START_NO_SUCH_TIME', () => plan({ date: '2027-03-28', time: '03:30' }, { date: '2027-03-28', time: '05:00' })],
      [400, 'DISPATCH_STOP_END_NO_SUCH_TIME', () => plan({ date: later(), time: '12:00' }, { date: '2027-03-28', time: '03:30' })],
    ])('%i %s', async (status, code, call) => {
      mockDispatchStopRepository.createIfNoOverlap.mockResolvedValue(null)
      await expect(answerOf(call())).resolves.toEqual([status, code])
    })

    test('409 DISPATCH_STOP_ALREADY_ENDED', async () => {
      mockDispatchStopRepository.findById.mockResolvedValue({ id: 'stop-1' })
      mockDispatchStopRepository.endOrCancel.mockResolvedValue(null)
      await expect(answerOf(service.endOrCancel('stop-1', adminUserId))).resolves.toEqual([
        409,
        'DISPATCH_STOP_ALREADY_ENDED',
      ])
    })
  })

  describe('endOrCancel (AC-2, AC-3)', () => {
    test('throws 404 NotFoundException when stop does not exist', async () => {
      mockDispatchStopRepository.findById.mockResolvedValue(null)

      await expect(service.endOrCancel('missing-id', adminUserId)).rejects.toThrow(
        new NotFoundException('Dispatch stop not found')
      )
    })

    test('throws 409 ConflictException when repository returns null (already ended or cancelled)', async () => {
      mockDispatchStopRepository.findById.mockResolvedValue({ id: 'stop-1' })
      mockDispatchStopRepository.endOrCancel.mockResolvedValue(null)

      await expect(service.endOrCancel('stop-1', adminUserId)).rejects.toThrow(
        new ConflictException('This dispatch stop has already ended or been cancelled.')
      )
    })

    test('a restart (stop has endedAt) runs endWork inline', async () => {
      const stoppedStop: DispatchStop = {
        id: 'stop-restarted',
        reason: EnumDispatchStopReason.HEAT,
        reasonText: null,
        startsAt: new Date(),
        endsAt: null,
        startedAt: new Date(),
        endedAt: new Date(),
        cancelledAt: null,
        createdByUserId: adminUserId,
        createdAt: new Date(),
        endedByUserId: adminUserId,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }
      mockDispatchStopRepository.findById
        .mockResolvedValueOnce({ id: 'stop-restarted' }) // initial check
        .mockResolvedValueOnce({ ...stoppedStop, endWorkDoneAt: new Date() }) // reload check
      mockDispatchStopRepository.endOrCancel.mockResolvedValue(stoppedStop)

      await service.endOrCancel('stop-restarted', adminUserId)

      // endWork ran inline!
      expect(mockDispatchStopRepository.markEndWorkDone).toHaveBeenCalledWith('stop-restarted', expect.any(Date))
      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).toHaveBeenCalled()
    })

    test('a cancel (stop has cancelledAt) does NOT run endWork', async () => {
      const cancelledStop: DispatchStop = {
        id: 'stop-cancelled',
        reason: EnumDispatchStopReason.HEAT,
        reasonText: null,
        startsAt: new Date('2026-08-01T12:00:00Z'),
        endsAt: new Date('2026-08-01T17:00:00Z'),
        startedAt: null,
        endedAt: null,
        cancelledAt: new Date(),
        createdByUserId: adminUserId,
        createdAt: new Date(),
        endedByUserId: null,
        cancelledByUserId: adminUserId,
        endWorkDoneAt: null,
      }
      mockDispatchStopRepository.findById
        .mockResolvedValueOnce({ id: 'stop-cancelled' })
        .mockResolvedValueOnce(cancelledStop)
      mockDispatchStopRepository.endOrCancel.mockResolvedValue(cancelledStop)

      await service.endOrCancel('stop-cancelled', adminUserId)

      expect(mockDispatchStopRepository.markEndWorkDone).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).not.toHaveBeenCalled()
    })
  })

  describe('startWork order, payout and idempotency (AC-5, AC-11, Decision 29.5)', () => {
    const testStop: DispatchStop = {
      id: 'stop-sw',
      reason: EnumDispatchStopReason.HEAT,
      reasonText: null,
      startsAt: new Date(),
      endsAt: null,
      startedAt: null,
      endedAt: null,
      cancelledAt: null,
      createdByUserId: adminUserId,
      createdAt: new Date(),
      endedByUserId: null,
      cancelledByUserId: null,
      endWorkDoneAt: null,
    }

    test('ends open offers FIRST, returns held deliveries, and only THEN marks startedAt (AC-11)', async () => {
      const executionOrder: string[] = []

      mockDeliveryEventService.endAllOpenOffersForDispatchStop.mockImplementation(async () => {
        executionOrder.push('endOffers')
        return 1
      })
      mockDeliveryRepository.findAllHeldBeforePickup.mockImplementation(async () => {
        executionOrder.push('readHeld')
        return [{ id: 'del-return-1', courierId: 'courier-dropped' }]
      })
      mockDeliveryEventService.returnToWaitingForDispatchStop.mockImplementation(async () => {
        executionOrder.push('returnDelivery')
        return { returned: true, payoutFailed: false, totalCompensation: 800, currencyCode: 'EUR' }
      })
      mockDispatchStopRepository.markStarted.mockImplementation(async () => {
        executionOrder.push('markStarted')
        return true
      })

      await service.startWork(testStop, EnumEventActor.ADMIN)

      // Work runs first and is marked AFTER, so crashes halfway can retry
      expect(executionOrder).toEqual(['endOffers', 'readHeld', 'returnDelivery', 'markStarted'])
      expect(mockDispatchStopRepository.markStarted).toHaveBeenCalledWith(testStop.id, expect.any(Date))
    })

    test('when start work throws halfway, startedAt is not marked so the next tick retries (AC-11)', async () => {
      mockDeliveryEventService.endAllOpenOffersForDispatchStop.mockResolvedValue(1)
      mockDeliveryRepository.findAllHeldBeforePickup.mockRejectedValue(new Error('DB failure halfway'))

      await expect(service.startWork(testStop, EnumEventActor.ADMIN)).rejects.toThrow('DB failure halfway')

      // startedAt is NOT marked if work failed halfway!
      expect(mockDispatchStopRepository.markStarted).not.toHaveBeenCalled()
    })

    test('a stop already started (startedAt set) does nothing (idempotent) (AC-11)', async () => {
      const alreadyStartedStop: DispatchStop = {
        ...testStop,
        startedAt: new Date(),
      }

      await service.startWork(alreadyStartedStop, EnumEventActor.ADMIN)

      expect(mockDeliveryEventService.endAllOpenOffersForDispatchStop).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.findAllHeldBeforePickup).not.toHaveBeenCalled()
      expect(mockDispatchStopRepository.markStarted).not.toHaveBeenCalled()
    })

    test('reads payout rules and passes them into returnToWaitingForDispatchStop so payout commits with the return (AC-5, spec 0068 AC-1)', async () => {
      mockDeliveryEventService.endAllOpenOffersForDispatchStop.mockResolvedValue(0)
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      const heldDelivery = {
        id: 'del-return-1',
        courierId: 'courier-dropped',
      }
      mockDeliveryRepository.findAllHeldBeforePickup.mockResolvedValue([heldDelivery])
      mockDeliveryEventService.returnToWaitingForDispatchStop.mockResolvedValue({
        returned: true,
        payoutFailed: false,
        totalCompensation: 800,
        currencyCode: 'EUR',
      })

      await service.startWork(testStop, EnumEventActor.ADMIN)

      expect(mockConfigDomainService.instanceConfig.getReassignmentPayoutPolicies).toHaveBeenCalledTimes(1)
      expect(mockConfigDomainService.instanceConfig.getReassignmentPayoutDefaultPolicy).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventService.returnToWaitingForDispatchStop).toHaveBeenCalledWith(
        'del-return-1',
        'courier-dropped',
        EnumEventActor.ADMIN,
        eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.HEAT }),
        {
          menu: { FULL_COMPENSATION: 100, NO_COMPENSATION: 0 },
          defaultPolicy: 'FULL_COMPENSATION',
          message: 'Dispatch stopped (heat): delivery returned to waiting',
        }
      )
      expect(errorSpy).not.toHaveBeenCalled()
    })

    test('when return was refused (e.g. pickup won race and returned is false), does not count it as returned or log payout failure (AC-5)', async () => {
      mockDeliveryEventService.endAllOpenOffersForDispatchStop.mockResolvedValue(0)
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})
      const logSpy = jest.spyOn((service as any).logger, 'log').mockImplementation(() => {})

      mockDeliveryRepository.findAllHeldBeforePickup.mockResolvedValue([
        { id: 'del-pickup-won', courierId: 'courier-1' },
      ])
      mockDeliveryEventService.returnToWaitingForDispatchStop.mockResolvedValue({ returned: false })

      await service.startWork(testStop, EnumEventActor.SYSTEM)

      expect(mockDeliveryEventService.returnToWaitingForDispatchStop).toHaveBeenCalledTimes(1)
      // Neither offers ended nor deliveries returned, so sweep logs nothing and no payout error is logged.
      expect(logSpy).not.toHaveBeenCalled()
      expect(errorSpy).not.toHaveBeenCalled()
    })

    test('two runs over the same delivery count only the call whose return matched (AC-5, spec 0068 AC-1)', async () => {
      mockDeliveryEventService.endAllOpenOffersForDispatchStop.mockResolvedValue(0)
      const logSpy = jest.spyOn((service as any).logger, 'log').mockImplementation(() => {})

      const heldDelivery = {
        id: 'del-return-1',
        courierId: 'courier-1',
      }
      mockDeliveryRepository.findAllHeldBeforePickup.mockResolvedValue([heldDelivery])

      // Run 1: return succeeds (payout commits with return inside returnToWaitingForDispatchStop)
      mockDeliveryEventService.returnToWaitingForDispatchStop.mockResolvedValueOnce({
        returned: true,
        payoutFailed: false,
        totalCompensation: 800,
        currencyCode: 'EUR',
      })
      await service.startWork(testStop, EnumEventActor.ADMIN)

      // Run 2: return misses because delivery is already ASSIGNING_COURIER or no longer held
      mockDeliveryEventService.returnToWaitingForDispatchStop.mockResolvedValueOnce({
        returned: false,
      })
      await service.startWork(testStop, EnumEventActor.ADMIN)

      expect(logSpy).toHaveBeenCalledTimes(1)
      expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('1 deliveries returned to waiting'))
    })

    test('payment failure is logged with DISPATCH_STOP_PAYOUT_FAILED and does not throw (spec 0068 AC-8)', async () => {
      mockDeliveryEventService.endAllOpenOffersForDispatchStop.mockResolvedValue(0)
      const errorSpy = jest.spyOn((service as any).logger, 'error').mockImplementation(() => {})

      mockDeliveryRepository.findAllHeldBeforePickup.mockResolvedValue([
        { id: 'del-payout-fail', courierId: 'courier-1' },
      ])
      mockDeliveryEventService.returnToWaitingForDispatchStop.mockResolvedValue({
        returned: true,
        payoutFailed: true,
        totalCompensation: 500,
        currencyCode: 'EUR',
      })

      // Must not throw, and must log DISPATCH_STOP_PAYOUT_FAILED with delivery, rider, amount, currency!
      await expect(service.startWork(testStop, EnumEventActor.ADMIN)).resolves.toBeUndefined()
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'DISPATCH_STOP_PAYOUT_FAILED {"deliveryId":"del-payout-fail","droppedCourierId":"courier-1","totalCompensation":500,"currencyCode":"EUR"}'
        )
      )
    })
  })

  describe('endWork (AC-4, AC-11)', () => {
    const testStop: DispatchStop = {
      id: 'stop-ew',
      reason: EnumDispatchStopReason.STORM,
      reasonText: null,
      startsAt: new Date(),
      endsAt: new Date(),
      startedAt: new Date(),
      endedAt: new Date(),
      cancelledAt: null,
      createdByUserId: adminUserId,
      createdAt: new Date(),
      endedByUserId: adminUserId,
      cancelledByUserId: null,
      endWorkDoneAt: null,
    }

    test('matches all waiting deliveries and only THEN marks endWorkDoneAt (AC-11)', async () => {
      const callOrder: string[] = []
      mockDispatchStopRepository.findOn.mockResolvedValue(null)
      mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop.mockImplementation(async () => {
        callOrder.push('matchWaiting')
      })
      mockDispatchStopRepository.markEndWorkDone.mockImplementation(async () => {
        callOrder.push('markDone')
        return true
      })

      await service.endWork(testStop)

      expect(callOrder).toEqual(['matchWaiting', 'markDone'])
      expect(mockDispatchStopRepository.markEndWorkDone).toHaveBeenCalledWith('stop-ew', expect.any(Date))
    })

    test('when end work throws halfway, endWorkDoneAt is not marked (AC-11)', async () => {
      mockDispatchStopRepository.findOn.mockResolvedValue(null)
      mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop.mockRejectedValue(new Error('Match failed'))

      await expect(service.endWork(testStop)).rejects.toThrow('Match failed')

      expect(mockDispatchStopRepository.markEndWorkDone).not.toHaveBeenCalled()
    })

    test('a stop whose end work was already done (endWorkDoneAt set) does nothing (idempotent) (AC-11)', async () => {
      const alreadyDoneStop: DispatchStop = {
        ...testStop,
        endWorkDoneAt: new Date(),
      }

      await service.endWork(alreadyDoneStop)

      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).not.toHaveBeenCalled()
      expect(mockDispatchStopRepository.markEndWorkDone).not.toHaveBeenCalled()
    })

    test('does nothing more if another stop is on', async () => {
      mockDispatchStopRepository.findOn.mockResolvedValue({ id: 'another-stop-active' })

      await service.endWork(testStop)

      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).not.toHaveBeenCalled()
      expect(mockDispatchStopRepository.markEndWorkDone).toHaveBeenCalledWith('stop-ew', expect.any(Date))
    })

    test('with a stop now on and a scheduled stop that starts later and ends earlier, when the scheduled stop end passes, endWork does not match waiting deliveries (another stop is still on) but marks end work done; when the stop now is restarted, endWork matches them (Decision 29.6)', async () => {
      // Stop now: started earlier, no scheduled end (endsAt null), still on (endedAt null)
      const stopNow: DispatchStop = {
        id: 'stop-now-active',
        reason: EnumDispatchStopReason.STORM,
        reasonText: null,
        startsAt: new Date('2026-07-15T10:00:00.000Z'),
        endsAt: null,
        startedAt: new Date('2026-07-15T10:00:00.000Z'),
        endedAt: null,
        cancelledAt: null,
        createdByUserId: adminUserId,
        createdAt: new Date('2026-07-15T10:00:00.000Z'),
        endedByUserId: null,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }

      // Scheduled stop that started later (12:00) and ended earlier (14:00):
      const scheduledStop: DispatchStop = {
        id: 'stop-sched-subsumed',
        reason: EnumDispatchStopReason.HEAT,
        reasonText: null,
        startsAt: new Date('2026-07-15T12:00:00.000Z'),
        endsAt: new Date('2026-07-15T14:00:00.000Z'),
        startedAt: new Date('2026-07-15T12:00:00.000Z'),
        endedAt: null,
        cancelledAt: null,
        createdByUserId: adminUserId,
        createdAt: new Date('2026-07-14T08:00:00.000Z'),
        endedByUserId: null,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }

      // 1. When the scheduled stop's end passes (14:00), endWork runs for scheduledStop.
      // Another stop (stopNow) is still on at this moment:
      mockDispatchStopRepository.findOn.mockResolvedValue(stopNow)

      await service.endWork(scheduledStop)

      // endWork does NOT match waiting deliveries because stopNow is still on...
      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).not.toHaveBeenCalled()
      // ...but marks scheduledStop's end work as done!
      expect(mockDispatchStopRepository.markEndWorkDone).toHaveBeenCalledWith('stop-sched-subsumed', expect.any(Date))

      // 2. Later, admin restarts stopNow (ends it)
      const restartedStopNow: DispatchStop = {
        ...stopNow,
        endedAt: new Date('2026-07-15T16:00:00.000Z'),
        endedByUserId: adminUserId,
      }
      mockDispatchStopRepository.findById
        .mockResolvedValueOnce(stopNow) // initial check in endOrCancel
        .mockResolvedValueOnce({ ...restartedStopNow, endWorkDoneAt: new Date('2026-07-15T16:00:00.000Z') }) // reload check
      mockDispatchStopRepository.endOrCancel.mockResolvedValue(restartedStopNow)
      // When stopNow ends, no stop is on anymore
      mockDispatchStopRepository.findOn.mockResolvedValue(null)

      await service.endOrCancel('stop-now-active', adminUserId)

      // When stop now is restarted, endWork matches them!
      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopRepository.markEndWorkDone).toHaveBeenCalledWith('stop-now-active', expect.any(Date))
    })
  })

  describe('state and lookahead (AC-10)', () => {
    const now = new Date('2026-07-15T09:00:00.000Z') // 12:00 Athens

    test('returns current stop and next scheduled stop within 12 hours with audience sentences and hides createdByUserId', async () => {
      const currentStop: DispatchStop = {
        id: 'stop-curr',
        reason: EnumDispatchStopReason.HEAT,
        reasonText: null,
        startsAt: now,
        endsAt: new Date('2026-07-15T14:00:00.000Z'), // 17:00 Athens
        startedAt: now,
        endedAt: null,
        cancelledAt: null,
        createdByUserId: 'secret-admin',
        createdAt: now,
        endedByUserId: null,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }

      // Next stop starts 4 hours from now (within 12h)
      const nextStop: DispatchStop = {
        id: 'stop-next',
        reason: EnumDispatchStopReason.STORM,
        reasonText: null,
        startsAt: new Date('2026-07-15T15:00:00.000Z'), // 18:00 Athens
        endsAt: new Date('2026-07-15T18:00:00.000Z'), // 21:00 Athens
        startedAt: null,
        endedAt: null,
        cancelledAt: null,
        createdByUserId: 'secret-admin',
        createdAt: now,
        endedByUserId: null,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }

      mockDispatchStopRepository.findOn.mockResolvedValue(currentStop)
      mockDispatchStopRepository.findScheduled.mockResolvedValue([nextStop])

      // Courier view
      const courierState = await service.state('courier', now)
      expect(courierState.current).toEqual({
        reason: EnumDispatchStopReason.HEAT,
        reasonText: null,
        startsAt: currentStop.startsAt,
        endsAt: currentStop.endsAt,
        message: 'Dispatch is stopped until 17:00 (heat).',
        messageCode: 'DISPATCH_STOPPED_RIDER',
        messageParams: {
          reason: 'HEAT',
          until: currentStop.endsAt!.toISOString(),
        },
      })
      expect(courierState.next).toEqual({
        reason: EnumDispatchStopReason.STORM,
        reasonText: null,
        startsAt: nextStop.startsAt,
        endsAt: nextStop.endsAt,
        message: 'Dispatch stops today 18:00 to 21:00 (storm).',
        messageCode: 'DISPATCH_STOPS_RIDER_SAME_DAY',
        messageParams: {
          reason: 'STORM',
          startsAt: nextStop.startsAt.toISOString(),
          endsAt: nextStop.endsAt!.toISOString(),
        },
      })
      // Verify createdByUserId was NEVER leaked in either view!
      expect((courierState.current as any)?.createdByUserId).toBeUndefined()
      expect((courierState.next as any)?.createdByUserId).toBeUndefined()

      // Partner view
      const partnerState = await service.state('partner', now)
      expect(partnerState.current?.message).toBe('Delivery is stopped until 17:00 (heat).')
      expect(partnerState.next?.message).toBe('Delivery stops today 18:00 to 21:00 (storm).')
      expect((partnerState.current as any)?.createdByUserId).toBeUndefined()
      expect((partnerState.next as any)?.createdByUserId).toBeUndefined()
    })

    test('omits next stop when it is beyond the 12 hour lookahead window', async () => {
      // Starts 14 hours from now
      const farNextStop: DispatchStop = {
        id: 'stop-far',
        reason: EnumDispatchStopReason.HEAT,
        reasonText: null,
        startsAt: new Date(now.getTime() + 14 * 3600 * 1000),
        endsAt: new Date(now.getTime() + 18 * 3600 * 1000),
        startedAt: null,
        endedAt: null,
        cancelledAt: null,
        createdByUserId: 'admin-1',
        createdAt: now,
        endedByUserId: null,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }
      mockDispatchStopRepository.findOn.mockResolvedValue(null)
      mockDispatchStopRepository.findScheduled.mockResolvedValue([farNextStop])

      const state = await service.state('courier', now)
      expect(state.current).toBeNull()
      expect(state.next).toBeNull()
    })
  })

  describe('tick (AC-11)', () => {
    test('runs start work with SYSTEM actor for due starts and end work for due ends, and never throws on failure', async () => {
      const dueToStart: DispatchStop = {
        id: 'stop-start-due',
        reason: EnumDispatchStopReason.HEAT,
        reasonText: null,
        startsAt: new Date(),
        endsAt: null,
        startedAt: null,
        endedAt: null,
        cancelledAt: null,
        createdByUserId: adminUserId,
        createdAt: new Date(),
        endedByUserId: null,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }
      const dueToEnd: DispatchStop = {
        id: 'stop-end-due',
        reason: EnumDispatchStopReason.STORM,
        reasonText: null,
        startsAt: new Date(),
        endsAt: new Date(),
        startedAt: new Date(),
        endedAt: new Date(),
        cancelledAt: null,
        createdByUserId: adminUserId,
        createdAt: new Date(),
        endedByUserId: null,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }

      mockDispatchStopRepository.findDueToStart.mockResolvedValue([dueToStart])
      mockDispatchStopRepository.findDueToEnd.mockResolvedValue([dueToEnd])
      mockDispatchStopRepository.markStarted.mockResolvedValue(true)
      mockDispatchStopRepository.markEndWorkDone.mockResolvedValue(true)

      await service.tick(new Date())

      expect(mockDeliveryEventService.endAllOpenOffersForDispatchStop).toHaveBeenCalled()
      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).toHaveBeenCalled()

      // Error resilience: repository throws, tick does not throw!
      mockDispatchStopRepository.findDueToStart.mockRejectedValueOnce(new Error('DB down'))
      await expect(service.tick(new Date())).resolves.toBeUndefined()
    })

    test('when a stop is on and already started, it runs the sweep (endAllOpenOffersForDispatchStop, then findAllHeldBeforePickup and a return for each) every tick', async () => {
      const now = new Date()
      const activeStop: DispatchStop = {
        id: 'stop-active',
        reason: EnumDispatchStopReason.HEAT,
        reasonText: null,
        startsAt: new Date(now.getTime() - 600000),
        endsAt: null,
        startedAt: new Date(now.getTime() - 600000),
        endedAt: null,
        cancelledAt: null,
        createdByUserId: adminUserId,
        createdAt: new Date(),
        endedByUserId: null,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }

      mockDispatchStopRepository.findDueToStart.mockResolvedValue([])
      mockDispatchStopRepository.findDueToEnd.mockResolvedValue([])
      mockDispatchStopRepository.findOn.mockResolvedValue(activeStop)

      mockDeliveryEventService.endAllOpenOffersForDispatchStop.mockResolvedValue(2)
      mockDeliveryRepository.findAllHeldBeforePickup.mockResolvedValue([
        { id: 'del-1', courierId: 'c-1' },
        { id: 'del-2', courierId: 'c-2' },
      ])
      mockDeliveryEventService.returnToWaitingForDispatchStop.mockResolvedValue({
        returned: true,
        payoutFailed: false,
        totalCompensation: 500,
        currencyCode: 'EUR',
      })

      await service.tick(now)

      // Sweep must run: ends offers first, then returns held deliveries with payout rules
      expect(mockDeliveryEventService.endAllOpenOffersForDispatchStop).toHaveBeenCalledWith(
        eventText('DISPATCH_STOP_OFFER_ENDED', { reason: EnumDispatchStopReason.HEAT })
      )
      expect(mockDeliveryRepository.findAllHeldBeforePickup).toHaveBeenCalled()
      const expectedHeatPayout = {
        menu: { FULL_COMPENSATION: 100, NO_COMPENSATION: 0 },
        defaultPolicy: 'FULL_COMPENSATION',
        message: 'Dispatch stopped (heat): delivery returned to waiting',
      }
      expect(mockDeliveryEventService.returnToWaitingForDispatchStop).toHaveBeenCalledWith(
        'del-1',
        'c-1',
        EnumEventActor.SYSTEM,
        eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.HEAT }),
        expectedHeatPayout
      )
      expect(mockDeliveryEventService.returnToWaitingForDispatchStop).toHaveBeenCalledWith(
        'del-2',
        'c-2',
        EnumEventActor.SYSTEM,
        eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.HEAT }),
        expectedHeatPayout
      )
    })

    test('a delivery whose return failed (returnToWaitingForDispatchStop threw) on one tick is returned on the next', async () => {
      const now = new Date()
      const activeStop: DispatchStop = {
        id: 'stop-active-retry',
        reason: EnumDispatchStopReason.STORM,
        reasonText: null,
        startsAt: new Date(now.getTime() - 600000),
        endsAt: null,
        startedAt: new Date(now.getTime() - 600000),
        endedAt: null,
        cancelledAt: null,
        createdByUserId: adminUserId,
        createdAt: new Date(),
        endedByUserId: null,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }

      mockDispatchStopRepository.findDueToStart.mockResolvedValue([])
      mockDispatchStopRepository.findDueToEnd.mockResolvedValue([])
      mockDispatchStopRepository.findOn.mockResolvedValue(activeStop)
      mockDeliveryEventService.endAllOpenOffersForDispatchStop.mockResolvedValue(0)

      // Tick 1: returnToWaitingForDispatchStop throws (transient error)
      mockDeliveryRepository.findAllHeldBeforePickup.mockResolvedValue([
        { id: 'del-transient-fail', courierId: 'c-retry' },
      ])
      mockDeliveryEventService.returnToWaitingForDispatchStop.mockRejectedValueOnce(
        new Error('DB connection dropped')
      )

      await service.tick(now)

      const expectedStormPayout = {
        menu: { FULL_COMPENSATION: 100, NO_COMPENSATION: 0 },
        defaultPolicy: 'FULL_COMPENSATION',
        message: 'Dispatch stopped (storm): delivery returned to waiting',
      }
      expect(mockDeliveryEventService.returnToWaitingForDispatchStop).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventService.returnToWaitingForDispatchStop).toHaveBeenCalledWith(
        'del-transient-fail',
        'c-retry',
        EnumEventActor.SYSTEM,
        eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.STORM }),
        expectedStormPayout
      )

      // Tick 2: delivery is still held before pickup, returnToWaitingForDispatchStop succeeds
      mockDeliveryEventService.returnToWaitingForDispatchStop.mockResolvedValueOnce({
        returned: true,
        payoutFailed: false,
        totalCompensation: 800,
        currencyCode: 'EUR',
      })

      const nextTick = new Date(now.getTime() + 60000)
      await service.tick(nextTick)

      expect(mockDeliveryEventService.returnToWaitingForDispatchStop).toHaveBeenCalledTimes(2)
      expect(mockDeliveryEventService.returnToWaitingForDispatchStop).toHaveBeenNthCalledWith(
        2,
        'del-transient-fail',
        'c-retry',
        EnumEventActor.SYSTEM,
        eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.STORM }),
        expectedStormPayout
      )
    })

    test('nothing is swept when no stop is on', async () => {
      const now = new Date()
      mockDispatchStopRepository.findDueToStart.mockResolvedValue([])
      mockDispatchStopRepository.findDueToEnd.mockResolvedValue([])
      mockDispatchStopRepository.findOn.mockResolvedValue(null)

      await service.tick(now)

      expect(mockDeliveryEventService.endAllOpenOffersForDispatchStop).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.findAllHeldBeforePickup).not.toHaveBeenCalled()
    })

    test('a stop not yet started still gets startWork then markStarted', async () => {
      const now = new Date()
      const unstartedStop: DispatchStop = {
        id: 'stop-unstarted',
        reason: EnumDispatchStopReason.HEAT,
        reasonText: null,
        startsAt: now,
        endsAt: null,
        startedAt: null,
        endedAt: null,
        cancelledAt: null,
        createdByUserId: adminUserId,
        createdAt: new Date(),
        endedByUserId: null,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }

      mockDispatchStopRepository.findDueToStart.mockResolvedValue([unstartedStop])
      mockDispatchStopRepository.findDueToEnd.mockResolvedValue([])
      mockDispatchStopRepository.findOn.mockResolvedValue(unstartedStop)
      mockDispatchStopRepository.markStarted.mockResolvedValue(true)
      mockDeliveryEventService.endAllOpenOffersForDispatchStop.mockResolvedValue(1)
      mockDeliveryRepository.findAllHeldBeforePickup.mockResolvedValue([])

      await service.tick(now)

      expect(mockDeliveryEventService.endAllOpenOffersForDispatchStop).toHaveBeenCalledWith(
        eventText('DISPATCH_STOP_OFFER_ENDED', { reason: EnumDispatchStopReason.HEAT })
      )
      expect(mockDispatchStopRepository.markStarted).toHaveBeenCalledWith(
        'stop-unstarted',
        expect.any(Date)
      )
    })

    test('run twice (Row 141, pay and assignment): when tick runs twice over a stop due to start and one due to end, the second tick finds them done and returns nothing, ends no offer and writes no compensation twice', async () => {
      const now = new Date('2026-07-15T12:00:00.000Z')

      const dueToStart: DispatchStop = {
        id: 'stop-start-run-twice',
        reason: EnumDispatchStopReason.HEAT,
        reasonText: null,
        startsAt: new Date(now.getTime() - 60000),
        endsAt: null,
        startedAt: null,
        endedAt: null,
        cancelledAt: null,
        createdByUserId: adminUserId,
        createdAt: new Date(now.getTime() - 120000),
        endedByUserId: null,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }

      const dueToEnd: DispatchStop = {
        id: 'stop-end-run-twice',
        reason: EnumDispatchStopReason.STORM,
        reasonText: null,
        startsAt: new Date(now.getTime() - 120000),
        endsAt: new Date(now.getTime() - 60000),
        startedAt: new Date(now.getTime() - 120000),
        endedAt: new Date(now.getTime() - 60000),
        cancelledAt: null,
        createdByUserId: adminUserId,
        createdAt: new Date(now.getTime() - 180000),
        endedByUserId: null,
        cancelledByUserId: null,
        endWorkDoneAt: null,
      }

      mockDispatchStopRepository.markStarted.mockImplementation(async (id: string, date: Date) => {
        if (id === dueToStart.id) dueToStart.startedAt = date
        return true
      })
      mockDispatchStopRepository.markEndWorkDone.mockImplementation(async (id: string, date: Date) => {
        if (id === dueToEnd.id) dueToEnd.endWorkDoneAt = date
        return true
      })

      mockDispatchStopRepository.findDueToStart.mockImplementation(async () =>
        dueToStart.startedAt ? [] : [dueToStart]
      )
      mockDispatchStopRepository.findDueToEnd.mockImplementation(async () =>
        dueToEnd.endWorkDoneAt ? [] : [dueToEnd]
      )
      mockDispatchStopRepository.findOn.mockResolvedValue(null)

      mockDeliveryEventService.endAllOpenOffersForDispatchStop.mockResolvedValue(1)
      mockDeliveryRepository.findAllHeldBeforePickup.mockResolvedValue([
        { id: 'del-held-twice', courierId: 'c-twice' },
      ])
      mockDeliveryEventService.returnToWaitingForDispatchStop.mockResolvedValue({
        returned: true,
        payoutFailed: false,
        totalCompensation: 800,
        currencyCode: 'EUR',
      })
      mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop.mockResolvedValue(undefined)

      // Tick 1: starts dueToStart (ends offers, returns held delivery with payout rules, marks startedAt)
      // and ends dueToEnd (matches waiting deliveries, marks endWorkDoneAt)
      await service.tick(now)

      expect(mockDeliveryEventService.endAllOpenOffersForDispatchStop).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventService.returnToWaitingForDispatchStop).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventService.returnToWaitingForDispatchStop).toHaveBeenCalledWith(
        'del-held-twice',
        'c-twice',
        EnumEventActor.SYSTEM,
        eventText('DISPATCH_STOP_RETURNED', { reason: EnumDispatchStopReason.HEAT }),
        {
          menu: { FULL_COMPENSATION: 100, NO_COMPENSATION: 0 },
          defaultPolicy: 'FULL_COMPENSATION',
          message: 'Dispatch stopped (heat): delivery returned to waiting',
        }
      )
      expect(mockDispatchStopRepository.markStarted).toHaveBeenCalledWith(dueToStart.id, expect.any(Date))

      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopRepository.markEndWorkDone).toHaveBeenCalledWith(dueToEnd.id, expect.any(Date))

      // Tick 2: second run finds them done (empty arrays returned by findDueToStart/findDueToEnd)
      await service.tick(now)

      // Nothing ran again: no additional offer ended, no second return/payout, no match again
      expect(mockDeliveryEventService.endAllOpenOffersForDispatchStop).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventService.returnToWaitingForDispatchStop).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopRepository.markStarted).toHaveBeenCalledTimes(1)

      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopRepository.markEndWorkDone).toHaveBeenCalledTimes(1)
    })
  })

  describe('Rider dispatch stop notices (Row 207)', () => {
    const baseStop: DispatchStop = {
      id: 'stop-notice-1',
      reason: EnumDispatchStopReason.HEAT,
      reasonText: null,
      startsAt: new Date('2026-07-15T09:00:00.000Z'),
      endsAt: new Date('2026-07-15T14:00:00.000Z'),
      startedAt: null,
      endedAt: null,
      cancelledAt: null,
      createdByUserId: adminUserId,
      createdAt: new Date('2026-07-15T08:00:00.000Z'),
      endedByUserId: null,
      cancelledByUserId: null,
      endWorkDoneAt: null,
    }

    test('stop now through create sends STOPPED notice to Online riders', async () => {
      mockDispatchStopRepository.createIfNoOverlap.mockResolvedValue(baseStop)
      mockDispatchStopRepository.findById.mockResolvedValue({ ...baseStop, startedAt: new Date() })

      await service.create({ reason: EnumDispatchStopReason.HEAT }, adminUserId)

      expect(mockDispatchStopNoticeService.stopped).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopNoticeService.stopped).toHaveBeenCalledWith(baseStop, expect.any(Date))
      expect(mockDispatchStopNoticeService.restarted).not.toHaveBeenCalled()
    })

    test('scheduling a future stop through create sends no notice', async () => {
      const futureDate = dayjs().add(2, 'day').format('YYYY-MM-DD')
      const scheduledStop = { ...baseStop, id: 'stop-notice-sched' }
      mockDispatchStopRepository.createIfNoOverlap.mockResolvedValue(scheduledStop)
      mockDispatchStopRepository.findById.mockResolvedValue(scheduledStop)

      await service.create(
        {
          reason: EnumDispatchStopReason.STORM,
          startsOn: { date: futureDate, time: '12:00' },
          endsOn: { date: futureDate, time: '17:00' },
        },
        adminUserId
      )

      expect(mockDispatchStopNoticeService.stopped).not.toHaveBeenCalled()
      expect(mockDispatchStopNoticeService.restarted).not.toHaveBeenCalled()
    })

    test('startWork sends STOPPED notice AFTER sweep (offers ended, jobs returned) and BEFORE markStarted', async () => {
      const order: string[] = []
      mockDeliveryEventService.endAllOpenOffersForDispatchStop.mockImplementation(async () => {
        order.push('endOffers')
        return 1
      })
      mockDeliveryRepository.findAllHeldBeforePickup.mockImplementation(async () => {
        order.push('readHeld')
        return [{ id: 'del-1', courierId: 'c-1' }]
      })
      mockDeliveryEventService.returnToWaitingForDispatchStop.mockImplementation(async () => {
        order.push('returnDelivery')
        return { returned: true, totalCompensation: 500, currencyCode: 'EUR' }
      })
      mockDispatchStopNoticeService.stopped.mockImplementation(async () => {
        order.push('noticeStopped')
        return 2
      })
      mockDispatchStopRepository.markStarted.mockImplementation(async () => {
        order.push('markStarted')
        return true
      })

      await service.startWork(baseStop, EnumEventActor.ADMIN)

      expect(order).toEqual(['endOffers', 'readHeld', 'returnDelivery', 'noticeStopped', 'markStarted'])
    })

    test('startWork on an already started stop (startedAt set) sends no notice', async () => {
      await service.startWork({ ...baseStop, startedAt: new Date() }, EnumEventActor.SYSTEM)

      expect(mockDispatchStopNoticeService.stopped).not.toHaveBeenCalled()
      expect(mockDispatchStopNoticeService.restarted).not.toHaveBeenCalled()
    })

    test('tick sends STOPPED for a scheduled stop due to start, and sends nothing during the minute re-sweep while on', async () => {
      const dueStart = { ...baseStop, id: 'stop-tick-due-start', startedAt: null }
      const alreadyActive = { ...baseStop, id: 'stop-tick-already-on', startedAt: new Date() }

      // Tick 1: scheduled start runs startWork -> sends STOPPED
      mockDispatchStopRepository.findDueToStart.mockResolvedValueOnce([dueStart])
      mockDispatchStopRepository.findOn.mockResolvedValueOnce(null)
      mockDispatchStopRepository.findDueToEnd.mockResolvedValueOnce([])

      await service.tick(new Date())
      expect(mockDispatchStopNoticeService.stopped).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopNoticeService.stopped).toHaveBeenCalledWith(dueStart, expect.any(Date))

      // Tick 2: stop is already on -> re-sweep runs, but NO notice is sent
      jest.clearAllMocks()
      mockDispatchStopRepository.findDueToStart.mockResolvedValueOnce([])
      mockDispatchStopRepository.findOn.mockResolvedValueOnce(alreadyActive)
      mockDispatchStopRepository.findDueToEnd.mockResolvedValueOnce([])

      await service.tick(new Date())
      expect(mockDeliveryEventService.endAllOpenOffersForDispatchStop).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopNoticeService.stopped).not.toHaveBeenCalled()
      expect(mockDispatchStopNoticeService.restarted).not.toHaveBeenCalled()
    })

    test('restart through endOrCancel sends RESTARTED notice; cancelling a scheduled stop sends nothing', async () => {
      const restartedStop: DispatchStop = {
        ...baseStop,
        id: 'stop-notice-restarted',
        startedAt: new Date(),
        endedAt: new Date(),
        endedByUserId: adminUserId,
      }
      mockDispatchStopRepository.findById
        .mockResolvedValueOnce({ id: 'stop-notice-restarted' })
        .mockResolvedValueOnce({ ...restartedStop, endWorkDoneAt: new Date() })
      mockDispatchStopRepository.endOrCancel.mockResolvedValueOnce(restartedStop)
      mockDispatchStopRepository.findOn.mockResolvedValueOnce(null)

      await service.endOrCancel('stop-notice-restarted', adminUserId)

      expect(mockDispatchStopNoticeService.restarted).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopNoticeService.restarted).toHaveBeenCalledWith(restartedStop, expect.any(Date))
      expect(mockDispatchStopNoticeService.stopped).not.toHaveBeenCalled()

      // Cancel a scheduled stop that never started -> sends nothing
      jest.clearAllMocks()
      const cancelledStop: DispatchStop = {
        ...baseStop,
        id: 'stop-notice-cancelled',
        startedAt: null,
        endedAt: null,
        cancelledAt: new Date(),
        cancelledByUserId: adminUserId,
      }
      mockDispatchStopRepository.findById
        .mockResolvedValueOnce({ id: 'stop-notice-cancelled' })
        .mockResolvedValueOnce(cancelledStop)
      mockDispatchStopRepository.endOrCancel.mockResolvedValueOnce(cancelledStop)

      await service.endOrCancel('stop-notice-cancelled', adminUserId)

      expect(mockDispatchStopNoticeService.restarted).not.toHaveBeenCalled()
      expect(mockDispatchStopNoticeService.stopped).not.toHaveBeenCalled()
    })

    test('tick sends RESTARTED when a scheduled stop end time passes', async () => {
      const dueEnd: DispatchStop = {
        ...baseStop,
        id: 'stop-tick-due-end',
        startedAt: new Date('2026-07-15T09:00:00.000Z'),
        endsAt: new Date('2026-07-15T14:00:00.000Z'),
        endWorkDoneAt: null,
      }
      mockDispatchStopRepository.findDueToStart.mockResolvedValueOnce([])
      mockDispatchStopRepository.findOn.mockResolvedValue(null)
      mockDispatchStopRepository.findDueToEnd.mockResolvedValueOnce([dueEnd])

      await service.tick(new Date('2026-07-15T14:01:00.000Z'))

      expect(mockDispatchStopNoticeService.restarted).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopNoticeService.restarted).toHaveBeenCalledWith(dueEnd, expect.any(Date))
    })

    test('endWork sends RESTARTED BEFORE matchAllWaitingDeliveriesAfterStop and BEFORE markEndWorkDone', async () => {
      const order: string[] = []
      mockDispatchStopRepository.findOn.mockResolvedValue(null)
      mockDispatchStopNoticeService.restarted.mockImplementation(async () => {
        order.push('noticeRestarted')
        return 2
      })
      mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop.mockImplementation(async () => {
        order.push('matchWaiting')
      })
      mockDispatchStopRepository.markEndWorkDone.mockImplementation(async () => {
        order.push('markEndWorkDone')
        return true
      })

      await service.endWork({ ...baseStop, startedAt: new Date(), endedAt: new Date() })

      expect(order).toEqual(['noticeRestarted', 'matchWaiting', 'markEndWorkDone'])
    })

    test('endWork does NOT send RESTARTED when another stop is on (findOn returns a stop)', async () => {
      mockDispatchStopRepository.findOn.mockResolvedValue({ ...baseStop, id: 'another-stop-on' })

      await service.endWork({ ...baseStop, startedAt: new Date(), endedAt: new Date() })

      expect(mockDispatchStopNoticeService.restarted).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).not.toHaveBeenCalled()
      expect(mockDispatchStopRepository.markEndWorkDone).toHaveBeenCalledWith(baseStop.id, expect.any(Date))
    })

    test('endWork on a stop with endWorkDoneAt already set sends no notice', async () => {
      await service.endWork({
        ...baseStop,
        startedAt: new Date(),
        endedAt: new Date(),
        endWorkDoneAt: new Date(),
      })

      expect(mockDispatchStopNoticeService.restarted).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).not.toHaveBeenCalled()
      expect(mockDispatchStopRepository.markEndWorkDone).not.toHaveBeenCalled()
    })

    // Row 207 review fix 1: a stop whose start work never ran (startedAt is null) never told riders
    // it stopped, so endWork must not announce RESTARTED, while still matching waiting deliveries and marking done.
    test('endWork sends no RESTARTED notice when startedAt is null (never started), yet still matches waiting deliveries and marks end work done', async () => {
      const neverStartedStop: DispatchStop = {
        ...baseStop,
        id: 'stop-never-started-direct',
        startedAt: null,
        endedAt: new Date('2026-07-15T14:00:00.000Z'),
        endWorkDoneAt: null,
      }
      mockDispatchStopRepository.findOn.mockResolvedValue(null)

      await service.endWork(neverStartedStop)

      expect(mockDispatchStopNoticeService.restarted).not.toHaveBeenCalled()
      expect(mockDispatchStopNoticeService.stopped).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopRepository.markEndWorkDone).toHaveBeenCalledWith(
        'stop-never-started-direct',
        expect.any(Date)
      )
    })

    test('restart through endOrCancel for an unstarted stop (startedAt null) sends no RESTARTED notice, yet still matches and marks done', async () => {
      // Happens when an admin restarts a stop that is on before its minute-tick start work ran.
      const unstartedRestartedStop: DispatchStop = {
        ...baseStop,
        id: 'stop-unstarted-restart',
        startedAt: null,
        endedAt: new Date('2026-07-15T09:00:30.000Z'),
        endedByUserId: adminUserId,
        endWorkDoneAt: null,
      }
      mockDispatchStopRepository.findById
        .mockResolvedValueOnce({ id: 'stop-unstarted-restart' })
        .mockResolvedValueOnce({ ...unstartedRestartedStop, endWorkDoneAt: new Date() })
      mockDispatchStopRepository.endOrCancel.mockResolvedValueOnce(unstartedRestartedStop)
      mockDispatchStopRepository.findOn.mockResolvedValueOnce(null)

      await service.endOrCancel('stop-unstarted-restart', adminUserId)

      expect(mockDispatchStopNoticeService.restarted).not.toHaveBeenCalled()
      expect(mockDispatchStopNoticeService.stopped).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopRepository.markEndWorkDone).toHaveBeenCalledWith(
        'stop-unstarted-restart',
        expect.any(Date)
      )
    })

    test('tick findDueToEnd for an unstarted stop (startedAt null) sends no RESTARTED notice, yet still matches and marks done', async () => {
      // Happens when the server was down for the stop's entire window so findDueToEnd picks it up with startedAt null.
      const missedWindowStop: DispatchStop = {
        ...baseStop,
        id: 'stop-missed-window',
        startedAt: null,
        endsAt: new Date('2026-07-15T14:00:00.000Z'),
        endedAt: null,
        endWorkDoneAt: null,
      }
      mockDispatchStopRepository.findDueToStart.mockResolvedValueOnce([])
      mockDispatchStopRepository.findOn.mockResolvedValue(null)
      mockDispatchStopRepository.findDueToEnd.mockResolvedValueOnce([missedWindowStop])

      await service.tick(new Date('2026-07-15T14:05:00.000Z'))

      expect(mockDispatchStopNoticeService.restarted).not.toHaveBeenCalled()
      expect(mockDispatchStopNoticeService.stopped).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.matchAllWaitingDeliveriesAfterStop).toHaveBeenCalledTimes(1)
      expect(mockDispatchStopRepository.markEndWorkDone).toHaveBeenCalledWith('stop-missed-window', expect.any(Date))
    })
  })

  // Row 263: a stop can carry the admin's own short words; they are stored, refused when too long before any
  // write, and reach riders and restaurants with the stop's sentence and on their own.
  describe('A written reason (Row 263)', () => {
    const now = new Date('2026-07-15T09:00:00.000Z') // 12:00 Athens

    function makeStop(overrides: Partial<DispatchStop> = {}): DispatchStop {
      return {
        id: 'stop-263',
        reason: EnumDispatchStopReason.OTHER,
        reasonText: null,
        startsAt: now,
        endsAt: new Date('2026-07-15T15:00:00.000Z'), // 18:00 Athens
        startedAt: now,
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

    test('stop now stores the written reason trimmed and folded to one line', async () => {
      const created = makeStop({ reasonText: 'road closed at the port' })
      mockDispatchStopRepository.createIfNoOverlap.mockResolvedValue(created)
      mockDispatchStopRepository.findById.mockResolvedValue(created)

      await service.create(
        { reason: EnumDispatchStopReason.OTHER, reasonText: '  road closed\n  at the port  ' },
        adminUserId
      )

      expect(mockDispatchStopRepository.createIfNoOverlap).toHaveBeenCalledWith(
        expect.objectContaining({ reason: EnumDispatchStopReason.OTHER, reasonText: 'road closed at the port' }),
        { stopNow: true }
      )
    })

    test('a scheduled stop stores the written reason too (optional for every reason, not only OTHER)', async () => {
      const futureDate = dayjs().add(2, 'day').format('YYYY-MM-DD')
      mockDispatchStopRepository.createIfNoOverlap.mockResolvedValue(makeStop({ startedAt: null }))

      await service.create(
        {
          reason: EnumDispatchStopReason.HEAT,
          reasonText: '41 degrees today',
          startsOn: { date: futureDate, time: '12:00' },
          endsOn: { date: futureDate, time: '17:00' },
        },
        adminUserId
      )

      expect(mockDispatchStopRepository.createIfNoOverlap).toHaveBeenCalledWith(
        expect.objectContaining({ reason: EnumDispatchStopReason.HEAT, reasonText: '41 degrees today' }),
        { stopNow: false }
      )
    })

    test('no reason sent, or only spaces, stores null', async () => {
      const created = makeStop()
      mockDispatchStopRepository.createIfNoOverlap.mockResolvedValue(created)
      mockDispatchStopRepository.findById.mockResolvedValue(created)

      await service.create({ reason: EnumDispatchStopReason.STORM }, adminUserId)
      await service.create({ reason: EnumDispatchStopReason.STORM, reasonText: '   ' }, adminUserId)
      await service.create({ reason: EnumDispatchStopReason.STORM, reasonText: null }, adminUserId)

      expect(mockDispatchStopRepository.createIfNoOverlap).toHaveBeenCalledTimes(3)
      for (const [data] of mockDispatchStopRepository.createIfNoOverlap.mock.calls) {
        expect(data.reasonText).toBeNull()
      }
    })

    test('a reason over 140 characters is refused with the coded sentence before anything is written or ended', async () => {
      const created = makeStop()
      mockDispatchStopRepository.createIfNoOverlap.mockResolvedValue(created)
      mockDispatchStopRepository.findById.mockResolvedValue(created)

      await expect(
        service.create({ reason: EnumDispatchStopReason.OTHER, reasonText: 'x'.repeat(141) }, adminUserId)
      ).rejects.toThrow('Write the reason in 140 characters or fewer.')

      expect(mockDispatchStopRepository.createIfNoOverlap).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.endAllOpenOffersForDispatchStop).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.returnToWaitingForDispatchStop).not.toHaveBeenCalled()
      expect(mockDispatchStopRepository.markStarted).not.toHaveBeenCalled()
      expect(mockDispatchStopNoticeService.stopped).not.toHaveBeenCalled()
    })

    test('exactly 140 characters are accepted and stored', async () => {
      const created = makeStop()
      mockDispatchStopRepository.createIfNoOverlap.mockResolvedValue(created)
      mockDispatchStopRepository.findById.mockResolvedValue(created)

      await service.create({ reason: EnumDispatchStopReason.OTHER, reasonText: 'y'.repeat(140) }, adminUserId)

      expect(mockDispatchStopRepository.createIfNoOverlap).toHaveBeenCalledWith(
        expect.objectContaining({ reasonText: 'y'.repeat(140) }),
        { stopNow: true }
      )
    })

    test.each([
      {
        audience: 'courier' as const,
        current: 'Dispatch is stopped until 18:00 (other reasons)',
        currentCode: 'DISPATCH_STOPPED_RIDER',
        next: 'Dispatch stops today 19:00 to 21:00 (heat)',
        nextCode: 'DISPATCH_STOPS_RIDER_SAME_DAY',
      },
      {
        audience: 'partner' as const,
        current: 'Delivery is stopped until 18:00 (other reasons)',
        currentCode: 'DISPATCH_STOPPED_RESTAURANT',
        next: 'Delivery stops today 19:00 to 21:00 (heat)',
        nextCode: 'DISPATCH_STOPS_RESTAURANT_SAME_DAY',
      },
    ])(
      'dispatch-state for $audience: current and next carry reasonText, in the field, the params and the message',
      async ({ audience, current, currentCode, next, nextCode }) => {
        const currentStop = makeStop({ reasonText: 'road closed at the port' })
        const nextStop = makeStop({
          id: 'stop-263-next',
          reason: EnumDispatchStopReason.HEAT,
          reasonText: 'Καύσωνας 41 βαθμοί',
          startsAt: new Date('2026-07-15T16:00:00.000Z'), // 19:00 Athens
          endsAt: new Date('2026-07-15T18:00:00.000Z'), // 21:00 Athens
          startedAt: null,
        })
        mockDispatchStopRepository.findOn.mockResolvedValue(currentStop)
        mockDispatchStopRepository.findScheduled.mockResolvedValue([nextStop])

        const state = await service.state(audience, now)

        expect(state.current).toEqual({
          reason: EnumDispatchStopReason.OTHER,
          reasonText: 'road closed at the port',
          startsAt: currentStop.startsAt,
          endsAt: currentStop.endsAt,
          message: `${current}: road closed at the port`,
          messageCode: currentCode,
          messageParams: {
            reason: EnumDispatchStopReason.OTHER,
            until: currentStop.endsAt!.toISOString(),
            reasonText: 'road closed at the port',
          },
        })
        expect(state.next).toEqual({
          reason: EnumDispatchStopReason.HEAT,
          reasonText: 'Καύσωνας 41 βαθμοί',
          startsAt: nextStop.startsAt,
          endsAt: nextStop.endsAt,
          message: `${next}: Καύσωνας 41 βαθμοί`,
          messageCode: nextCode,
          messageParams: {
            reason: EnumDispatchStopReason.HEAT,
            startsAt: nextStop.startsAt.toISOString(),
            endsAt: nextStop.endsAt!.toISOString(),
            reasonText: 'Καύσωνας 41 βαθμοί',
          },
        })
      }
    )

    test('the admin overview rows carry reasonText (current, scheduled and history)', async () => {
      const on = makeStop({ reasonText: 'road closed' })
      const scheduled = makeStop({ id: 'stop-263-s', reasonText: 'match day', startedAt: null })
      const past = makeStop({ id: 'stop-263-h', reasonText: null, endedAt: now })
      mockDispatchStopRepository.findOn.mockResolvedValue(on)
      mockDispatchStopRepository.findScheduled.mockResolvedValue([scheduled])
      mockDispatchStopRepository.findHistory.mockResolvedValue([past, on])

      const overview = await service.adminOverview(now)

      expect(overview.current?.reasonText).toBe('road closed')
      expect(overview.scheduled.map((stop) => stop.reasonText)).toEqual(['match day'])
      expect(overview.history.map((stop) => stop.reasonText)).toEqual([null, 'road closed'])
    })
  })
})
