import { Prisma } from '@prisma/types'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { CourierRepository, freshPositionCondition } from './courier.repository'

// Spec 0066 (row 209), AC-1 & AC-3:
// - freshPositionCondition adds nothing, and countLeftOutForPosition asks nothing, when the setting is 0.
// Who is left out, and counted, is tested on a real Postgres: courier.repository.db.spec.ts (row 351).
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
