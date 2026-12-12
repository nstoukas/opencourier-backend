import { EnumCourierStatus, EnumDeliveryEventType, EnumDeliveryStatus, Prisma } from '@prisma/types'
import { DISPATCH_MAP_POSITION_MAX_AGE_MINUTES } from 'src/constants'
import { buildCards } from 'src/services/dispatch-board/dispatch-board'
import { DELIVERY_ONGOING_STATUSES } from 'src/shared-types'
import { PrismaService } from '../../services/prisma/prisma.service'
import { freshPositionCondition } from './courier.repository'
import { DispatchBoardRepository } from './dispatch-board.repository'

describe('DispatchBoardRepository (spec 0034)', () => {
  let repository: DispatchBoardRepository
  let mockPrisma: {
    delivery: { findMany: jest.Mock }
    deliveryEvent: { findMany: jest.Mock }
    $queryRaw: jest.Mock
  }

  beforeEach(() => {
    mockPrisma = {
      delivery: { findMany: jest.fn() },
      deliveryEvent: { findMany: jest.fn() },
      $queryRaw: jest.fn(),
    }
    repository = new DispatchBoardRepository(mockPrisma as unknown as PrismaService)
  })

  describe('findLiveDeliveries', () => {
    test('queries ASSIGNING_COURIER plus all ongoing statuses with LIVE_DELIVERY_SELECT', async () => {
      const mockResult = [{ id: 'del-1', status: EnumDeliveryStatus.ASSIGNING_COURIER }]
      mockPrisma.delivery.findMany.mockResolvedValue(mockResult)

      const result = await repository.findLiveDeliveries()

      expect(mockPrisma.delivery.findMany).toHaveBeenCalledWith({
        where: {
          status: { in: [EnumDeliveryStatus.ASSIGNING_COURIER, ...DELIVERY_ONGOING_STATUSES] },
        },
        select: expect.objectContaining({
          id: true,
          status: true,
          courierId: true,
          matchedCourierId: true,
          offeredAt: true,
          offerExpiresAt: true,
          orderReference: true,
          pickupBusinessName: true,
          dropoffName: true,
          dropoffBusinessName: true,
          createdAt: true,
          readyAt: true,
          foodReadyAt: true,
          promisedReadyAt: true,
          undispatchedAt: true,
          pickupLocation: { select: { latitude: true, longitude: true } },
          courier: { select: { firstName: true, lastName: true } },
        }),
      })
      expect(result).toBe(mockResult)
    })
  })

  describe('findDroppedOffBetween (AC-2)', () => {
    type StoredDeliveryEvent = {
      deliveryId: string
      type: EnumDeliveryEventType
      oldStatus: EnumDeliveryStatus | null
      newStatus: EnumDeliveryStatus
      transitionSuccessful: boolean
      occurredAt: Date
      delivery: { createdAt: Date }
    }

    // Evaluates the Prisma `where` and `distinct` clauses against in-memory rows the way PostgreSQL does:
    // Prisma compiles `{ not: X }` to SQL `<> X`, so a row with `oldStatus: null` does not match.
    const evaluateFindMany = (
      storedEvents: StoredDeliveryEvent[],
      { where = {}, distinct }: { where?: Record<string, any>; distinct?: string[] }
    ): StoredDeliveryEvent[] => {
      const matched = storedEvents.filter((row) => {
        if (where.oldStatus !== undefined) {
          if (typeof where.oldStatus === 'object' && where.oldStatus !== null && 'not' in where.oldStatus) {
            if (row.oldStatus === null || row.oldStatus === where.oldStatus.not) return false
          } else if (row.oldStatus !== where.oldStatus) {
            return false
          }
        }
        if (where.type !== undefined && row.type !== where.type) return false
        if (where.newStatus !== undefined && row.newStatus !== where.newStatus) return false
        if (where.transitionSuccessful !== undefined && row.transitionSuccessful !== where.transitionSuccessful) {
          return false
        }
        if (where.occurredAt?.gte && row.occurredAt < where.occurredAt.gte) return false
        if (where.occurredAt?.lt && row.occurredAt >= where.occurredAt.lt) return false
        return true
      })
      if (Array.isArray(distinct) && distinct.includes('deliveryId')) {
        const seen = new Set<string>()
        return matched.filter((row) => {
          if (seen.has(row.deliveryId)) return false
          seen.add(row.deliveryId)
          return true
        })
      }
      return matched
    }

    test('queries moves into DROPPED_OFF distinct by deliveryId and maps createdAt from delivery relation', async () => {
      const start = new Date('2026-11-08T22:00:00.000Z')
      const end = new Date('2026-11-09T22:00:00.000Z')
      const mockEvents = [
        {
          deliveryId: 'del-1',
          occurredAt: new Date('2026-11-09T10:30:00.000Z'),
          delivery: { createdAt: new Date('2026-11-09T10:00:00.000Z') },
        },
      ]
      mockPrisma.deliveryEvent.findMany.mockResolvedValue(mockEvents)

      const result = await repository.findDroppedOffBetween(start, end)

      expect(mockPrisma.deliveryEvent.findMany).toHaveBeenCalledWith({
        where: {
          oldStatus: { not: EnumDeliveryStatus.DROPPED_OFF },
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: { gte: start, lt: end },
        },
        distinct: ['deliveryId'],
        select: {
          deliveryId: true,
          occurredAt: true,
          delivery: { select: { createdAt: true } },
        },
      })
      expect(result).toEqual([
        {
          deliveryId: 'del-1',
          occurredAt: new Date('2026-11-09T10:30:00.000Z'),
          createdAt: new Date('2026-11-09T10:00:00.000Z'),
        },
      ])
    })

    // Spec 0068 review: COURIER_PAY_SETTLED saves oldStatus=newStatus=DROPPED_OFF with its own occurredAt.
    // A settle running on another day (e.g. via the minute sweep after midnight) must not count in today's board total.
    test('delivered count leaves out a COURIER_PAY_SETTLED row saved on another day (spec 0068 review)', async () => {
      const start = new Date('2026-11-08T22:00:00.000Z')
      const end = new Date('2026-11-09T22:00:00.000Z')
      const now = new Date('2026-11-09T14:00:00.000Z')

      const storedEvents: StoredDeliveryEvent[] = [
        // Delivered yesterday (before start), settled today (inside [start, end))
        {
          deliveryId: 'del-yesterday',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-11-08T21:55:00.000Z'),
          delivery: { createdAt: new Date('2026-11-08T21:30:00.000Z') },
        },
        {
          deliveryId: 'del-yesterday',
          type: EnumDeliveryEventType.COURIER_PAY_SETTLED,
          oldStatus: EnumDeliveryStatus.DROPPED_OFF,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-11-09T00:05:00.000Z'),
          delivery: { createdAt: new Date('2026-11-08T21:30:00.000Z') },
        },
        // Delivered today (inside [start, end))
        {
          deliveryId: 'del-today',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-11-09T10:30:00.000Z'),
          delivery: { createdAt: new Date('2026-11-09T10:00:00.000Z') },
        },
      ]

      mockPrisma.deliveryEvent.findMany.mockImplementation(async (args) => evaluateFindMany(storedEvents, args))

      const delivered = await repository.findDroppedOffBetween(start, end)
      const cards = buildCards([], [], delivered, now)

      expect(delivered.map((d) => d.deliveryId)).toEqual(['del-today'])
      expect(cards.deliveredToday.total).toBe(1)
      expect(cards.deliveredToday.medianMinutes).toBe(30)
    })

    // Row 222: later records saved on an already-dropped-off delivery (e.g. a product report, its resolution,
    // or a payout settle) carry oldStatus=DROPPED_OFF and newStatus=DROPPED_OFF and must never inflate count or median.
    test('leaves out later reports (PRODUCT_REPORTED, PRODUCT_REPORT_RESOLVED, COURIER_PAY_SETTLED) on an old delivery and keeps deliveredToday total and median unchanged (row 222)', async () => {
      const start = new Date('2026-12-11T22:00:00.000Z')
      const end = new Date('2026-12-12T22:00:00.000Z')
      const now = new Date('2026-12-12T14:00:00.000Z')

      const storedEvents: StoredDeliveryEvent[] = [
        // Old delivery from 19 Nov (row 214 scenario): dropped off weeks ago, then reported/resolved/settled today
        {
          deliveryId: 'del-nov-19',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-11-19T12:25:00.000Z'),
          delivery: { createdAt: new Date('2026-11-19T12:00:00.000Z') },
        },
        {
          deliveryId: 'del-nov-19',
          type: EnumDeliveryEventType.PRODUCT_REPORTED,
          oldStatus: EnumDeliveryStatus.DROPPED_OFF,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-12T10:00:00.000Z'),
          delivery: { createdAt: new Date('2026-11-19T12:00:00.000Z') },
        },
        {
          deliveryId: 'del-nov-19',
          type: EnumDeliveryEventType.PRODUCT_REPORT_RESOLVED,
          oldStatus: EnumDeliveryStatus.DROPPED_OFF,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-12T10:15:00.000Z'),
          delivery: { createdAt: new Date('2026-11-19T12:00:00.000Z') },
        },
        {
          deliveryId: 'del-nov-19',
          type: EnumDeliveryEventType.COURIER_PAY_SETTLED,
          oldStatus: EnumDeliveryStatus.DROPPED_OFF,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-12T10:30:00.000Z'),
          delivery: { createdAt: new Date('2026-11-19T12:00:00.000Z') },
        },
        // Yesterday's delivery that gets a PRODUCT_REPORTED today
        {
          deliveryId: 'del-yesterday',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-11T21:50:00.000Z'),
          delivery: { createdAt: new Date('2026-12-11T21:20:00.000Z') },
        },
        {
          deliveryId: 'del-yesterday',
          type: EnumDeliveryEventType.PRODUCT_REPORTED,
          oldStatus: EnumDeliveryStatus.DROPPED_OFF,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-12T09:00:00.000Z'),
          delivery: { createdAt: new Date('2026-12-11T21:20:00.000Z') },
        },
        // Today's real drop-off: 25 minutes door to door
        {
          deliveryId: 'del-today',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-12T11:25:00.000Z'),
          delivery: { createdAt: new Date('2026-12-12T11:00:00.000Z') },
        },
      ]

      mockPrisma.deliveryEvent.findMany.mockImplementation(async (args) => evaluateFindMany(storedEvents, args))

      const delivered = await repository.findDroppedOffBetween(start, end)
      const cards = buildCards([], [], delivered, now)

      expect(delivered.map((d) => d.deliveryId)).toEqual(['del-today'])
      expect(cards.deliveredToday.total).toBe(1)
      expect(cards.deliveredToday.medianMinutes).toBe(25)
    })

    // Row 222: when no delivery was dropped off today and only an old delivery got a report,
    // deliveredToday must stay at total 0 and medianMinutes null (not 1 and 32161 min).
    test('returns 0 total and null medianMinutes when today has only a later PRODUCT_REPORTED on an old delivery (row 222)', async () => {
      const start = new Date('2026-12-11T22:00:00.000Z')
      const end = new Date('2026-12-12T22:00:00.000Z')
      const now = new Date('2026-12-12T14:00:00.000Z')

      const storedEvents: StoredDeliveryEvent[] = [
        {
          deliveryId: 'del-nov-19',
          type: EnumDeliveryEventType.PRODUCT_REPORTED,
          oldStatus: EnumDeliveryStatus.DROPPED_OFF,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-12T10:00:00.000Z'),
          delivery: { createdAt: new Date('2026-11-19T12:00:00.000Z') },
        },
      ]

      mockPrisma.deliveryEvent.findMany.mockImplementation(async (args) => evaluateFindMany(storedEvents, args))

      const delivered = await repository.findDroppedOffBetween(start, end)
      const cards = buildCards([], [], delivered, now)

      expect(delivered).toEqual([])
      expect(cards.deliveredToday.total).toBe(0)
      expect(cards.deliveredToday.medianMinutes).toBeNull()
    })

    // Row 222: the rule is the move into DROPPED_OFF (oldStatus !== DROPPED_OFF, newStatus === DROPPED_OFF),
    // not the event type, so a non-DROPPED_OFF event type that performs that transition still counts.
    test('counts an event whose type is not DROPPED_OFF when it moves the delivery into DROPPED_OFF (row 222)', async () => {
      const start = new Date('2026-12-11T22:00:00.000Z')
      const end = new Date('2026-12-12T22:00:00.000Z')
      const now = new Date('2026-12-12T14:00:00.000Z')

      const storedEvents: StoredDeliveryEvent[] = [
        {
          deliveryId: 'del-fulfilled',
          type: EnumDeliveryEventType.FULFILLED,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-12T12:20:00.000Z'),
          delivery: { createdAt: new Date('2026-12-12T12:00:00.000Z') },
        },
      ]

      mockPrisma.deliveryEvent.findMany.mockImplementation(async (args) => evaluateFindMany(storedEvents, args))

      const delivered = await repository.findDroppedOffBetween(start, end)
      const cards = buildCards([], [], delivered, now)

      expect(delivered.map((d) => d.deliveryId)).toEqual(['del-fulfilled'])
      expect(cards.deliveredToday.total).toBe(1)
      expect(cards.deliveredToday.medianMinutes).toBe(20)
    })

    // Row 222: each delivery counts once, even if two qualifying moves into DROPPED_OFF exist in the window.
    test('counts a delivery only once when two qualifying moves into DROPPED_OFF exist for the same delivery (row 222)', async () => {
      const start = new Date('2026-12-11T22:00:00.000Z')
      const end = new Date('2026-12-12T22:00:00.000Z')
      const now = new Date('2026-12-12T14:00:00.000Z')

      const storedEvents: StoredDeliveryEvent[] = [
        {
          deliveryId: 'del-dup',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-12T10:20:00.000Z'),
          delivery: { createdAt: new Date('2026-12-12T10:00:00.000Z') },
        },
        {
          deliveryId: 'del-dup',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.ON_THE_WAY,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-12T10:50:00.000Z'),
          delivery: { createdAt: new Date('2026-12-12T10:00:00.000Z') },
        },
      ]

      mockPrisma.deliveryEvent.findMany.mockImplementation(async (args) => evaluateFindMany(storedEvents, args))

      const delivered = await repository.findDroppedOffBetween(start, end)
      const cards = buildCards([], [], delivered, now)

      expect(delivered.map((d) => d.deliveryId)).toEqual(['del-dup'])
      expect(cards.deliveredToday.total).toBe(1)
      expect(cards.deliveredToday.medianMinutes).toBe(20)
    })

    // Row 222: verifies every remaining clause of the filter (newStatus, transitionSuccessful, null oldStatus, [start, end)).
    test('excludes non-DROPPED_OFF newStatus, failed transitions, null oldStatus, and events outside [start, end) (row 222)', async () => {
      const start = new Date('2026-12-11T22:00:00.000Z')
      const end = new Date('2026-12-12T22:00:00.000Z')

      const storedEvents: StoredDeliveryEvent[] = [
        // Exact start boundary is included (gte)
        {
          deliveryId: 'del-at-start',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.PICKED_UP,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-11T22:00:00.000Z'),
          delivery: { createdAt: new Date('2026-12-11T21:40:00.000Z') },
        },
        // 1ms before start is excluded
        {
          deliveryId: 'del-before-start',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.PICKED_UP,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-11T21:59:59.999Z'),
          delivery: { createdAt: new Date('2026-12-11T21:30:00.000Z') },
        },
        // Exact end boundary is excluded (lt)
        {
          deliveryId: 'del-at-end',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.PICKED_UP,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-12T22:00:00.000Z'),
          delivery: { createdAt: new Date('2026-12-12T21:40:00.000Z') },
        },
        // Failed transition into DROPPED_OFF is excluded
        {
          deliveryId: 'del-failed',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: false,
          occurredAt: new Date('2026-12-12T10:00:00.000Z'),
          delivery: { createdAt: new Date('2026-12-12T09:40:00.000Z') },
        },
        // Transition to a non-DROPPED_OFF status is excluded
        {
          deliveryId: 'del-on-the-way',
          type: EnumDeliveryEventType.ON_THE_WAY,
          oldStatus: EnumDeliveryStatus.PICKED_UP,
          newStatus: EnumDeliveryStatus.ON_THE_WAY,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-12T10:00:00.000Z'),
          delivery: { createdAt: new Date('2026-12-12T09:45:00.000Z') },
        },
        // Null oldStatus does not satisfy SQL `oldStatus <> 'DROPPED_OFF'`
        {
          deliveryId: 'del-null-old',
          type: EnumDeliveryEventType.DROPPED_OFF,
          oldStatus: null,
          newStatus: EnumDeliveryStatus.DROPPED_OFF,
          transitionSuccessful: true,
          occurredAt: new Date('2026-12-12T10:00:00.000Z'),
          delivery: { createdAt: new Date('2026-12-12T09:40:00.000Z') },
        },
      ]

      mockPrisma.deliveryEvent.findMany.mockImplementation(async (args) => evaluateFindMany(storedEvents, args))

      const delivered = await repository.findDroppedOffBetween(start, end)

      expect(delivered.map((d) => d.deliveryId)).toEqual(['del-at-start'])
    })
  })

  describe('findWorkingCouriers (AC-11, AC-12 freshness in SQL)', () => {
    test('builds SQL querying only ONLINE and LAST_CALL, with freshness interval and ST_X / ST_Y coordinates', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([
        {
          id: 'courier-1',
          name: 'Nikos Papastamou',
          status: 'ONLINE',
          busy: true,
          latitude: 39.362,
          longitude: 22.942,
          reachable: true,
        },
      ])

      const result = await repository.findWorkingCouriers(0)

      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1)
      const sqlObj = mockPrisma.$queryRaw.mock.calls[0]?.[0] as Prisma.Sql
      // SQL text reconstruction from Prisma.sql
      const sqlText = sqlObj.strings.join(' ? ')

      // 1. Freshness rule: checks currentLocation is not null and currentLocationAt within max age
      expect(sqlText).toContain('"currentLocation" IS NOT NULL')
      expect(sqlText).toContain('"currentLocationAt" >= (NOW() AT TIME ZONE \'UTC\') - make_interval(mins =>')
      expect(sqlText).toContain('::int)')
      // Verify DISPATCH_MAP_POSITION_MAX_AGE_MINUTES value (5 minutes) is passed in SQL values
      expect(sqlObj.values).toContain(DISPATCH_MAP_POSITION_MAX_AGE_MINUTES)
      expect(DISPATCH_MAP_POSITION_MAX_AGE_MINUTES).toBe(5)

      // 2. Only ONLINE and LAST_CALL couriers are queried; OFFLINE couriers are never queried
      expect(sqlText).toContain('WHERE "Courier"."status"::text IN (')
      expect(sqlObj.values).toContain(EnumCourierStatus.ONLINE)
      expect(sqlObj.values).toContain(EnumCourierStatus.LAST_CALL)
      expect(sqlObj.values).not.toContain(EnumCourierStatus.OFFLINE)

      // 3. Busy matcher subquery is embedded
      expect(sqlText).toContain('EXISTS (')

      // 4. Spatial extractors ST_X and ST_Y
      expect(sqlText).toContain('ST_Y("currentLocation")')
      expect(sqlText).toContain('ST_X("currentLocation")')

      // Note on what a unit test mock cannot prove:
      // The mock asserts the exact SQL template string and bound parameters, but only a live PostgreSQL/PostGIS database
      // can prove that `ST_X`, `ST_Y`, and `make_interval(mins => 5::int)` execute successfully against PostGIS geometry.
      expect(result).toHaveLength(1)
      expect(result[0]?.id).toBe('courier-1')
      expect(result[0]?.busy).toBe(true)
      expect(result[0]?.latitude).toBe(39.362)
      expect(result[0]?.longitude).toBe(22.942)
    })

    test('preserves null latitude and longitude when database returns null for stale or missing positions', async () => {
      // When CASE WHEN condition fails in DB (e.g. position is 6 minutes old or null), DB returns null
      mockPrisma.$queryRaw.mockResolvedValue([
        {
          id: 'courier-stale',
          name: 'Elena Rider',
          status: 'ONLINE',
          busy: false,
          latitude: null,
          longitude: null,
          reachable: false,
        },
      ])

      const result = await repository.findWorkingCouriers(0)

      expect(result[0]?.latitude).toBeNull()
      expect(result[0]?.longitude).toBeNull()
    })

    test('a rider in an active SOS is busy: SQL text combines delivery and active SOS subqueries with OR (spec 0022 AC-7, decision 90.3)', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([])

      await repository.findWorkingCouriers(0)

      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1)
      const sqlObj = mockPrisma.$queryRaw.mock.calls[0]?.[0] as Prisma.Sql
      const sqlText = sqlObj.strings.join(' ? ')

      // 1. Delivery busy subquery must be present
      expect(sqlText).toContain('FROM "Delivery"')
      expect(sqlText).toContain('"Delivery"."courierId" = "Courier"."id"')
      expect(sqlText).toContain('"Delivery"."matchedCourierId" = "Courier"."id"')

      // 2. Active SOS subquery must be present (activeSosCourierSubQuery)
      expect(sqlText).toContain('FROM "SosIncident"')
      expect(sqlText).toContain('"SosIncident"."courierId" = "Courier"."id"')
      expect(sqlText).toContain('"SosIncident"."closedAt" IS NULL')
      expect(sqlText).toContain('"SosIncident"."safeAt" IS NULL')
      expect(sqlText).toContain('"SosIncident"."falseAlarmAt" IS NULL')

      // 3. Must combine busy subquery and active SOS subquery with OR:
      // (EXISTS (busy) OR EXISTS (activeSos)) AS "busy"
      expect(sqlText).toMatch(
        /\(EXISTS\s*\([\s\S]*FROM "Delivery"[\s\S]*\)\s+OR\s+EXISTS\s*\([\s\S]*FROM "SosIncident"[\s\S]*\)\)\s*AS\s*"busy"/
      )

      // 4. Must NOT combine them with AND:
      expect(sqlText).not.toMatch(
        /\(EXISTS\s*\([\s\S]*FROM "Delivery"[\s\S]*\)\s+AND\s+EXISTS\s*\([\s\S]*FROM "SosIncident"[\s\S]*\)\)\s*AS\s*"busy"/
      )

      // Note on what a unit test mock cannot prove:
      // The unit test verifies the exact SQL template text produced by Prisma.sql and parameter bindings.
      // What a mock cannot prove is that the raw SQL syntax (such as PostgreSQL's correlated EXISTS subqueries,
      // PostGIS ST_X/ST_Y functions, and make_interval) executes without error against a live PostGIS database,
      // and that PostgreSQL actually returns busy: true when an active SOS incident exists for that courier.
    })
  })

  // Row 221: The Dispatch board counts only riders matching can reach
  describe('findWorkingCouriers - reachable column and positionMaxAgeMinutes (row 221)', () => {
    // Extracts only the `reachable` SELECT expression so assertions do not accidentally match the map's
    // separate 5-minute `latitude`/`longitude` freshness check earlier in the same query.
    const extractReachableExpr = (sql: string): string => {
      const match = sql.match(/AS\s+"longitude",\s*([\s\S]*?)\s*AS\s+"reachable"/)
      expect(match).not.toBeNull()
      return match![1]!
    }

    test('when positionMaxAgeMinutes is 0 (off), selects reachable using currentLocation IS NOT NULL with no age condition', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([])

      await repository.findWorkingCouriers(0)

      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1)
      const sqlObj = mockPrisma.$queryRaw.mock.calls[0]?.[0] as Prisma.Sql
      const sqlText = sqlObj.strings.join(' ? ')

      expect(sqlText).toContain('AS "reachable"')
      const reachableExpr = extractReachableExpr(sqlText)
      expect(reachableExpr).toContain('"currentLocation" IS NOT NULL')
      // Setting is off: freshPositionCondition(0) returns Prisma.empty, so no age check appears in reachable.
      expect(reachableExpr).not.toContain('currentLocationAt')
      expect(reachableExpr).not.toContain('make_interval')
      expect(sqlObj.values).not.toContain(0)
    })

    test('when positionMaxAgeMinutes is positive, embeds freshPositionCondition(age) into the reachable column', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([])
      // Use 15 (distinct from DISPATCH_MAP_POSITION_MAX_AGE_MINUTES = 5) so we prove the setting itself is bound.
      const maxAgeMinutes = 15

      await repository.findWorkingCouriers(maxAgeMinutes)

      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1)
      const sqlObj = mockPrisma.$queryRaw.mock.calls[0]?.[0] as Prisma.Sql
      const sqlText = sqlObj.strings.join(' ? ')

      const reachableExpr = extractReachableExpr(sqlText)
      const expectedCondition = freshPositionCondition(maxAgeMinutes).strings.join(' ? ')

      expect(reachableExpr).toContain('"currentLocation" IS NOT NULL')
      // Must embed the exact same SQL fragment every automatic rider read uses (row 209).
      expect(reachableExpr).toContain(expectedCondition)
      expect(reachableExpr).toContain('AND "currentLocationAt" >= (NOW() AT TIME ZONE \'UTC\') - make_interval(mins =>')
      expect(reachableExpr).toContain('::int)')
      expect(sqlObj.values).toContain(maxAgeMinutes)
      // Because freshPositionCondition begins with a `--` SQL comment, a newline must precede the closing `)`.
      // Row 221 review: the expression now closes with COALESCE's `, false)`, still on its own line.
      expect(reachableExpr).toMatch(/::int\)\s*\n\s*,\s*false\)$/)
    })

    test('when positionMaxAgeMinutes is negative, treats it as off with no age condition in reachable', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([])

      await repository.findWorkingCouriers(-10)

      const sqlObj = mockPrisma.$queryRaw.mock.calls[0]?.[0] as Prisma.Sql
      const sqlText = sqlObj.strings.join(' ? ')
      const reachableExpr = extractReachableExpr(sqlText)

      expect(reachableExpr).toContain('"currentLocation" IS NOT NULL')
      expect(reachableExpr).not.toContain('currentLocationAt')
      expect(reachableExpr).not.toContain('make_interval')
      expect(sqlObj.values).not.toContain(-10)
    })

    test('returns the reachable flag from PostgreSQL rows intact for both reachable and unreachable riders', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([
        {
          id: 'c-reachable',
          name: 'Nikos P',
          status: EnumCourierStatus.ONLINE,
          busy: false,
          latitude: 39.362,
          longitude: 22.942,
          reachable: true,
        },
        {
          id: 'c-unreachable',
          name: 'Kostas M',
          status: EnumCourierStatus.ONLINE,
          busy: false,
          latitude: null,
          longitude: null,
          reachable: false,
        },
      ])

      const result = await repository.findWorkingCouriers(10)

      expect(result).toHaveLength(2)
      expect(result[0]?.reachable).toBe(true)
      expect(result[1]?.reachable).toBe(false)
    })
  })
})
