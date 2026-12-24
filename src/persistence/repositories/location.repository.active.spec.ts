import { PrismaService } from 'src/services/prisma/prisma.service'
import { LocationRepository } from './location.repository'

// Removing an unused address is tested on a real Postgres: location.repository.db.spec.ts (row 355).
describe('LocationRepository', () => {
  let repository: LocationRepository
  let mockPrisma: any

  beforeEach(() => {
    mockPrisma = {
      location: {
        findUnique: jest.fn(),
        findMany: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    }
    repository = new LocationRepository(mockPrisma as unknown as PrismaService)
  })

  describe('setArea (Spec 0072 AC-1: conditional write while area is null)', () => {
    it('writes area only when the location row still has area: null, so a slower lookup never overwrites the first name', async () => {
      mockPrisma.location.updateMany.mockResolvedValueOnce({ count: 1 })

      const written = await repository.setArea('loc-1', 'Νεάπολη')

      expect(written).toBe(true)
      expect(mockPrisma.location.updateMany).toHaveBeenCalledTimes(1)
      expect(mockPrisma.location.updateMany).toHaveBeenCalledWith({
        where: { id: 'loc-1', area: null },
        data: { area: 'Νεάπολη' },
      })
    })

    it('returns false when the row was already named (count = 0)', async () => {
      mockPrisma.location.updateMany.mockResolvedValueOnce({ count: 0 })

      const written = await repository.setArea('loc-1', 'Ανάληψη')

      expect(written).toBe(false)
      expect(mockPrisma.location.updateMany).toHaveBeenCalledWith({
        where: { id: 'loc-1', area: null },
        data: { area: 'Ανάληψη' },
      })
    })
  })
})
