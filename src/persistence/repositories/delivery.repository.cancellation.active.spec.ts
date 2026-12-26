import {
  EnumCancelledBy,
  EnumCourierCompensationReason,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumFoodOutcome,
  EnumPartnerChargeReason,
  EnumRemovalRequestStatus,
  EnumSplitRequestStatus,
} from '@prisma/types'
import { DeliveryRepository } from './delivery.repository'
import { CourierCompensationRepository } from './courier-compensation.repository'
import { PartnerChargeRepository } from './partner-charge.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { DELIVERY_ONGOING_STATUSES } from 'src/shared-types'

describe('Repositories for Cancellation (Spec 0015 AC-1, AC-6, AC-10)', () => {
  describe('DeliveryRepository.findCancellationsToSettle (AC-10)', () => {
    let repository: DeliveryRepository
    let mockPrisma: any

    beforeEach(() => {
      mockPrisma = {
        delivery: {
          findMany: jest.fn(),
        },
      }
      repository = new DeliveryRepository(mockPrisma as unknown as PrismaService)
    })

    it('where clause keys on cancelledAt (not on status) and contains the exact three OR branches', async () => {
      const from = new Date('2026-10-31T10:00:00Z')
      const to = new Date('2026-11-01T09:59:00Z')

      mockPrisma.delivery.findMany.mockResolvedValueOnce([{ id: 'del-1' }, { id: 'del-2' }])

      const result = await repository.findCancellationsToSettle(from, to, DELIVERY_ONGOING_STATUSES)

      expect(result).toEqual(['del-1', 'del-2'])
      expect(mockPrisma.delivery.findMany).toHaveBeenCalledWith({
        where: {
          cancelledAt: { gte: from, lte: to },
          cancelledFromStatus: { in: DELIVERY_ONGOING_STATUSES },
          OR: [
            {
              courierId: { not: null },
              courierCompensations: { none: { reason: EnumCourierCompensationReason.CANCELLATION } },
            },
            {
              courierId: { not: null },
              deliveryEvent: { none: { type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION } },
            },
            {
              cancelledBy: EnumCancelledBy.RESTAURANT,
              partnerId: { not: null },
              partnerCharges: { none: { reason: EnumPartnerChargeReason.CANCELLATION } },
            },
          ],
        },
        select: { id: true },
        orderBy: { cancelledAt: 'asc' },
        take: 200,
      })

      // Verify that 'status' is NOT in the where clause (keyed on cancelledAt, not on status, so FAILED is covered)
      const calledWhere = mockPrisma.delivery.findMany.mock.calls[0][0].where
      expect(calledWhere).not.toHaveProperty('status')
    })
  })

  describe('DeliveryRepository.findReturnTripsToSettle (Spec 0035, AC-18)', () => {
    let repository: DeliveryRepository
    let mockPrisma: { delivery: { findMany: jest.Mock } }

    beforeEach(() => {
      mockPrisma = {
        delivery: {
          findMany: jest.fn(),
        },
      }
      repository = new DeliveryRepository(mockPrisma as unknown as PrismaService)
    })

    it('queries returned food missing compensation or event, returning plain ids', async () => {
      const from = new Date('2026-11-09T10:00:00.000Z')
      const to = new Date('2026-11-10T10:00:00.000Z')

      mockPrisma.delivery.findMany.mockResolvedValueOnce([{ id: 'del-1' }, { id: 'del-2' }])

      const result = await repository.findReturnTripsToSettle(from, to)

      expect(result).toEqual(['del-1', 'del-2'])
      expect(mockPrisma.delivery.findMany).toHaveBeenCalledWith({
        where: {
          foodOutcome: EnumFoodOutcome.RETURNED,
          foodOutcomeAt: { gte: from, lte: to },
          OR: [
            { courierCompensations: { none: { reason: EnumCourierCompensationReason.RETURN_TRIP } } },
            { deliveryEvent: { none: { type: EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP } } },
          ],
        },
        select: { id: true },
        orderBy: { foodOutcomeAt: 'asc' },
        take: 200,
      })
    })
  })

  describe('DeliveryRepository.findCancelledJobsForCourier (AC-7, AC-11)', () => {
    let repository: DeliveryRepository
    let mockPrisma: any

    beforeEach(() => {
      mockPrisma = {
        delivery: {
          findMany: jest.fn(),
        },
      }
      repository = new DeliveryRepository(mockPrisma as unknown as PrismaService)
    })

    it('queries by courierId, cancelledAt >= since, cancelledFromStatus in ongoing, sorted desc by cancelledAt without id when deliveryId is omitted', async () => {
      const since = new Date('2026-10-31T12:00:00Z')
      mockPrisma.delivery.findMany.mockResolvedValueOnce([])

      await repository.findCancelledJobsForCourier('courier-1', since, DELIVERY_ONGOING_STATUSES)

      expect(mockPrisma.delivery.findMany).toHaveBeenCalledWith({
        where: {
          courierId: 'courier-1',
          cancelledAt: { gte: since },
          cancelledFromStatus: { in: DELIVERY_ONGOING_STATUSES },
        },
        orderBy: { cancelledAt: 'desc' },
        take: 20,
        include: {
          pickupLocation: true,
          delivery: { select: { weatherFee: true } },
          deliveryEvent: {
            where: { type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION },
            select: { messageParams: true },
          },
          courierCompensations: {
            where: {
              courierId: 'courier-1',
              OR: [
                { reason: EnumCourierCompensationReason.CANCELLATION },
                { reason: EnumCourierCompensationReason.WAITING, splitWaitOf: { not: null } },
              ],
            },
          },
          splitRequests: {
            where: { status: EnumSplitRequestStatus.LEFT, courierId: 'courier-1' },
            select: { id: true, waitOwedAt: true },
          },
          removalRequests: {
            where: {
              status: EnumRemovalRequestStatus.APPROVED,
              afterPickup: true,
              paidToRider: false,
              courierId: 'courier-1',
            },
            select: { id: true },
          },
        },
      })
      const calledWhere = mockPrisma.delivery.findMany.mock.calls[0][0].where
      expect(calledWhere).not.toHaveProperty('id')
    })

    it('adds { id: deliveryId } to where clause only when deliveryId is given (spec 0015, agy review)', async () => {
      const since = new Date('2026-10-31T12:00:00Z')
      mockPrisma.delivery.findMany.mockResolvedValueOnce([])

      await repository.findCancelledJobsForCourier('courier-1', since, DELIVERY_ONGOING_STATUSES, 'del-specific-1')

      expect(mockPrisma.delivery.findMany).toHaveBeenCalledWith({
        where: {
          courierId: 'courier-1',
          cancelledAt: { gte: since },
          cancelledFromStatus: { in: DELIVERY_ONGOING_STATUSES },
          id: 'del-specific-1',
        },
        orderBy: { cancelledAt: 'desc' },
        take: 20,
        include: {
          pickupLocation: true,
          delivery: { select: { weatherFee: true } },
          deliveryEvent: {
            where: { type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION },
            select: { messageParams: true },
          },
          courierCompensations: {
            where: {
              courierId: 'courier-1',
              OR: [
                { reason: EnumCourierCompensationReason.CANCELLATION },
                { reason: EnumCourierCompensationReason.WAITING, splitWaitOf: { not: null } },
              ],
            },
          },
          splitRequests: {
            where: { status: EnumSplitRequestStatus.LEFT, courierId: 'courier-1' },
            select: { id: true, waitOwedAt: true },
          },
          removalRequests: {
            where: {
              status: EnumRemovalRequestStatus.APPROVED,
              afterPickup: true,
              paidToRider: false,
              courierId: 'courier-1',
            },
            select: { id: true },
          },
        },
      })
      const calledWhere = mockPrisma.delivery.findMany.mock.calls[0][0].where
      expect(calledWhere.id).toBe('del-specific-1')
    })

    it('Spec 0035 decision 24.5: includes approved, after pickup, unpaid removal requests for this rider only', async () => {
      const since = new Date('2026-10-31T12:00:00Z')
      mockPrisma.delivery.findMany.mockResolvedValueOnce([])

      await repository.findCancelledJobsForCourier('courier-rider-specific', since, DELIVERY_ONGOING_STATUSES)

      const includeArg = mockPrisma.delivery.findMany.mock.calls[0][0].include
      expect(includeArg.removalRequests).toEqual({
        where: {
          status: EnumRemovalRequestStatus.APPROVED,
          afterPickup: true,
          paidToRider: false,
          courierId: 'courier-rider-specific',
        },
        select: { id: true },
      })
    })

    it('findPartnerCharge queries partnerCharge by deliveryId with selected fields', async () => {
      mockPrisma.partnerCharge = { findUnique: jest.fn().mockResolvedValue({ amount: 900, currencyCode: 'EUR' }) }

      const result = await repository.findPartnerCharge('del-1')

      expect(mockPrisma.partnerCharge.findUnique).toHaveBeenCalledWith({
        where: { cancellationOf: 'del-1', waivedAt: null },
        select: { amount: true, currencyCode: true, createdAt: true },
      })
      expect(result).toEqual({ amount: 900, currencyCode: 'EUR' })
    })
  })

  describe('DeliveryRepository.findPaymentsAndCharges (Row 253, Row 419)', () => {
    let repository: DeliveryRepository
    let mockPrisma: {
      courierCompensation: { findMany: jest.Mock }
      partnerCharge: { findMany: jest.Mock }
      delivery: { findUniqueOrThrow: jest.Mock }
    }

    const t1 = new Date('2026-12-13T10:00:00Z')
    const t2 = new Date('2026-12-13T10:15:00Z')
    const t3 = new Date('2026-12-13T10:30:00Z')
    const settledAt = new Date('2026-12-13T10:20:00Z')

    // Small fixture with rows across two deliveries and multiple reasons so any extra reason filter
    // or missing deliveryId scope causes the returned list itself to go wrong.
    const storedCompensations = [
      {
        deliveryId: 'del-target',
        cancellationOf: null,
        reason: EnumCourierCompensationReason.REASSIGNMENT,
        amount: 350,
        currencyCode: 'EUR',
        courierId: 'courier-1',
        settledAt,
        createdAt: t1,
        courier: { firstName: 'Nikos', lastName: 'Papadopoulos' },
      },
      {
        deliveryId: 'del-target',
        cancellationOf: 'del-target',
        reason: EnumCourierCompensationReason.CANCELLATION,
        amount: 500,
        currencyCode: 'EUR',
        courierId: 'courier-2',
        settledAt: null,
        createdAt: t2,
        courier: { firstName: 'Maria', lastName: '' },
      },
      {
        deliveryId: 'del-other',
        cancellationOf: 'del-other',
        reason: EnumCourierCompensationReason.CANCELLATION,
        amount: 900,
        currencyCode: 'EUR',
        courierId: 'courier-3',
        settledAt: null,
        createdAt: t3,
        courier: { firstName: 'Other', lastName: 'Rider' },
      },
    ]

    const storedCharges = [
      {
        deliveryId: 'del-target',
        cancellationOf: null,
        reason: EnumPartnerChargeReason.SPLIT_LEG,
        amount: 250,
        currencyCode: 'EUR',
        createdAt: t1,
      },
      {
        deliveryId: 'del-target',
        cancellationOf: 'del-target',
        reason: EnumPartnerChargeReason.CANCELLATION,
        amount: 700,
        currencyCode: 'EUR',
        createdAt: t2,
      },
      {
        deliveryId: 'del-other',
        cancellationOf: 'del-other',
        reason: EnumPartnerChargeReason.CANCELLATION,
        amount: 999,
        currencyCode: 'EUR',
        createdAt: t3,
      },
    ]

    // Evaluates every key in Prisma's `where` object against the in-memory rows.
    const filterByWhere = <T extends Record<string, unknown>>(rows: T[], where?: Record<string, unknown>) => {
      if (!where) return rows
      return rows.filter((row) => Object.entries(where).every(([key, value]) => row[key] === value))
    }

    beforeEach(() => {
      mockPrisma = {
        courierCompensation: {
          findMany: jest.fn(({ where }) =>
            Promise.resolve(
              filterByWhere(storedCompensations, where).map(({ deliveryId: _d, cancellationOf: _c, ...rest }) => rest)
            )
          ),
        },
        partnerCharge: {
          findMany: jest.fn(({ where }) =>
            Promise.resolve(
              filterByWhere(storedCharges, where).map(({ deliveryId: _d, cancellationOf: _c, ...rest }) => rest)
            )
          ),
        },
        delivery: {
          findUniqueOrThrow: jest.fn(() =>
            Promise.resolve({
              delivery: { weatherFee: 0 },
              deliveryEvent: [],
            })
          ),
        },
      }
      repository = new DeliveryRepository(mockPrisma as unknown as PrismaService)
    })

    it('reads every payment (including REASSIGNMENT with settledAt) and every charge (including SPLIT_LEG) scoped to the one delivery id, oldest first', async () => {
      const result = await repository.findPaymentsAndCharges('del-target')

      // Both Prisma reads must be scoped strictly to { deliveryId } with no reason/cancellationOf filter.
      expect(mockPrisma.courierCompensation.findMany).toHaveBeenCalledWith({
        where: { deliveryId: 'del-target' },
        select: {
          reason: true,
          amount: true,
          currencyCode: true,
          courierId: true,
          settledAt: true,
          createdAt: true,
          courier: { select: { firstName: true, lastName: true } },
        },
        orderBy: { createdAt: 'asc' },
      })
      expect(mockPrisma.partnerCharge.findMany).toHaveBeenCalledWith({
        where: { deliveryId: 'del-target' },
        select: {
          id: true,
          reason: true,
          amount: true,
          currencyCode: true,
          createdAt: true,
          waivedAt: true,
          waivedCause: true,
          waivedByLabel: true,
          waiveReason: true,
          bill: { select: { id: true, reference: true, createdAt: true, month: true } },
        },
        orderBy: { createdAt: 'asc' },
      })

      // Returns both payments for del-target (not del-other), with courierName flattened and nested courier omitted.
      expect(result.payments).toEqual([
        {
          reason: EnumCourierCompensationReason.REASSIGNMENT,
          amount: 350,
          currencyCode: 'EUR',
          courierId: 'courier-1',
          courierName: 'Nikos Papadopoulos',
          settledAt,
          createdAt: t1,
          withoutWeather: false,
        },
        {
          reason: EnumCourierCompensationReason.CANCELLATION,
          amount: 500,
          currencyCode: 'EUR',
          courierId: 'courier-2',
          courierName: 'Maria',
          settledAt: null,
          createdAt: t2,
          withoutWeather: false,
        },
      ])
      expect(result.payments[0]).not.toHaveProperty('courier')

      // Returns both charges for del-target (not del-other): SPLIT_LEG and CANCELLATION.
      expect(result.charges).toEqual([
        {
          reason: EnumPartnerChargeReason.SPLIT_LEG,
          amount: 250,
          currencyCode: 'EUR',
          createdAt: t1,
        },
        {
          reason: EnumPartnerChargeReason.CANCELLATION,
          amount: 700,
          currencyCode: 'EUR',
          createdAt: t2,
        },
      ])
    })

    it('returns empty lists for a delivery id with no payments or charges', async () => {
      const result = await repository.findPaymentsAndCharges('del-none')

      expect(mockPrisma.courierCompensation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { deliveryId: 'del-none' } })
      )
      expect(mockPrisma.partnerCharge.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { deliveryId: 'del-none' } })
      )
      expect(result).toEqual({ payments: [], charges: [] })
    })

    it('sets withoutWeather true on the CANCELLATION payment only and false on every other payment of the same order (row 419)', async () => {
      const allReasons = [
        EnumCourierCompensationReason.CANCELLATION,
        EnumCourierCompensationReason.WAITING,
        EnumCourierCompensationReason.RETURN_TRIP,
        EnumCourierCompensationReason.REASSIGNMENT,
        EnumCourierCompensationReason.REMOVAL,
        EnumCourierCompensationReason.DISPATCH_STOP,
      ]
      mockPrisma.courierCompensation.findMany.mockResolvedValueOnce(
        allReasons.map((reason, index) => ({
          reason,
          amount: 500,
          currencyCode: 'EUR',
          courierId: `courier-${index}`,
          settledAt: null,
          createdAt: new Date(t1.getTime() + index * 1000),
          courier: { firstName: 'Rider', lastName: `${index}` },
        }))
      )
      mockPrisma.partnerCharge.findMany.mockResolvedValueOnce([])
      mockPrisma.delivery.findUniqueOrThrow.mockResolvedValueOnce({
        delivery: { weatherFee: 100 },
        deliveryEvent: [{ messageParams: { amount: 500, weatherCents: 0 } }],
      })

      const result = await repository.findPaymentsAndCharges('del-weather-419')

      expect(mockPrisma.delivery.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: 'del-weather-419' },
        select: {
          delivery: { select: { weatherFee: true } },
          deliveryEvent: {
            where: { type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION },
            select: { messageParams: true },
          },
        },
      })

      const flags = Object.fromEntries(result.payments.map((p) => [p.reason, p.withoutWeather]))
      expect(flags).toEqual({
        [EnumCourierCompensationReason.CANCELLATION]: true,
        [EnumCourierCompensationReason.WAITING]: false,
        [EnumCourierCompensationReason.RETURN_TRIP]: false,
        [EnumCourierCompensationReason.REASSIGNMENT]: false,
        [EnumCourierCompensationReason.REMOVAL]: false,
        [EnumCourierCompensationReason.DISPATCH_STOP]: false,
      })
    })

    it.each([
      ['paid with the supplement', 600, 100, [{ messageParams: { amount: 600, weatherCents: 100 } }]],
      ['no pay record yet', 500, 100, []],
      ['order had no supplement', 500, 0, [{ messageParams: { amount: 500, weatherCents: 0 } }]],
      ['cancellation paid 0', 0, 100, [{ messageParams: { amount: 0, weatherCents: 0 } }]],
    ])('sets withoutWeather false on CANCELLATION when %s (row 419)', async (_label, amount, weatherFee, events) => {
      mockPrisma.courierCompensation.findMany.mockResolvedValueOnce([
        {
          reason: EnumCourierCompensationReason.CANCELLATION,
          amount,
          currencyCode: 'EUR',
          courierId: 'courier-1',
          settledAt: null,
          createdAt: t1,
          courier: { firstName: 'Maria', lastName: 'P' },
        },
      ])
      mockPrisma.partnerCharge.findMany.mockResolvedValueOnce([])
      mockPrisma.delivery.findUniqueOrThrow.mockResolvedValueOnce({
        delivery: { weatherFee },
        deliveryEvent: events,
      })

      const result = await repository.findPaymentsAndCharges('del-weather-false')

      expect(result.payments).toHaveLength(1)
      expect(result.payments[0]!.withoutWeather).toBe(false)
      expect(result.payments[0]!.amount).toBe(amount)
    })
  })

  describe('CourierCompensationRepository (cancellation pay, row 265)', () => {
    let repository: CourierCompensationRepository
    let mockPrisma: any

    beforeEach(() => {
      mockPrisma = {
        courierCompensation: {
          create: jest.fn(),
          findUnique: jest.fn(),
        },
      }
      repository = new CourierCompensationRepository(mockPrisma as unknown as PrismaService)
    })

    const input = {
      amount: 800,
      currencyCode: 'EUR',
      reason: EnumCourierCompensationReason.CANCELLATION,
      policy: 'FULL_COMPENSATION',
      courierId: 'courier-1',
      deliveryId: 'del-1',
      cancellationOf: 'del-1',
    }

    it('create writes through the transaction client when given, so row and event commit together', async () => {
      const tx = { courierCompensation: { create: jest.fn().mockResolvedValueOnce({ id: 'comp-1', ...input }) } }

      const result = await repository.create(input, tx as any)

      expect(result).toEqual({ id: 'comp-1', ...input })
      expect(tx.courierCompensation.create).toHaveBeenCalledWith({ data: input })
      expect(mockPrisma.courierCompensation.create).not.toHaveBeenCalled()
    })

    it('findCancellationAward looks up the row by cancellationOf', async () => {
      mockPrisma.courierCompensation.findUnique.mockResolvedValueOnce({ id: 'comp-existing', ...input })

      const result = await repository.findCancellationAward('del-1')

      expect(mockPrisma.courierCompensation.findUnique).toHaveBeenCalledWith({
        where: { cancellationOf: 'del-1' },
      })
      expect(result).toEqual({ id: 'comp-existing', ...input })
    })
  })

  // Spec 0110 (AC-8): one transaction that locks the delivery, looks, and only then writes.
  describe('PartnerChargeRepository.createOnce (AC-6)', () => {
    let repository: PartnerChargeRepository
    let mockTx: any

    const input = {
      partnerId: 'part-1',
      deliveryId: 'del-1',
      amount: 1200,
      currencyCode: 'EUR',
      reason: EnumPartnerChargeReason.CANCELLATION,
    }

    beforeEach(() => {
      mockTx = {
        delivery: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
        partnerCharge: { create: jest.fn(), findUnique: jest.fn().mockResolvedValue(null) },
      }
      const mockPrisma = { $transaction: (work: (tx: unknown) => unknown) => work(mockTx) }
      repository = new PartnerChargeRepository(mockPrisma as unknown as PrismaService)
    })

    it('creates and returns partner charge on success', async () => {
      mockTx.partnerCharge.create.mockResolvedValueOnce({ id: 'charge-1', ...input })

      const result = await repository.createOnce(input)

      expect(result).toEqual({ id: 'charge-1', ...input })
      expect(mockTx.partnerCharge.create).toHaveBeenCalledWith({ data: { ...input, cancellationOf: 'del-1' } })
    })

    it('returns the existing charge and writes no second one', async () => {
      mockTx.partnerCharge.findUnique.mockResolvedValueOnce({ id: 'charge-existing', ...input })

      const result = await repository.createOnce(input)

      expect(mockTx.partnerCharge.findUnique).toHaveBeenCalledWith({ where: { cancellationOf: 'del-1' } })
      expect(mockTx.partnerCharge.create).not.toHaveBeenCalled()
      expect(result).toEqual({ id: 'charge-existing', ...input })
    })

    it('passes a database error on', async () => {
      mockTx.partnerCharge.create.mockRejectedValueOnce(new Error('Database unavailable'))

      await expect(repository.createOnce(input)).rejects.toThrow('Database unavailable')
    })
  })
})
