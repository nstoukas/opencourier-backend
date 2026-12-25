import { ConflictException, Logger } from '@nestjs/common'
import { EnumDeliveryStatus } from '@prisma/types'
import { PrismaClientKnownRequestError } from '@prisma/client/runtime/library'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
import { ConfigKey } from 'src/shared-types'
import { DeliveryNotFoundException } from 'src/errors'
import {
  LeaveWaitCourierService,
  NOT_WAITING_MESSAGE,
  ORDER_CHANGED_MESSAGE,
  tooSoonMessage,
} from './leave-wait.courier.service'

describe('LeaveWaitCourierService (Spec 0033 AC-6)', () => {
  let service: LeaveWaitCourierService
  let mockDeliveryRepository: any
  let mockConfigDomainService: any
  let mockDeliveryEventService: any

  const COURIER_ID = 'courier-1'
  const OTHER_COURIER_ID = 'courier-2'
  const DELIVERY_ID = 'del-wait-1'
  const PROMISED_TIME = new Date('2026-11-09T10:00:00.000Z')
  const ARRIVAL_TIME = new Date('2026-11-09T10:00:00.000Z')

  beforeEach(() => {
    mockDeliveryRepository = {
      findById: jest.fn(),
    }

    mockConfigDomainService = {
      instanceConfig: {
        getWaitLimitMinutes: jest.fn().mockResolvedValue(10),
      },
    }

    mockDeliveryEventService = {
      occurredAtForCourierTap: jest.fn(),
      leaveWait: jest.fn().mockResolvedValue(true),
    }

    service = new LeaveWaitCourierService(
      mockDeliveryRepository,
      mockConfigDomainService,
      mockDeliveryEventService
    )
  })

  function deliveryAt(status: EnumDeliveryStatus, overrides: Record<string, any> = {}) {
    return {
      id: DELIVERY_ID,
      status,
      courierId: COURIER_ID,
      arrivedAtPickupAt: ARRIVAL_TIME,
      promisedReadyAt: PROMISED_TIME,
      ...overrides,
    }
  }

  describe('404 Not Found (not theirs or non-existent)', () => {
    it('throws DeliveryNotFoundException when delivery does not exist', async () => {
      mockDeliveryRepository.findById.mockResolvedValue(null)

      await expect(service.leave(DELIVERY_ID, COURIER_ID)).rejects.toThrow(
        DeliveryNotFoundException
      )
      expect(mockDeliveryEventService.leaveWait).not.toHaveBeenCalled()
    })

    it('throws DeliveryNotFoundException when delivery belongs to another courier', async () => {
      mockDeliveryRepository.findById.mockResolvedValue(
        deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, {
          courierId: OTHER_COURIER_ID,
        })
      )

      await expect(service.leave(DELIVERY_ID, COURIER_ID)).rejects.toThrow(
        DeliveryNotFoundException
      )
      expect(mockDeliveryEventService.leaveWait).not.toHaveBeenCalled()
    })

    it('throws DeliveryNotFoundException when delivery has no courierId assigned', async () => {
      mockDeliveryRepository.findById.mockResolvedValue(
        deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, {
          courierId: null,
        })
      )

      await expect(service.leave(DELIVERY_ID, COURIER_ID)).rejects.toThrow(
        DeliveryNotFoundException
      )
      expect(mockDeliveryEventService.leaveWait).not.toHaveBeenCalled()
    })
  })

  describe('409 Wrong Status', () => {
    const wrongStatuses = [
      EnumDeliveryStatus.CREATED,
      EnumDeliveryStatus.ASSIGNING_COURIER,
      EnumDeliveryStatus.ACCEPTED,
      EnumDeliveryStatus.DISPATCHED,
      EnumDeliveryStatus.PICKED_UP,
      EnumDeliveryStatus.ON_THE_WAY,
      EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
      EnumDeliveryStatus.DROPPED_OFF,
      EnumDeliveryStatus.CANCELED,
      EnumDeliveryStatus.FAILED,
    ]

    test.each(wrongStatuses)(
      'throws ConflictException with NOT_WAITING_MESSAGE from status %s',
      async (status) => {
        mockDeliveryRepository.findById.mockResolvedValue(deliveryAt(status))

        await expect(service.leave(DELIVERY_ID, COURIER_ID)).rejects.toThrow(
          new ConflictException(NOT_WAITING_MESSAGE)
        )
        expect(mockDeliveryEventService.leaveWait).not.toHaveBeenCalled()
      }
    )
  })

  describe('409 Before the Limit', () => {
    it('throws ConflictException naming limit when attempting to leave before limitMinutes have elapsed', async () => {
      // Arrived at 10:00:00, limit is 10 min, now is 10:09:59 (1 second too soon)
      const now = new Date('2026-11-09T10:09:59.000Z')
      jest.useFakeTimers()
      jest.setSystemTime(now)

      try {
        mockDeliveryRepository.findById.mockResolvedValue(
          deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION)
        )

        await expect(service.leave(DELIVERY_ID, COURIER_ID)).rejects.toThrow(
          new ConflictException(tooSoonMessage(10))
        )
        expect(mockDeliveryEventService.leaveWait).not.toHaveBeenCalled()
      } finally {
        jest.useRealTimers()
      }
    })

    it('throws ConflictException when delivery has no promisedReadyAt timestamp (409 with no promise)', async () => {
      mockDeliveryRepository.findById.mockResolvedValue(
        deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, {
          promisedReadyAt: null,
        })
      )

      await expect(service.leave(DELIVERY_ID, COURIER_ID)).rejects.toThrow(
        new ConflictException(tooSoonMessage(10))
      )
      expect(mockDeliveryEventService.leaveWait).not.toHaveBeenCalled()
    })

    it('throws ConflictException when delivery has no arrivedAtPickupAt timestamp (409 with no arrival time)', async () => {
      // Decision 23.15 / AC-6: a delivery with no arrival time is refused
      mockDeliveryRepository.findById.mockResolvedValue(
        deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, {
          arrivedAtPickupAt: null,
          promisedReadyAt: PROMISED_TIME,
        })
      )

      await expect(service.leave(DELIVERY_ID, COURIER_ID)).rejects.toThrow(
        new ConflictException(tooSoonMessage(10))
      )
      expect(mockDeliveryEventService.leaveWait).not.toHaveBeenCalled()
    })

    it('throws ConflictException just before promised plus the limit however long the rider has been there (409 just before promised plus limit)', async () => {
      // Arrived early at 09:30:00 (waiting 39 min 59 sec!), promised at 10:00:00, limit 10 min.
      // Leave time is 10:10:00. At 10:09:59 rider cannot leave yet.
      const now = new Date('2026-11-09T10:09:59.000Z')
      jest.useFakeTimers()
      jest.setSystemTime(now)

      try {
        mockDeliveryRepository.findById.mockResolvedValue(
          deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, {
            arrivedAtPickupAt: new Date('2026-11-09T09:30:00.000Z'),
            promisedReadyAt: PROMISED_TIME,
          })
        )

        await expect(service.leave(DELIVERY_ID, COURIER_ID)).rejects.toThrow(
          new ConflictException(tooSoonMessage(10))
        )
        expect(mockDeliveryEventService.leaveWait).not.toHaveBeenCalled()
      } finally {
        jest.useRealTimers()
      }
    })

    it('arrived after the promise (10:20 for 10:00, limit 10): 409 at 10:29, including when the promise plus the limit has long passed', async () => {
      // Promised at 10:00:00, arrived late at 10:20:00. Limit is 10 min.
      // Promise plus limit was 10:10:00 (long passed!). But rider arrived at 10:20:00, so leaveFrom is 10:30:00.
      // At 10:29:00, rider cannot leave yet -> 409.
      const now = new Date('2026-11-09T10:29:00.000Z')
      jest.useFakeTimers()
      jest.setSystemTime(now)

      try {
        mockDeliveryRepository.findById.mockResolvedValue(
          deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, {
            promisedReadyAt: new Date('2026-11-09T10:00:00.000Z'),
            arrivedAtPickupAt: new Date('2026-11-09T10:20:00.000Z'),
          })
        )

        await expect(service.leave(DELIVERY_ID, COURIER_ID)).rejects.toThrow(
          new ConflictException(tooSoonMessage(10))
        )
        expect(mockDeliveryEventService.leaveWait).not.toHaveBeenCalled()
      } finally {
        jest.useRealTimers()
      }
    })

    it('uses singular "1 minute" in tooSoonMessage when limit is 1 minute', () => {
      expect(tooSoonMessage(1)).toBe(
        'You can leave 1 minute after the promised time, or after you arrived if that was later.'
      )
      expect(tooSoonMessage(10)).toBe(
        'You can leave 10 minutes after the promised time, or after you arrived if that was later.'
      )
    })
  })

  describe('200 Success at and after the Limit', () => {
    it('arrived before the promise: allows leaving from promise plus the limit (200 at promised plus limit)', async () => {
      // Promised at 10:00:00, arrived early at 09:50:00, limit is 10 min, leave time is 10:10:00.
      const now = new Date('2026-11-09T10:10:00.000Z')
      jest.useFakeTimers()
      jest.setSystemTime(now)

      try {
        const delivery = deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, {
          promisedReadyAt: PROMISED_TIME,
          arrivedAtPickupAt: new Date('2026-11-09T09:50:00.000Z'),
        })
        mockDeliveryRepository.findById.mockResolvedValue(delivery)
        mockDeliveryEventService.leaveWait.mockResolvedValue(true)

        const result = await service.leave(DELIVERY_ID, COURIER_ID)

        expect(result).toEqual({ status: EnumDeliveryStatus.ASSIGNING_COURIER })
        expect(mockDeliveryEventService.leaveWait).toHaveBeenCalledWith(
          delivery,
          COURIER_ID,
          now
        )
      } finally {
        jest.useRealTimers()
      }
    })

    it('arrived after the promise (10:20 for 10:00, limit 10): 200 at 10:30, including when the promise plus the limit has long passed', async () => {
      // Promised at 10:00:00, arrived late at 10:20:00. Limit is 10 min.
      // Promise plus limit was 10:10:00 (long passed). At 10:30:00, rider is allowed to leave -> 200.
      const now = new Date('2026-11-09T10:30:00.000Z')
      jest.useFakeTimers()
      jest.setSystemTime(now)

      try {
        const delivery = deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, {
          promisedReadyAt: new Date('2026-11-09T10:00:00.000Z'),
          arrivedAtPickupAt: new Date('2026-11-09T10:20:00.000Z'),
        })
        mockDeliveryRepository.findById.mockResolvedValue(delivery)
        mockDeliveryEventService.leaveWait.mockResolvedValue(true)

        const result = await service.leave(DELIVERY_ID, COURIER_ID)

        expect(result).toEqual({ status: EnumDeliveryStatus.ASSIGNING_COURIER })
        expect(mockDeliveryEventService.leaveWait).toHaveBeenCalledWith(
          delivery,
          COURIER_ID,
          now
        )
      } finally {
        jest.useRealTimers()
      }
    })

    it('leave time is unmoved by a later readyAt bumped by the restaurant', async () => {
      // Promised at 10:00:00, restaurant delayed readyAt to 10:30:00 (+30 min delay).
      // Limit is 10 min. At 10:10:00 rider can leave because leave time counts from promisedReadyAt.
      const now = new Date('2026-11-09T10:10:00.000Z')
      jest.useFakeTimers()
      jest.setSystemTime(now)

      try {
        const delivery = deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION, {
          readyAt: new Date('2026-11-09T10:30:00.000Z'),
          promisedReadyAt: PROMISED_TIME,
        })
        mockDeliveryRepository.findById.mockResolvedValue(delivery)
        mockDeliveryEventService.leaveWait.mockResolvedValue(true)

        const result = await service.leave(DELIVERY_ID, COURIER_ID)

        expect(result).toEqual({ status: EnumDeliveryStatus.ASSIGNING_COURIER })
        expect(mockDeliveryEventService.leaveWait).toHaveBeenCalledWith(
          delivery,
          COURIER_ID,
          now
        )
      } finally {
        jest.useRealTimers()
      }
    })

    it('allows leaving well past the limit (e.g. 15 minutes after arrival)', async () => {
      const now = new Date('2026-11-09T10:15:00.000Z')
      jest.useFakeTimers()
      jest.setSystemTime(now)

      try {
        const delivery = deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION)
        mockDeliveryRepository.findById.mockResolvedValue(delivery)
        mockDeliveryEventService.leaveWait.mockResolvedValue(true)

        const result = await service.leave(DELIVERY_ID, COURIER_ID)

        expect(result).toEqual({ status: EnumDeliveryStatus.ASSIGNING_COURIER })
        expect(mockDeliveryEventService.leaveWait).toHaveBeenCalledWith(
          delivery,
          COURIER_ID,
          now
        )
      } finally {
        jest.useRealTimers()
      }
    })
  })

  describe('tapAgeMs moves the leave time (Spec 0009 & AC-6)', () => {
    it('allows leave when tap occurred at limit, even if request arrived late at server due to poor network', async () => {
      // Arrived at pickup: 10:00:00.
      // Phone tapped leave at 10:10:00 (10 min = limit satisfied).
      // Request reached server at 10:12:00 with tapAgeMs: 120_000 (2 minutes late).
      const serverNow = new Date('2026-11-09T10:12:00.000Z')
      const tapOccurredAt = new Date('2026-11-09T10:10:00.000Z')
      jest.useFakeTimers()
      jest.setSystemTime(serverNow)

      try {
        const delivery = deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION)
        mockDeliveryRepository.findById.mockResolvedValue(delivery)
        mockDeliveryEventService.occurredAtForCourierTap.mockResolvedValue(tapOccurredAt)
        mockDeliveryEventService.leaveWait.mockResolvedValue(true)

        const result = await service.leave(DELIVERY_ID, COURIER_ID, 120_000)

        expect(result).toEqual({ status: EnumDeliveryStatus.ASSIGNING_COURIER })
        expect(mockDeliveryEventService.occurredAtForCourierTap).toHaveBeenCalledWith(
          delivery,
          {
            receivedAt: serverNow,
            tapAgeMs: 120_000,
          }
        )
        expect(mockDeliveryEventService.leaveWait).toHaveBeenCalledWith(
          delivery,
          COURIER_ID,
          tapOccurredAt
        )
      } finally {
        jest.useRealTimers()
      }
    })

    it('refuses leave if tap occurred too soon, even if request reached server after limit', async () => {
      // Arrived at pickup: 10:00:00.
      // Phone tapped leave at 10:08:00 (only 8 min elapsed - too soon!).
      // Request delayed by network and reached server at 10:12:00.
      const serverNow = new Date('2026-11-09T10:12:00.000Z')
      const tapOccurredAt = new Date('2026-11-09T10:08:00.000Z')
      jest.useFakeTimers()
      jest.setSystemTime(serverNow)

      try {
        const delivery = deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION)
        mockDeliveryRepository.findById.mockResolvedValue(delivery)
        mockDeliveryEventService.occurredAtForCourierTap.mockResolvedValue(tapOccurredAt)

        await expect(service.leave(DELIVERY_ID, COURIER_ID, 240_000)).rejects.toThrow(
          new ConflictException(tooSoonMessage(10))
        )
        expect(mockDeliveryEventService.leaveWait).not.toHaveBeenCalled()
      } finally {
        jest.useRealTimers()
      }
    })
  })

  describe('Lost Race / Concurrent Change', () => {
    it('throws ConflictException with ORDER_CHANGED_MESSAGE when leaveWait returns false', async () => {
      const now = new Date('2026-11-09T10:15:00.000Z')
      jest.useFakeTimers()
      jest.setSystemTime(now)

      try {
        const delivery = deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION)
        mockDeliveryRepository.findById.mockResolvedValue(delivery)
        // Race lost: e.g. food was marked picked up or order was cancelled
        mockDeliveryEventService.leaveWait.mockResolvedValue(false)

        await expect(service.leave(DELIVERY_ID, COURIER_ID)).rejects.toThrow(
          new ConflictException(ORDER_CHANGED_MESSAGE)
        )
      } finally {
        jest.useRealTimers()
      }
    })
  })

  // Row 409: promised and arrived at 10:00, so a limit of N minutes lets the rider leave at 10:00 + N.
  describe('a Leave that arrives late counts by the limit at the tap too (row 409)', () => {
    const RECEIVED_AT = new Date('2026-11-09T10:40:00.000Z')
    const clock = (time: string) => new Date(`2026-11-09T${time}Z`)
    const ageOf = (tappedAt: Date) => RECEIVED_AT.getTime() - tappedAt.getTime()
    let delivery: ReturnType<typeof deliveryAt>
    let errorLog: jest.SpyInstance

    beforeEach(() => {
      jest.useFakeTimers()
      jest.setSystemTime(RECEIVED_AT)
      errorLog = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      delivery = deliveryAt(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION)
      mockDeliveryRepository.findById.mockResolvedValue(delivery)
      mockDeliveryEventService.occurredAtForCourierTap.mockImplementation(
        async (_delivery: unknown, tap: { receivedAt: Date; tapAgeMs: number }) =>
          new Date(tap.receivedAt.getTime() - tap.tapAgeMs)
      )
    })

    afterEach(() => {
      jest.restoreAllMocks()
      jest.useRealTimers()
    })

    // Today's limit is what the getter answers with no moment, the limit at the tap what it answers with one.
    function limits(today: number, atTap: number | Error) {
      mockConfigDomainService.instanceConfig.getWaitLimitMinutes.mockImplementation(async (at?: Date) => {
        if (!at) return today
        if (atTap instanceof Error) throw atTap
        return atTap
      })
    }

    async function expectAccepted(tappedAt: Date, leaveService = service) {
      await expect(leaveService.leave(DELIVERY_ID, COURIER_ID, ageOf(tappedAt))).resolves.toEqual({
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
      })
      expect(mockDeliveryEventService.leaveWait).toHaveBeenCalledWith(delivery, COURIER_ID, tappedAt)
    }

    async function expectTooSoon(tappedAt: Date, minutes: number, leaveService = service) {
      const error = await leaveService.leave(DELIVERY_ID, COURIER_ID, ageOf(tappedAt)).catch((e) => e)
      expect(error).toBeInstanceOf(ConflictException)
      expect(error.getStatus()).toBe(409)
      expect(error.getResponse()).toEqual({
        statusCode: 409,
        code: 'LEAVE_WAIT_TOO_SOON',
        params: { minutes },
        message: tooSoonMessage(minutes),
      })
      expect(mockDeliveryEventService.leaveWait).not.toHaveBeenCalled()
    }

    it('accepts a leave at exactly the limit of the tap when the limit was raised since, and asks for that moment', async () => {
      limits(20, 10)
      await expectAccepted(clock('10:10:00.000'))
      expect(mockConfigDomainService.instanceConfig.getWaitLimitMinutes).toHaveBeenCalledWith(clock('10:10:00.000'))
    })

    it('accepts a leave at exactly the limit of today when the limit was lowered since', async () => {
      limits(10, 20)
      await expectAccepted(clock('10:10:00.000'))
    })

    it.each([
      ['raised', 20, 10],
      ['lowered', 10, 20],
    ])(
      'refuses a leave a millisecond too early by both when the limit was %s, naming the limit of today',
      async (_name, today, atTap) => {
        limits(today, atTap)
        await expectTooSoon(clock('10:09:59.999'), today)
      }
    )

    it('lets the limit of today decide when the record cannot be read: accepted at the limit', async () => {
      limits(10, new Error('database down'))
      await expectAccepted(clock('10:10:00.000'))
      expect(errorLog).toHaveBeenCalledTimes(1)
    })

    it('lets the limit of today decide when the record cannot be read: refused before it, not a 500', async () => {
      limits(10, new Error('database down'))
      await expectTooSoon(clock('10:09:59.999'), 10)
      expect(errorLog).toHaveBeenCalledTimes(1)
    })

    it('logs an unreadable record by delivery and error code, with no personal data', async () => {
      limits(
        10,
        new PrismaClientKnownRequestError('Invalid call: Maria Papadopoulou, 6900000000', {
          code: 'P2024',
          clientVersion: 'test',
        })
      )
      await expectAccepted(clock('10:10:00.000'))

      expect(errorLog).toHaveBeenCalledTimes(1)
      const logged = JSON.stringify(errorLog.mock.calls)
      expect(logged).toContain(DELIVERY_ID)
      expect(logged).toContain('P2024')
      expect(logged).not.toMatch(/Maria|Papadopoulou|6900000000/)
      expect(logged).not.toContain(COURIER_ID)
    })

    it.each([
      ['refused before', '10:19:59.999', false],
      ['accepted at', '10:20:00.000', true],
    ])('a leave tapped with signal is %s the limit of today and never reads the past one', async (_name, now, allowed) => {
      limits(20, 10)
      jest.setSystemTime(clock(now))

      const leaving = service.leave(DELIVERY_ID, COURIER_ID)
      if (allowed) {
        await expect(leaving).resolves.toEqual({ status: EnumDeliveryStatus.ASSIGNING_COURIER })
      } else {
        await expect(leaving).rejects.toThrow(tooSoonMessage(20))
      }

      expect(mockConfigDomainService.instanceConfig.getWaitLimitMinutes.mock.calls).toEqual([[]])
    })

    it('reads the past limit for a tap age of 0 too: the phone held that request, however briefly', async () => {
      limits(60, 40)
      await expectAccepted(RECEIVED_AT)
    })

    describe('with the real config service over a fake settings record', () => {
      let findChangesSince: jest.Mock

      // The limit went from `before` to `today` at 10:30, after the tap and before its arrival at 10:40. The free
      // minutes changed too, so reading the wrong setting gives a wrong answer.
      function realService(before: number, today: number) {
        const current: Record<string, number> = {
          [ConfigKey.WAIT_LIMIT_MINUTES]: today,
          [ConfigKey.WAIT_PAY_FREE_MINUTES]: 30,
        }
        const rows = [
          { key: ConfigKey.WAIT_PAY_FREE_MINUTES, oldValue: 1, createdAt: clock('10:25:00.000') },
          { key: ConfigKey.WAIT_LIMIT_MINUTES, oldValue: before, createdAt: clock('10:30:00.000') },
        ]
        findChangesSince = jest.fn(async (key: string, since: Date) =>
          rows.filter((row) => row.key === key && row.createdAt.getTime() > since.getTime())
        )
        const configRepository: any = {
          getByKey: jest.fn(async (key: string) => ({ value: String(current[key]), normalizedValue: current[key] })),
        }
        const instanceConfig = new InstanceConfigDomainService(
          configRepository,
          { get: jest.fn() } as any,
          { findChangesSince } as any
        )
        return new LeaveWaitCourierService(
          mockDeliveryRepository,
          new ConfigDomainService(configRepository, instanceConfig),
          mockDeliveryEventService
        )
      }

      it('limit raised from 10 to 20 since the tap: accepted at 10 minutes', async () => {
        await expectAccepted(clock('10:10:00.000'), realService(10, 20))
        expect(errorLog).not.toHaveBeenCalled()
      })

      it('limit raised from 10 to 20 since the tap: refused just before 10 minutes, naming 20', async () => {
        await expectTooSoon(clock('10:09:59.999'), 20, realService(10, 20))
      })

      it('limit lowered from 20 to 10 since the tap: accepted at 10 minutes', async () => {
        await expectAccepted(clock('10:10:00.000'), realService(20, 10))
      })

      it('limit raised before the tap: the raised limit counts, so 10 minutes after a 10:25 arrival is too soon', async () => {
        delivery.arrivedAtPickupAt = clock('10:25:00.000')
        await expectTooSoon(clock('10:35:00.000'), 20, realService(10, 20))
      })

      it('the settings record cannot be read: the limit of today decides and it is logged', async () => {
        const leaveService = realService(10, 20)
        findChangesSince.mockRejectedValue(new Error('database down'))
        await expectTooSoon(clock('10:10:00.000'), 20, leaveService)
        expect(errorLog).toHaveBeenCalledTimes(1)
      })

      it('tapped with signal: the settings record is never read', async () => {
        await realService(10, 20).leave(DELIVERY_ID, COURIER_ID)
        expect(mockDeliveryEventService.leaveWait).toHaveBeenCalledWith(delivery, COURIER_ID, RECEIVED_AT)
        expect(findChangesSince).not.toHaveBeenCalled()
      })
    })
  })
})
