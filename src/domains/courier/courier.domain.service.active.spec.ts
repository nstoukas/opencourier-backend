import { ConflictException } from '@nestjs/common'
import { CourierDomainService, OFFLINE_POSITION_REFUSED_MESSAGE } from './courier.domain.service'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { EnumCourierStatus, EnumCourierStatusChangeCause, Prisma } from '@prisma/types'
import { CourierEntity } from './entities/courier.entity'

describe('CourierDomainService', () => {
  let service: CourierDomainService
  let mockCourierRepository: jest.Mocked<CourierRepository>

  beforeEach(() => {
    mockCourierRepository = {
      findManyPaginated: jest.fn(),
      findIdsByCrossScriptKey: jest.fn().mockResolvedValue([]),
      findByIdOrThrow: jest.fn(),
      findById: jest.fn(),
      updateById: jest.fn(),
      create: jest.fn(),
      updateCurrentLocationById: jest.fn(),
      changeStatus: jest.fn(),
    } as unknown as jest.Mocked<CourierRepository>

    service = new CourierDomainService(mockCourierRepository)
  })

  describe('getManyCouriers', () => {
    test('forwards where, page, and perPage to courierRepository.findManyPaginated', async () => {
      const mockResult = {
        data: [] as CourierEntity[],
        pagination: {
          perPage: 10,
          totalItems: 0,
          totalPages: 0,
          currentItems: 0,
          currentPage: 1,
          prevPage: null,
          nextPage: null,
        },
      }
      mockCourierRepository.findManyPaginated.mockResolvedValue(mockResult)

      const where: Prisma.CourierWhereInput = {
        status: { in: [EnumCourierStatus.ONLINE, EnumCourierStatus.LAST_CALL] },
        AND: [
          {
            OR: [
              { firstName: { contains: 'Giorgos', mode: Prisma.QueryMode.insensitive } },
            ],
          },
        ],
      }

      const result = await service.getManyCouriers(where, 1, 10)

      expect(mockCourierRepository.findManyPaginated).toHaveBeenCalledTimes(1)
      expect(mockCourierRepository.findManyPaginated).toHaveBeenCalledWith(where, 1, 10)
      expect(result).toBe(mockResult)
    })

    test('Clause 3: fails if where is dropped on the way to findManyPaginated', async () => {
      const where: Prisma.CourierWhereInput = {
        status: EnumCourierStatus.OFFLINE,
      }

      await service.getManyCouriers(where, 2, 20)

      const call = mockCourierRepository.findManyPaginated.mock.calls[0]
      expect(call).toBeDefined()
      expect(call![0]).toBe(where)
      expect(call![0]).toEqual({ status: EnumCourierStatus.OFFLINE })
    })

    test('Clause 3: fails if page or perPage is dropped on the way to findManyPaginated', async () => {
      const where: Prisma.CourierWhereInput = {}

      await service.getManyCouriers(where, 3, 50)

      const call = mockCourierRepository.findManyPaginated.mock.calls[0]
      expect(call).toBeDefined()
      expect(call![1]).toBe(3)
      expect(call![2]).toBe(50)
    })
  })

  describe('updateCurrentLocation (spec 0038 AC-14)', () => {
    test('succeeds when location is stored (Online or busy rider)', async () => {
      mockCourierRepository.updateCurrentLocationById.mockResolvedValue(true)

      await expect(
        service.updateCurrentLocation('courier-1', { latitude: 39.36, longitude: 22.94 })
      ).resolves.toBeUndefined()

      expect(mockCourierRepository.updateCurrentLocationById).toHaveBeenCalledWith('courier-1', {
        latitude: 39.36,
        longitude: 22.94,
      })
    })

    test('refuses with 409 ConflictException when rider is Offline and holds no active delivery', async () => {
      mockCourierRepository.updateCurrentLocationById.mockResolvedValue(false)

      await expect(
        service.updateCurrentLocation('courier-1', { latitude: 39.36, longitude: 22.94 })
      ).rejects.toThrow(new ConflictException(OFFLINE_POSITION_REFUSED_MESSAGE))
    })
  })

  describe('update (spec 0040 AC-1)', () => {
    test('routes update through updateById', async () => {
      mockCourierRepository.updateById.mockResolvedValue({ id: 'courier-1' } as any)

      await service.update('courier-1', {
        firstName: 'Updated',
      } as any)

      expect(mockCourierRepository.updateById).toHaveBeenCalledWith('courier-1', { firstName: 'Updated' })
    })
  })

  describe('changeStatus (spec 0040 AC-1)', () => {
    test('forwards arguments to courierRepository.changeStatus', async () => {
      mockCourierRepository.changeStatus.mockResolvedValue({ changed: true, fromStatus: EnumCourierStatus.ONLINE })

      const result = await service.changeStatus('courier-1', EnumCourierStatus.OFFLINE, EnumCourierStatusChangeCause.RIDER)

      expect(mockCourierRepository.changeStatus).toHaveBeenCalledWith(
        'courier-1',
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.RIDER,
        undefined
      )
      expect(result).toEqual({ changed: true, fromStatus: EnumCourierStatus.ONLINE })
    })

    test('forwards adminUserId when provided', async () => {
      mockCourierRepository.changeStatus.mockResolvedValue({ changed: true, fromStatus: EnumCourierStatus.ONLINE })

      await service.changeStatus(
        'courier-1',
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        'admin-user-1'
      )

      expect(mockCourierRepository.changeStatus).toHaveBeenCalledWith(
        'courier-1',
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        'admin-user-1'
      )
    })
  })

  describe('crossScriptMatches (row 261)', () => {
    test('looks up a folded Greek word by its cross-script query keys and returns rider ids in a Map', async () => {
      // "σοφια" ends in "α" (the start of Greek pair "αυ"), so crossScriptQueryKeys yields ['sovia', 'sovi'].
      mockCourierRepository.findIdsByCrossScriptKey
        .mockResolvedValueOnce(['rider-sofia-latin'])
        .mockResolvedValueOnce([])

      const matches = await service.crossScriptMatches(['σοφια'])

      expect(mockCourierRepository.findIdsByCrossScriptKey).toHaveBeenNthCalledWith(1, 'sovia')
      expect(mockCourierRepository.findIdsByCrossScriptKey).toHaveBeenNthCalledWith(2, 'sovi')
      expect(matches.get('σοφια')).toEqual(['rider-sofia-latin'])
    })

    test('returns exact ids for a word with a single cross-script key', async () => {
      mockCourierRepository.findIdsByCrossScriptKey.mockResolvedValueOnce(['rider-sofia-greek'])

      const matches = await service.crossScriptMatches(['sofia'])

      expect(mockCourierRepository.findIdsByCrossScriptKey).toHaveBeenCalledTimes(1)
      expect(mockCourierRepository.findIdsByCrossScriptKey).toHaveBeenCalledWith('sovia')
      expect(matches).toEqual(new Map([['sofia', ['rider-sofia-greek']]]))
    })

    test('makes no repository call for a phone word or a word with no letters', async () => {
      const matches = await service.crossScriptMatches(['6900112233', '+302421010009', '24210-10009', '%', '---', ''])

      expect(mockCourierRepository.findIdsByCrossScriptKey).not.toHaveBeenCalled()
      expect(matches.size).toBe(0)
    })

    test('makes only one lookup when the same word is repeated', async () => {
      mockCourierRepository.findIdsByCrossScriptKey.mockResolvedValue(['rider-1'])

      const matches = await service.crossScriptMatches(['sofia', 'sofia', 'sofia'])

      expect(mockCourierRepository.findIdsByCrossScriptKey).toHaveBeenCalledTimes(1)
      expect(mockCourierRepository.findIdsByCrossScriptKey).toHaveBeenCalledWith('sovia')
      expect(matches).toEqual(new Map([['sofia', ['rider-1']]]))
    })

    test('deduplicates rider ids found by more than one query key of the same cut word (R1)', async () => {
      // "konstan" ends in "n" (start of "nt"/"ng"), so crossScriptQueryKeys returns ['konstan', 'konsta'].
      mockCourierRepository.findIdsByCrossScriptKey
        .mockResolvedValueOnce(['rider-1', 'rider-2'])
        .mockResolvedValueOnce(['rider-2', 'rider-3'])

      const matches = await service.crossScriptMatches(['konstan'])

      expect(mockCourierRepository.findIdsByCrossScriptKey).toHaveBeenCalledTimes(2)
      expect(mockCourierRepository.findIdsByCrossScriptKey).toHaveBeenNthCalledWith(1, 'konstan')
      expect(mockCourierRepository.findIdsByCrossScriptKey).toHaveBeenNthCalledWith(2, 'konsta')
      expect(matches.get('konstan')).toEqual(['rider-1', 'rider-2', 'rider-3'])
    })

    test('skips phone words while still looking up name words in a mixed search', async () => {
      mockCourierRepository.findIdsByCrossScriptKey.mockResolvedValueOnce(['rider-1'])

      const matches = await service.crossScriptMatches(['sofia', '6900112233'])

      expect(mockCourierRepository.findIdsByCrossScriptKey).toHaveBeenCalledTimes(1)
      expect(mockCourierRepository.findIdsByCrossScriptKey).toHaveBeenCalledWith('sovia')
      expect(matches).toEqual(new Map([['sofia', ['rider-1']]]))
    })

    test('returns an empty Map with no repository calls when given no words', async () => {
      const matches = await service.crossScriptMatches([])

      expect(mockCourierRepository.findIdsByCrossScriptKey).not.toHaveBeenCalled()
      expect(matches).toEqual(new Map())
    })

    test('propagates repository errors instead of swallowing them', async () => {
      mockCourierRepository.findIdsByCrossScriptKey.mockRejectedValueOnce(new Error('db read failed'))

      await expect(service.crossScriptMatches(['sofia'])).rejects.toThrow('db read failed')
    })
  })
})
