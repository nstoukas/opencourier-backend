import { EnumDeliveryStatus, Prisma } from '@prisma/types'
import { PrismaService } from 'src/services/prisma/prisma.service'
import {
  CourierRepository,
  freshPositionCondition,
  stalePositionCondition,
} from './courier.repository'

// Spec 0066 (row 209), AC-1 & AC-3:
// - freshPositionCondition adds the dispatch board's UTC interval filter only when minutes > 0.
// - nearestAvailableRows (used by nearest, fairness, road-time and quotes), findMostSeniorAvailableCourier,
//   and findAddOnCandidates (with qualified "Courier"."currentLocationAt") all include it.
// - countLeftOutForPosition shares freeRiderConditions with nearestAvailableRows and adds stalePositionCondition
//   (IS NULL OR older than N minutes), returning 0 without querying when the setting is 0.
describe('CourierRepository - stale position matching and count (Spec 0066, AC-1 & AC-3)', () => {
  let repository: CourierRepository
  let mockPrisma: {
    $queryRaw: jest.Mock
    courier: { findUniqueOrThrow: jest.Mock }
  }

  const volosPickup = { latitude: 39.3621, longitude: 22.9421 }

  // Joins the SQL template chunks of a Prisma.Sql object into one searchable string.
  const sqlTextOf = (fragment: Prisma.Sql): string => fragment.strings.join(' ? ')

  beforeEach(() => {
    mockPrisma = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      courier: { findUniqueOrThrow: jest.fn() },
    }
    repository = new CourierRepository(mockPrisma as unknown as PrismaService)
  })

  describe('freshPositionCondition (AC-1)', () => {
    it.each([undefined, 0, -1, -10])('returns Prisma.empty when maxAgeMinutes is %p', (minutes) => {
      const fragment = freshPositionCondition(minutes)
      expect(fragment).toEqual(Prisma.empty)
      expect(sqlTextOf(fragment).trim()).toBe('')
      expect(fragment.values).toEqual([])
    })

    it('adds the dispatch board UTC interval condition when maxAgeMinutes is above 0', () => {
      const fragment = freshPositionCondition(10)
      const sql = sqlTextOf(fragment)

      expect(sql).toContain('AND "currentLocationAt" >= (NOW() AT TIME ZONE \'UTC\') - make_interval(mins =>')
      expect(sql).toContain('::int)')
      expect(fragment.values).toEqual([10])
    })

    it('supports a table-qualified column such as "Courier"."currentLocationAt"', () => {
      const fragment = freshPositionCondition(15, Prisma.sql`"Courier"."currentLocationAt"`)
      const sql = sqlTextOf(fragment)

      expect(sql).toContain(
        'AND "Courier"."currentLocationAt" >= (NOW() AT TIME ZONE \'UTC\') - make_interval(mins =>'
      )
      expect(fragment.values).toEqual([15])
    })
  })

  describe('stalePositionCondition (AC-3)', () => {
    it('matches riders whose currentLocationAt is NULL or strictly older than the cut-off', () => {
      const fragment = stalePositionCondition(10)
      const sql = sqlTextOf(fragment)

      expect(sql).toContain(
        'AND ("currentLocationAt" IS NULL OR "currentLocationAt" < (NOW() AT TIME ZONE \'UTC\') - make_interval(mins =>'
      )
      expect(sql).toContain('::int))')
      // Must never keep fresh riders (a >= comparison would count fresh riders instead of stale ones).
      expect(sql).not.toContain('>=')
      expect(fragment.values).toEqual([10])
    })

    it('supports a custom column reference', () => {
      const fragment = stalePositionCondition(20, Prisma.sql`"Courier"."currentLocationAt"`)
      const sql = sqlTextOf(fragment)

      expect(sql).toContain('"Courier"."currentLocationAt" IS NULL OR "Courier"."currentLocationAt" <')
      expect(fragment.values).toEqual([20])
    })
  })

  describe('automatic rider reads include freshPositionCondition (AC-1)', () => {
    it('nearestAvailableRows (via findNearestAvailableCourier & findNearestAvailableCandidates) filters stale riders when > 0 and omits it at 0', async () => {
      await repository.findNearestAvailableCourier({
        location: volosPickup,
        maxDistanceInKM: 5,
        positionMaxAgeMinutes: 10,
      })

      const activeQuery = mockPrisma.$queryRaw.mock.calls[0]?.[0] as Prisma.Sql
      const activeSql = sqlTextOf(activeQuery)
      expect(activeSql).toContain('AND "currentLocationAt" >= (NOW() AT TIME ZONE \'UTC\') - make_interval(mins =>')
      expect(activeQuery.values).toContain(10)

      mockPrisma.$queryRaw.mockClear()

      await repository.findNearestAvailableCandidates(
        {
          location: volosPickup,
          maxDistanceInKM: 5,
          positionMaxAgeMinutes: 0,
        },
        5
      )

      const offQuery = mockPrisma.$queryRaw.mock.calls[0]?.[0] as Prisma.Sql
      const offSql = sqlTextOf(offQuery)
      expect(offSql).not.toContain('currentLocationAt')
      expect(offSql).not.toContain('make_interval')
    })

    it('findMostSeniorAvailableCourier filters stale riders when > 0 and omits it at 0', async () => {
      await repository.findMostSeniorAvailableCourier({
        location: volosPickup,
        maxDistanceInKM: 5,
        positionMaxAgeMinutes: 12,
      })

      const activeQuery = mockPrisma.$queryRaw.mock.calls[0]?.[0] as Prisma.Sql
      const activeSql = sqlTextOf(activeQuery)
      expect(activeSql).toContain('AND "currentLocationAt" >= (NOW() AT TIME ZONE \'UTC\') - make_interval(mins =>')
      expect(activeQuery.values).toContain(12)

      mockPrisma.$queryRaw.mockClear()

      await repository.findMostSeniorAvailableCourier({
        location: volosPickup,
        maxDistanceInKM: 5,
        positionMaxAgeMinutes: 0,
      })

      const offQuery = mockPrisma.$queryRaw.mock.calls[0]?.[0] as Prisma.Sql
      const offSql = sqlTextOf(offQuery)
      expect(offSql).not.toContain('currentLocationAt')
      expect(offSql).not.toContain('make_interval')
    })

    it('findAddOnCandidates uses qualified "Courier"."currentLocationAt" when > 0 and omits it at 0', async () => {
      await repository.findAddOnCandidates(
        {
          location: volosPickup,
          maxDistanceInKM: 5,
          positionMaxAgeMinutes: 10,
        },
        5,
        [EnumDeliveryStatus.ACCEPTED]
      )

      const activeQuery = mockPrisma.$queryRaw.mock.calls[0]?.[0] as Prisma.Sql
      const activeSql = sqlTextOf(activeQuery)
      expect(activeSql).toContain(
        'AND "Courier"."currentLocationAt" >= (NOW() AT TIME ZONE \'UTC\') - make_interval(mins =>'
      )
      expect(activeQuery.values).toContain(10)

      mockPrisma.$queryRaw.mockClear()

      await repository.findAddOnCandidates(
        {
          location: volosPickup,
          maxDistanceInKM: 5,
          positionMaxAgeMinutes: 0,
        },
        5,
        [EnumDeliveryStatus.ACCEPTED]
      )

      const offQuery = mockPrisma.$queryRaw.mock.calls[0]?.[0] as Prisma.Sql
      const offSql = sqlTextOf(offQuery)
      expect(offSql).not.toContain('currentLocationAt')
      expect(offSql).not.toContain('make_interval')
    })
  })

  describe('countLeftOutForPosition (AC-3)', () => {
    it.each([undefined, 0, -5])('returns 0 without running a database query when positionMaxAgeMinutes is %p', async (minutes) => {
      const count = await repository.countLeftOutForPosition({
        location: volosPickup,
        maxDistanceInKM: 5,
        positionMaxAgeMinutes: minutes,
      })

      expect(count).toBe(0)
      expect(mockPrisma.$queryRaw).not.toHaveBeenCalled()
    })

    it('uses the exact same freeRiderConditions as nearestAvailableRows plus stalePositionCondition and returns the count', async () => {
      const sharedArgs = {
        location: volosPickup,
        maxDistanceInKM: 7,
        excludeCourierIds: ['courier-skip-1'],
        boxUnits: 40,
        siblingOfDeliveryId: 'del-sibling-1',
        positionMaxAgeMinutes: 10,
      }

      // First run nearestAvailableRows (via findNearestAvailableCandidates) to capture its WHERE clause.
      mockPrisma.$queryRaw.mockResolvedValueOnce([])
      await repository.findNearestAvailableCandidates(sharedArgs, 5)
      const nearestQuery = mockPrisma.$queryRaw.mock.calls[0]?.[0] as Prisma.Sql
      const nearestSql = sqlTextOf(nearestQuery)

      // Then run countLeftOutForPosition with the same arguments.
      mockPrisma.$queryRaw.mockResolvedValueOnce([{ count: 3 }])
      const count = await repository.countLeftOutForPosition(sharedArgs)

      expect(count).toBe(3)
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(2)

      const countQuery = mockPrisma.$queryRaw.mock.calls[1]?.[0] as Prisma.Sql
      const countSql = sqlTextOf(countQuery)

      expect(countSql).toContain('SELECT COUNT(*)::int AS "count"')
      expect(countSql).toContain('FROM "Courier"')
      // Value 5: never selects courier ids or timestamps in the count query.
      expect(countSql).not.toContain('ST_AsGeoJSON')

      // Extract the shared WHERE conditions before each query's position-age comment to prove they cannot drift.
      const extractFreeRiderWhere = (sql: string, marker: string) => {
        const whereIdx = sql.indexOf('WHERE ')
        const markerIdx = sql.indexOf(marker)
        expect(whereIdx).toBeGreaterThan(-1)
        expect(markerIdx).toBeGreaterThan(whereIdx)
        return sql.slice(whereIdx + 'WHERE '.length, markerIdx).replace(/\s+/g, ' ').trim()
      }
      const nearestFreeWhere = extractFreeRiderWhere(nearestSql, '-- A recent position')
      const countFreeWhere = extractFreeRiderWhere(countSql, '-- No recent position')
      expect(countFreeWhere).toBe(nearestFreeWhere)

      // Verify the free-rider filters themselves are present (not an empty shared slice).
      expect(countFreeWhere).toContain('"currentLocation" IS NOT NULL')
      expect(countFreeWhere).toContain('"deactivatedAt" IS NULL')
      expect(countFreeWhere).toContain('NOT IN(')
      expect(countFreeWhere).toContain('_ST_Expand(')

      // Verify stalePositionCondition is applied and fresh riders are never kept.
      expect(countSql).toContain(
        'AND ("currentLocationAt" IS NULL OR "currentLocationAt" < (NOW() AT TIME ZONE \'UTC\') - make_interval(mins =>'
      )
      expect(countSql).not.toContain('"currentLocationAt" >=')
      expect(countQuery.values).toContain('courier-skip-1')
      expect(countQuery.values).toContain(40)
      expect(countQuery.values).toContain('del-sibling-1')
      expect(countQuery.values).toContain(10)
    })

    it('findMostSeniorAvailableCourier uses the exact same freeRiderConditions SQL as nearestAvailableRows and countLeftOutForPosition', async () => {
      const sharedArgs = {
        location: volosPickup,
        maxDistanceInKM: 7,
        excludeCourierIds: ['courier-skip-1'],
        boxUnits: 40,
        siblingOfDeliveryId: 'del-sibling-1',
        positionMaxAgeMinutes: 10,
      }

      mockPrisma.$queryRaw.mockResolvedValueOnce([])
      await repository.findNearestAvailableCandidates(sharedArgs, 5)
      const nearestSql = sqlTextOf(mockPrisma.$queryRaw.mock.calls[0]?.[0] as Prisma.Sql)

      mockPrisma.$queryRaw.mockResolvedValueOnce([])
      await repository.findMostSeniorAvailableCourier(sharedArgs)
      const seniorityQuery = mockPrisma.$queryRaw.mock.calls[1]?.[0] as Prisma.Sql
      const senioritySql = sqlTextOf(seniorityQuery)

      mockPrisma.$queryRaw.mockResolvedValueOnce([{ count: 2 }])
      await repository.countLeftOutForPosition(sharedArgs)
      const countSql = sqlTextOf(mockPrisma.$queryRaw.mock.calls[2]?.[0] as Prisma.Sql)

      // Extract the normalized WHERE clause before each query's position-age comment so any drift fails immediately.
      const extractFreeRiderWhere = (sql: string, marker: string) => {
        const whereIdx = sql.indexOf('WHERE ')
        const markerIdx = sql.indexOf(marker)
        expect(whereIdx).toBeGreaterThan(-1)
        expect(markerIdx).toBeGreaterThan(whereIdx)
        return sql.slice(whereIdx + 'WHERE '.length, markerIdx).replace(/\s+/g, ' ').trim()
      }

      const nearestFreeWhere = extractFreeRiderWhere(nearestSql, '-- A recent position')
      const seniorityFreeWhere = extractFreeRiderWhere(senioritySql, '-- A recent position')
      const countFreeWhere = extractFreeRiderWhere(countSql, '-- No recent position')

      expect(seniorityFreeWhere).toBe(nearestFreeWhere)
      expect(seniorityFreeWhere).toBe(countFreeWhere)
      expect(seniorityFreeWhere).toContain('"currentLocation" IS NOT NULL')
      expect(seniorityFreeWhere).toContain('"deactivatedAt" IS NULL')
      expect(seniorityQuery.values).toContain('courier-skip-1')
      expect(seniorityQuery.values).toContain(40)
      expect(seniorityQuery.values).toContain('del-sibling-1')
      expect(seniorityQuery.values).toContain(10)
    })

    it('returns 0 when the count query returns an empty row array', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([])

      const count = await repository.countLeftOutForPosition({
        location: volosPickup,
        maxDistanceInKM: 5,
        positionMaxAgeMinutes: 10,
      })

      expect(count).toBe(0)
    })
  })
})
