import { TimeWorkedRepository } from './time-worked.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import {
  EnumCourierCompensationReason,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumDistanceUnit,
  EnumEventActor,
} from '@prisma/types'

describe('TimeWorkedRepository (spec 0042 AC-3, AC-12)', () => {
  let repository: TimeWorkedRepository
  let mockPrisma: any

  beforeEach(() => {
    mockPrisma = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      courierStatusChange: {
        aggregate: jest.fn().mockResolvedValue({ _min: { createdAt: new Date('2026-01-01') } }),
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      deliveryEvent: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      delivery: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
      },
      courierCompensation: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    }

    repository = new TimeWorkedRepository(mockPrisma as unknown as PrismaService)
  })

  describe('findRecords withJobDetails (AC-3, AC-12)', () => {
    const rangeStart = new Date('2026-11-20T00:00:00Z')
    const rangeEnd = new Date('2026-11-20T23:59:59Z')

    test('with withJobDetails true, selects only dropoffLocation.area (never street, houseNumber, or city), converts MILES to KM, and returns raw area', async () => {
      // Mock event that links delivery
      mockPrisma.deliveryEvent.findMany.mockImplementation(({ where }: any) => {
        if (where?.type === EnumDeliveryEventType.ACCEPTED) {
          return Promise.resolve([
            { id: 'ev-1', deliveryId: 'del-miles', type: EnumDeliveryEventType.ACCEPTED, courierId: 'c-1', occurredAt: rangeStart, createdAt: rangeStart },
            { id: 'ev-2', deliveryId: 'del-no-area', type: EnumDeliveryEventType.ACCEPTED, courierId: 'c-1', occurredAt: rangeStart, createdAt: rangeStart },
            { id: 'ev-3', deliveryId: 'del-empty-loc', type: EnumDeliveryEventType.ACCEPTED, courierId: 'c-1', occurredAt: rangeStart, createdAt: rangeStart },
          ])
        }
        return Promise.resolve([])
      })

      // Mock delivery.findMany with quote and dropoffLocation (even if street/city exist on the row, only area is read)
      mockPrisma.delivery.findMany.mockResolvedValue([
        {
          id: 'del-miles',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId: 'c-1',
          totalCompensation: 600,
          tips: 100,
          pickupBusinessName: 'Taverna',
          delivery: { distance: 10, distanceUnit: EnumDistanceUnit.MILES }, // 10 miles = 16.0934 km
          dropoffLocation: { area: 'Νεάπολη', street: 'Κουμουνδούρου 20', houseNumber: '20', city: 'Δήμος Βόλου' },
        },
        {
          id: 'del-no-area',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId: 'c-1',
          totalCompensation: 500,
          tips: 0,
          pickupBusinessName: 'Bakery',
          delivery: { distance: 2.5, distanceUnit: EnumDistanceUnit.KILOMETERS },
          dropoffLocation: { area: null, street: 'Κουμουνδούρου 20', houseNumber: '20', city: 'Δήμος Βόλου' },
        },
        {
          id: 'del-empty-loc',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId: 'c-1',
          totalCompensation: 400,
          tips: 0,
          pickupBusinessName: 'Cafe',
          delivery: { distance: 1.2, distanceUnit: EnumDistanceUnit.KILOMETERS },
          dropoffLocation: null,
        },
      ])

      const records = await repository.findRecords({
        courierId: 'c-1',
        windowStart: rangeStart,
        windowEnd: rangeEnd,
        rangeStart,
        rangeEnd,
        withAdminLabels: false,
        withJobDetails: true,
      })

      // Spec 0072: repository selects only `area`, never street, houseNumber, or city.
      expect(mockPrisma.delivery.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            delivery: { select: { distance: true, distanceUnit: true, weatherFee: true } },
            dropoffLocation: { select: { area: true } },
          }),
        })
      )

      expect(records.deliveries).toHaveLength(3)

      const delMiles = records.deliveries.find((d) => d.id === 'del-miles')!
      expect(delMiles.paidKm).toBeCloseTo(16.0934, 4) // MILES converted to KM
      expect(delMiles.dropoffArea).toBe('Νεάπολη')

      const delNoArea = records.deliveries.find((d) => d.id === 'del-no-area')!
      expect(delNoArea.paidKm).toBe(2.5)
      expect(delNoArea.dropoffArea).toBeNull() // never falls back to street or stored city

      const delEmpty = records.deliveries.find((d) => d.id === 'del-empty-loc')!
      expect(delEmpty.paidKm).toBe(1.2)
      expect(delEmpty.dropoffArea).toBeNull()
    })

    test('without withJobDetails (default false), does not query quote or dropoff location, and leaves paidKm and dropoffArea undefined', async () => {
      mockPrisma.deliveryEvent.findMany.mockImplementation(({ where }: any) => {
        if (where?.type === EnumDeliveryEventType.ACCEPTED) {
          return Promise.resolve([
            { id: 'ev-1', deliveryId: 'del-plain', type: EnumDeliveryEventType.ACCEPTED, courierId: 'c-1', occurredAt: rangeStart, createdAt: rangeStart },
          ])
        }
        return Promise.resolve([])
      })

      mockPrisma.delivery.findMany.mockResolvedValue([
        {
          id: 'del-plain',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId: 'c-1',
          totalCompensation: 500,
          tips: 0,
          pickupBusinessName: 'Plain Restaurant',
        },
      ])

      const records = await repository.findRecords({
        courierId: 'c-1',
        windowStart: rangeStart,
        windowEnd: rangeEnd,
        rangeStart,
        rangeEnd,
        withAdminLabels: false,
        withJobDetails: false,
      })

      expect(mockPrisma.delivery.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: {
            id: true,
            status: true,
            courierId: true,
            totalCompensation: true,
            tips: true,
            pickupBusinessName: true,
            cancelledAt: true,
            cancelledFromStatus: true,
          },
        })
      )

      const delPlain = records.deliveries[0]!
      expect(delPlain.paidKm).toBeUndefined()
      expect(delPlain.dropoffArea).toBeUndefined()
    })

    // Row 330: without these two the job of a lost CANCELED event runs on. Both reads must ask for and pass them on.
    test('findRecords and findDeliveryPay select and return cancelledAt and cancelledFromStatus (row 330)', async () => {
      const cancel = { cancelledAt: rangeStart, cancelledFromStatus: EnumDeliveryStatus.PICKED_UP }
      const row = {
        id: 'del-cancelled',
        status: EnumDeliveryStatus.CANCELED,
        courierId: 'c-1',
        totalCompensation: 500,
        tips: 0,
        pickupBusinessName: 'Taverna',
        delivery: { baseFee: 200, distanceFee: 300, distance: 2, distanceUnit: EnumDistanceUnit.KILOMETERS },
        dropoffLocation: null,
        deliveryEvent: [],
        ...cancel,
      }
      // Return only the two columns that were selected, as Prisma does.
      const read = ({ select }: { select: Record<string, unknown> }) => ({
        ...row,
        cancelledAt: select.cancelledAt ? row.cancelledAt : undefined,
        cancelledFromStatus: select.cancelledFromStatus ? row.cancelledFromStatus : undefined,
      })
      mockPrisma.deliveryEvent.findMany.mockResolvedValue([{ deliveryId: 'del-cancelled', courierId: 'c-1' }])
      mockPrisma.delivery.findMany.mockImplementation(async (args: any) => [read(args)])
      mockPrisma.delivery.findUnique.mockImplementation(async (args: any) => read(args))

      for (const withJobDetails of [false, true]) {
        const records = await repository.findRecords({
          courierId: 'c-1',
          windowStart: rangeStart,
          windowEnd: rangeEnd,
          rangeStart,
          rangeEnd,
          withAdminLabels: false,
          withJobDetails,
        })
        expect(records.deliveries[0]).toMatchObject(cancel)
      }
      expect(await repository.findDeliveryPay('del-cancelled')).toMatchObject(cancel)
    })

    // Spec 0068 (AC-4): TimeWorkedRepository is the single read feeding every earnings and statement sum;
    // selecting settledAt is what lets countedCents zero out a settled stop or Reassign payout.
    test('selects settledAt on courierCompensation rows and returns it intact (spec 0068 AC-4)', async () => {
      const settledAt = new Date('2026-11-20T12:30:00Z')
      const storedRow = {
        id: 'comp-settled-1',
        courierId: 'c-1',
        deliveryId: 'del-settled',
        amount: 650,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        waitMinutes: null,
        createdAt: new Date('2026-11-20T10:15:00Z'),
        settledAt,
      }
      // Project only the keys requested in `select`, just as Prisma does, so dropping settledAt loses the field.
      mockPrisma.courierCompensation.findMany.mockImplementation(async ({ select }: { select?: Record<string, boolean> }) => {
        if (!select) return [storedRow]
        const projected: Record<string, unknown> = {}
        for (const [key, included] of Object.entries(select)) {
          if (included && key in storedRow) projected[key] = (storedRow as Record<string, unknown>)[key]
        }
        return [projected]
      })

      const records = await repository.findRecords({
        courierId: 'c-1',
        windowStart: rangeStart,
        windowEnd: rangeEnd,
        rangeStart,
        rangeEnd,
        withAdminLabels: false,
      })

      expect(mockPrisma.courierCompensation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({
            id: true,
            courierId: true,
            deliveryId: true,
            amount: true,
            currencyCode: true,
            reason: true,
            waitMinutes: true,
            createdAt: true,
            settledAt: true,
          }),
        })
      )
      expect(records.compensations).toHaveLength(1)
      expect(records.compensations[0]!.settledAt).toEqual(settledAt)
    })
  })

  describe('findAcceptTimes, findDeliveryPay, findTimelineEvents', () => {
    test('findAcceptTimes returns occurredAt dates for accepted events of delivery', async () => {
      const t1 = new Date('2026-11-20T10:00:00Z')
      const t2 = new Date('2026-11-20T15:00:00Z')
      mockPrisma.deliveryEvent.findMany.mockResolvedValue([
        { occurredAt: t1 },
        { occurredAt: t2 },
      ])

      const result = await repository.findAcceptTimes('c-1', 'del-123')

      expect(mockPrisma.deliveryEvent.findMany).toHaveBeenCalledWith({
        where: {
          deliveryId: 'del-123',
          courierId: 'c-1',
          type: EnumDeliveryEventType.ACCEPTED,
          transitionSuccessful: true,
        },
        select: { occurredAt: true },
        orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      })
      expect(result).toEqual([t1, t2])
    })

    test('findDeliveryPay selects only dropoffLocation.area and returns raw area (or null when unnamed, never street/city)', async () => {
      mockPrisma.delivery.findUnique.mockResolvedValue({
        id: 'del-pay-1',
        status: EnumDeliveryStatus.DROPPED_OFF,
        courierId: 'c-1',
        totalCompensation: 750,
        tips: 50,
        pickupBusinessName: 'Souvlaki Bar',
        delivery: {
          distance: 5,
          distanceUnit: EnumDistanceUnit.KILOMETERS,
          baseFee: 300,
          distanceFee: 450,
        },
        dropoffLocation: {
          area: 'Ανάληψη',
          street: 'Κουμουνδούρου 20',
          houseNumber: '20',
          city: 'Δήμος Βόλου',
        },
        deliveryEvent: [],
      })

      const pay = await repository.findDeliveryPay('del-pay-1')

      expect(mockPrisma.delivery.findUnique).toHaveBeenCalledWith({
        where: { id: 'del-pay-1' },
        select: expect.objectContaining({
          dropoffLocation: { select: { area: true } },
        }),
      })
      expect(pay).not.toBeNull()
      expect(pay!.id).toBe('del-pay-1')
      expect(pay!.pickupName).toBe('Souvlaki Bar')
      expect(pay!.totalCompensation).toBe(750)
      expect(pay!.tips).toBe(50)
      expect(pay!.baseFee).toBe(300)
      expect(pay!.distanceFee).toBe(450)
      expect(pay!.paidKm).toBe(5)
      expect(pay!.dropoffArea).toBe('Ανάληψη')

      // Unnamed location with street/city returns raw null (TimeWorkedService applies the town fallback).
      mockPrisma.delivery.findUnique.mockResolvedValue({
        id: 'del-pay-2',
        status: EnumDeliveryStatus.DROPPED_OFF,
        courierId: 'c-1',
        totalCompensation: 750,
        tips: 0,
        pickupBusinessName: 'Souvlaki Bar',
        delivery: {
          distance: 5,
          distanceUnit: EnumDistanceUnit.KILOMETERS,
          baseFee: 300,
          distanceFee: 450,
        },
        dropoffLocation: {
          area: null,
          street: 'Κουμουνδούρου 20',
          houseNumber: '20',
          city: 'Δήμος Βόλου',
        },
        deliveryEvent: [],
      })
      const unnamed = await repository.findDeliveryPay('del-pay-2')
      expect(unnamed!.dropoffArea).toBeNull()

      // Not found case
      mockPrisma.delivery.findUnique.mockResolvedValue(null)
      const missing = await repository.findDeliveryPay('del-unknown')
      expect(missing).toBeNull()
    })

    test('findTimelineEvents returns timeline event rows without message or amount', async () => {
      const t = new Date('2026-11-20T10:00:00Z')
      mockPrisma.deliveryEvent.findMany.mockResolvedValue([
        {
          id: 'ev-1',
          deliveryId: 'del-tl',
          type: EnumDeliveryEventType.ACCEPTED,
          oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          actor: EnumEventActor.COURIER,
          courierId: 'c-1',
          occurredAt: t,
          createdAt: t,
        },
      ])

      const events = await repository.findTimelineEvents('del-tl')

      expect(mockPrisma.deliveryEvent.findMany).toHaveBeenCalledWith({
        where: {
          deliveryId: 'del-tl',
          transitionSuccessful: true,
        },
        select: {
          id: true,
          deliveryId: true,
          type: true,
          oldStatus: true,
          actor: true,
          courierId: true,
          occurredAt: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })
      expect(events).toHaveLength(1)
      expect(events[0]!.type).toBe(EnumDeliveryEventType.ACCEPTED)
      expect((events[0] as any).message).toBeUndefined()
    })
  })

  // Row 268 (review ruling): time worked names the admin who changed a rider's status by the one label rule,
  // "Name (login)" when a name is set, else the login alone; only the admin view asks for it.
  describe('findRecords withAdminLabels (row 268)', () => {
    const windowStart = new Date('2026-11-20T00:00:00Z')
    const windowEnd = new Date('2026-11-20T23:59:59Z')
    const change = (id: string, adminUserId: string | null, adminUser: unknown) => ({
      id,
      courierId: 'c-1',
      createdAt: new Date('2026-11-20T10:00:00Z'),
      fromStatus: 'ONLINE',
      toStatus: 'OFFLINE',
      cause: adminUserId ? 'ADMIN' : 'RIDER',
      adminUserId,
      adminUser,
    })
    const read = (withAdminLabels: boolean) =>
      repository.findRecords({
        courierId: 'c-1',
        windowStart,
        windowEnd,
        rangeStart: windowStart,
        rangeEnd: windowEnd,
        withAdminLabels,
      })

    test('reads the admin with the display name and labels them "Name (login)", else by the login', async () => {
      mockPrisma.courierStatusChange.findMany.mockResolvedValue([
        change('sc-1', 'admin-1', { id: 'admin-1', email: 'maria@coop.gr', username: 'maria', displayName: 'Maria' }),
        change('sc-2', 'admin-2', { id: 'admin-2', email: null, username: 'babis', displayName: null }),
        change('sc-3', null, null),
      ])

      const records = await read(true)

      expect(mockPrisma.courierStatusChange.findMany.mock.calls[0][0].include).toEqual({
        adminUser: { select: { id: true, email: true, username: true, displayName: true } },
      })
      expect(records.statusChanges.map((c: { adminLabel?: string | null }) => c.adminLabel)).toEqual([
        'Maria (maria@coop.gr)',
        'babis',
        null,
      ])
    })

    test("the rider's own view reads no admin and sends no label", async () => {
      mockPrisma.courierStatusChange.findMany.mockResolvedValue([change('sc-1', 'admin-1', undefined)])

      const records = await read(false)

      expect(mockPrisma.courierStatusChange.findMany.mock.calls[0][0].include).toBeUndefined()
      expect(records.statusChanges[0]).not.toHaveProperty('adminLabel')
    })
  })

  describe('Spec 0112 (AC-16, AC-22): reading harsh weather supplement for matcher and Earnings', () => {
    const windowStart = new Date('2026-12-26T00:00:00Z')
    const windowEnd = new Date('2026-12-26T23:59:59Z')

    test('findRecords with withWeather true reads quote weatherFee and cancellation weatherCents from COURIER_PAID_FOR_CANCELLATION events (AC-22)', async () => {
      mockPrisma.deliveryEvent.findMany.mockImplementation(({ where }: any) => {
        if (where?.type === EnumDeliveryEventType.ACCEPTED) {
          return Promise.resolve([{ deliveryId: 'del-ws', courierId: 'c-1' }])
        }
        if (where?.type === EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION) {
          return Promise.resolve([{ deliveryId: 'del-cancel', messageParams: { amount: 580, weatherCents: 97 } }])
        }
        return Promise.resolve([])
      })
      mockPrisma.delivery.findMany.mockResolvedValue([
        {
          id: 'del-ws',
          status: EnumDeliveryStatus.DROPPED_OFF,
          courierId: 'c-1',
          totalCompensation: 580,
          tips: 0,
          pickupBusinessName: 'Volos Kitchen',
          cancelledAt: null,
          cancelledFromStatus: null,
          delivery: { weatherFee: 97 },
        },
      ])
      mockPrisma.courierCompensation.findMany.mockResolvedValue([
        {
          id: 'comp-c1',
          courierId: 'c-1',
          deliveryId: 'del-cancel',
          amount: 580,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.CANCELLATION,
          waitMinutes: null,
          createdAt: windowStart,
          settledAt: null,
        },
        {
          id: 'comp-w1',
          courierId: 'c-1',
          deliveryId: 'del-ws',
          amount: 100,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.WAITING,
          waitMinutes: 10,
          createdAt: windowStart,
          settledAt: null,
        },
      ])

      const records = await repository.findRecords({
        windowStart,
        windowEnd,
        rangeStart: windowStart,
        rangeEnd: windowEnd,
        withAdminLabels: false,
        withWeather: true,
      })

      expect(records.deliveries[0]?.weatherFee).toBe(97)
      expect(records.compensations.find((c) => c.id === 'comp-c1')?.weatherCents).toBe(97)
      // Non-cancellation compensations never hold a weather supplement.
      expect(records.compensations.find((c) => c.id === 'comp-w1')?.weatherCents).toBeUndefined()
    })

    test('findDeliveryPay returns weatherPercent, weatherFee, cancellationWeatherCents and cancellationPaidRecords (AC-16, row 419)', async () => {
      const paidRecord = { messageParams: { amount: 580, weatherCents: 97 } }
      mockPrisma.delivery.findUnique.mockResolvedValue({
        id: 'del-pay-ws',
        status: EnumDeliveryStatus.CANCELED,
        courierId: 'c-1',
        totalCompensation: 580,
        tips: 0,
        pickupBusinessName: 'Volos Kitchen',
        cancelledAt: windowStart,
        cancelledFromStatus: EnumDeliveryStatus.ACCEPTED,
        delivery: {
          baseFee: 200,
          distanceFee: 283,
          weatherPercent: 20,
          weatherFee: 97,
          distance: 2,
          distanceUnit: EnumDistanceUnit.KILOMETERS,
        },
        dropoffLocation: { area: 'Κέντρο' },
        customerErasedAt: null,
        deliveryEvent: [paidRecord],
      })

      const pay = await repository.findDeliveryPay('del-pay-ws')

      expect(mockPrisma.delivery.findUnique).toHaveBeenCalledWith({
        where: { id: 'del-pay-ws' },
        select: expect.objectContaining({
          deliveryEvent: {
            where: { type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION },
            select: { messageParams: true },
          },
        }),
      })
      expect(pay).toMatchObject({
        baseFee: 200,
        distanceFee: 283,
        weatherPercent: 20,
        weatherFee: 97,
        cancellationWeatherCents: 97,
        cancellationPaidRecords: [paidRecord],
      })
    })

    test('findDeliveryPay keeps a 0-supplement pay record in cancellationPaidRecords while setting cancellationWeatherCents to 0 (row 419)', async () => {
      const zeroRecord = { messageParams: { amount: 483, weatherCents: 0 } }
      mockPrisma.delivery.findUnique.mockResolvedValue({
        id: 'del-pay-zero-ws',
        status: EnumDeliveryStatus.CANCELED,
        courierId: 'c-1',
        totalCompensation: 580,
        tips: 0,
        pickupBusinessName: 'Volos Kitchen',
        cancelledAt: windowStart,
        cancelledFromStatus: EnumDeliveryStatus.ACCEPTED,
        delivery: {
          baseFee: 200,
          distanceFee: 283,
          weatherPercent: 20,
          weatherFee: 97,
          distance: 2,
          distanceUnit: EnumDistanceUnit.KILOMETERS,
        },
        dropoffLocation: { area: 'Κέντρο' },
        customerErasedAt: null,
        deliveryEvent: [zeroRecord],
      })

      const pay = await repository.findDeliveryPay('del-pay-zero-ws')

      expect(pay).toMatchObject({
        weatherFee: 97,
        cancellationWeatherCents: 0,
        cancellationPaidRecords: [zeroRecord],
      })
    })

    test('findRecords with withWeather true ignores 0 or non-object weatherCents in COURIER_PAID_FOR_CANCELLATION events (row 419)', async () => {
      mockPrisma.deliveryEvent.findMany.mockImplementation(({ where }: any) => {
        if (where?.type === EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION) {
          return Promise.resolve([
            { deliveryId: 'del-paid-with', messageParams: { amount: 580, weatherCents: 97 } },
            { deliveryId: 'del-paid-zero', messageParams: { amount: 483, weatherCents: 0 } },
            { deliveryId: 'del-paid-null', messageParams: null },
            { deliveryId: 'del-paid-text', messageParams: 'not-an-object' },
          ])
        }
        return Promise.resolve([])
      })
      mockPrisma.courierCompensation.findMany.mockResolvedValue([
        {
          id: 'c-with',
          courierId: 'c-1',
          deliveryId: 'del-paid-with',
          amount: 580,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.CANCELLATION,
          waitMinutes: null,
          createdAt: windowStart,
          settledAt: null,
        },
        {
          id: 'c-zero',
          courierId: 'c-1',
          deliveryId: 'del-paid-zero',
          amount: 483,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.CANCELLATION,
          waitMinutes: null,
          createdAt: windowStart,
          settledAt: null,
        },
        {
          id: 'c-null',
          courierId: 'c-1',
          deliveryId: 'del-paid-null',
          amount: 483,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.CANCELLATION,
          waitMinutes: null,
          createdAt: windowStart,
          settledAt: null,
        },
        {
          id: 'c-text',
          courierId: 'c-1',
          deliveryId: 'del-paid-text',
          amount: 483,
          currencyCode: 'EUR',
          reason: EnumCourierCompensationReason.CANCELLATION,
          waitMinutes: null,
          createdAt: windowStart,
          settledAt: null,
        },
      ])

      const records = await repository.findRecords({
        windowStart,
        windowEnd,
        rangeStart: windowStart,
        rangeEnd: windowEnd,
        withAdminLabels: false,
        withWeather: true,
      })

      expect(records.compensations.find((c) => c.id === 'c-with')?.weatherCents).toBe(97)
      expect(records.compensations.find((c) => c.id === 'c-zero')?.weatherCents).toBe(0)
      expect(records.compensations.find((c) => c.id === 'c-null')?.weatherCents).toBe(0)
      expect(records.compensations.find((c) => c.id === 'c-text')?.weatherCents).toBe(0)
    })
  })
})
