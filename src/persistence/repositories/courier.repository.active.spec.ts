import { Logger } from '@nestjs/common'
import { CourierRepository } from './courier.repository'
import { PrismaService } from '../../services/prisma/prisma.service'
import { ACTIVE_SOS_WHERE } from 'src/domains/sos/sos-incident-state'
import { CourierEntity } from '../../domains/courier/entities/courier.entity'
import {
  EnumCourierDeliverySetting,
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumStripeAccountStatus,
  EnumUserRole,
  Prisma,
} from '@prisma/types'

// The raw queries themselves are tested on a real Postgres: courier.repository.db.spec.ts (row 351).
describe('CourierRepository - busy riders matching (scope row 62)', () => {
  let repository: CourierRepository
  let mockPrisma: {
    $transaction: jest.Mock
    $queryRaw: jest.Mock
    $executeRaw: jest.Mock
    user: {
      create: jest.Mock
    }
    courier: {
      findUnique: jest.Mock
      findUniqueOrThrow: jest.Mock
      findMany: jest.Mock
      count: jest.Mock
      update: jest.Mock
    }
    sosIncident: {
      findFirst: jest.Mock
    }
  }
  let txMock: {
    $queryRaw: jest.Mock
    $executeRaw: jest.Mock
    courier: {
      update: jest.Mock
    }
  }

  // Sample courier row returned by prisma.courier.findUniqueOrThrow
  const sampleCourierRecord = {
    id: 'courier-volos-1',
    node_uri: null,
    firstName: 'Nikos',
    lastName: 'Rider',
    phoneNumber: '+306900000000',
    status: EnumCourierStatus.ONLINE,
    deliverySetting: EnumCourierDeliverySetting.AUTO_ACCEPT,
    rejectedOffers: [],
    stripeAccountId: null,
    stripeAccountStatus: EnumStripeAccountStatus.COMPLETE,
    userId: 'user-volos-1',
    createdAt: new Date('2026-01-01T10:00:00Z'),
    updatedAt: new Date('2026-01-01T10:00:00Z'),
  }

  beforeEach(() => {
    txMock = {
      $queryRaw: jest.fn().mockResolvedValue([{ status: EnumCourierStatus.ONLINE }]),
      $executeRaw: jest.fn().mockResolvedValue(1),
      courier: {
        update: jest.fn().mockResolvedValue(sampleCourierRecord),
      },
    }

    mockPrisma = {
      $transaction: jest.fn().mockImplementation((cb: (tx: any) => any) => cb(txMock)),
      $queryRaw: jest.fn(),
      $executeRaw: jest.fn().mockResolvedValue(1),
      user: {
        create: jest.fn(),
      },
      courier: {
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findMany: jest.fn().mockResolvedValue([sampleCourierRecord]),
        count: jest.fn().mockResolvedValue(1),
        update: jest.fn().mockResolvedValue(sampleCourierRecord),
      },
      sosIncident: {
        findFirst: jest.fn(),
      },
    }

    repository = new CourierRepository(mockPrisma as unknown as PrismaService)
  })

  describe('findNearestAvailableCourier', () => {
    const defaultArgs = {
      location: { latitude: 39.36, longitude: 22.95 },
    }

    test('returns null when no courier is available (all busy or out of range)', async () => {
      // Mock empty result from database
      mockPrisma.$queryRaw.mockResolvedValue([])

      const result = await repository.findNearestAvailableCourier(defaultArgs)

      expect(result).toBeNull()
      // findUniqueOrThrow should not be called when no courier matches
      expect(mockPrisma.courier.findUniqueOrThrow).not.toHaveBeenCalled()
    })
  })

  describe('findMostSeniorAvailableCourier', () => {
    const defaultArgs = {
      location: { latitude: 39.36, longitude: 22.95 },
    }

    test('returns null when no senior courier is available (all busy or out of range)', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([])

      const result = await repository.findMostSeniorAvailableCourier(defaultArgs)

      expect(result).toBeNull()
      expect(mockPrisma.courier.findUniqueOrThrow).not.toHaveBeenCalled()
    })
  })

  describe('findManyPaginated (scope row 97, Clause 3)', () => {
    test('passes where and orderBy createdAt desc to prisma.courier.findMany via paginator', async () => {
      const where: Prisma.CourierWhereInput = {
        status: { in: [EnumCourierStatus.ONLINE, EnumCourierStatus.LAST_CALL] },
      }

      const result = await repository.findManyPaginated(where, 1, 10)

      expect(mockPrisma.courier.findMany).toHaveBeenCalledTimes(1)
      expect(mockPrisma.courier.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where,
          orderBy: { createdAt: 'desc' },
          take: 10,
          skip: 0,
        })
      )
      expect(mockPrisma.courier.count).toHaveBeenCalledTimes(1)
      expect(mockPrisma.courier.count).toHaveBeenCalledWith(
        expect.objectContaining({
          where,
        })
      )
      expect(result.data).toHaveLength(1)
      expect(result.data[0]).toBeInstanceOf(CourierEntity)
      expect(result.data[0]?.id).toBe('courier-volos-1')
      expect(result.pagination?.currentPage).toBe(1)
      expect(result.pagination?.totalItems).toBe(1)
    })

    test('Clause 3: fails if where is dropped in the repository on the way to prisma.courier', async () => {
      const where: Prisma.CourierWhereInput = {
        status: EnumCourierStatus.OFFLINE,
        AND: [
          {
            OR: [
              { firstName: { contains: 'Giorgos', mode: Prisma.QueryMode.insensitive } },
            ],
          },
        ],
      }

      await repository.findManyPaginated(where, 2, 15)

      expect(mockPrisma.courier.findMany).toHaveBeenCalledTimes(1)
      const findManyCall = mockPrisma.courier.findMany.mock.calls[0][0]
      expect(findManyCall).toHaveProperty('where')
      expect(findManyCall.where).toBe(where)
      expect(findManyCall.where).toEqual(where)

      const countCall = mockPrisma.courier.count.mock.calls[0][0]
      expect(countCall).toHaveProperty('where')
      expect(countCall.where).toBe(where)
    })
  })

  describe('createWithLogin (Spec 0013 AC-1 nested write)', () => {
    test('creates User with COURIER role, email, password and nested Courier with names and phone', async () => {
      ;(mockPrisma as any).user.create.mockResolvedValue({
        id: 'user-new',
        email: 'kostas@coop.gr',
        courier: sampleCourierRecord,
      })

      const result = await repository.createWithLogin({
        firstName: 'Nikos',
        lastName: 'Rider',
        phoneNumber: '+306900000000',
        login: {
          email: 'kostas@coop.gr',
          hashedPassword: 'hashed!password',
        },
      })

      expect((mockPrisma as any).user.create).toHaveBeenCalledWith({
        data: {
          email: 'kostas@coop.gr',
          password: 'hashed!password',
          role: [EnumUserRole.COURIER],
          courier: {
            create: {
              firstName: 'Nikos',
              lastName: 'Rider',
              phoneNumber: '+306900000000',
            },
          },
        },
        include: { courier: true },
      })
      expect(result).toBeInstanceOf(CourierEntity)
      expect(result.id).toBe('courier-volos-1')
    })

    test('throws InternalServerError if user created without courier relation', async () => {
      ;(mockPrisma as any).user.create.mockResolvedValue({
        id: 'user-new',
        email: 'kostas@coop.gr',
        courier: null,
      })

      await expect(
        repository.createWithLogin({
          firstName: 'Nikos',
          lastName: 'Rider',
          phoneNumber: '+306900000000',
          login: {
            email: 'kostas@coop.gr',
            hashedPassword: 'hashed!password',
          },
        })
      ).rejects.toThrow()
    })
  })

  describe('findByPhoneNumber', () => {
    test('returns CourierEntity when courier with phoneNumber exists', async () => {
      mockPrisma.courier.findUnique.mockResolvedValue(sampleCourierRecord)

      const result = await repository.findByPhoneNumber('+306900000000')

      expect(mockPrisma.courier.findUnique).toHaveBeenCalledWith({
        where: { phoneNumber: '+306900000000' },
      })
      expect(result).toBeInstanceOf(CourierEntity)
      expect(result?.phoneNumber).toBe('+306900000000')
    })

    test('returns null when no courier has phoneNumber', async () => {
      mockPrisma.courier.findUnique.mockResolvedValue(null)

      const result = await repository.findByPhoneNumber('+306999999999')

      expect(result).toBeNull()
    })
  })

  describe('isUserDeactivated (spec 0051, AC-2: what the auth doors ask)', () => {
    test('true when the rider of this user has a deactivatedAt', async () => {
      mockPrisma.courier.findUnique.mockResolvedValueOnce({ deactivatedAt: new Date('2026-11-21T09:00:00Z') })

      await expect(repository.isUserDeactivated('user-volos-1')).resolves.toBe(true)
      expect(mockPrisma.courier.findUnique).toHaveBeenCalledWith({
        where: { userId: 'user-volos-1' },
        select: { deactivatedAt: true },
      })
    })

    test('false for an active rider (deactivatedAt null)', async () => {
      mockPrisma.courier.findUnique.mockResolvedValueOnce({ deactivatedAt: null })
      await expect(repository.isUserDeactivated('user-volos-1')).resolves.toBe(false)
    })

    test('false for a user with no rider (an admin or a restaurant)', async () => {
      mockPrisma.courier.findUnique.mockResolvedValueOnce(null)
      await expect(repository.isUserDeactivated('user-admin-1')).resolves.toBe(false)
    })
  })

  describe('toDomain carries deactivatedAt and nothing else of the account (spec 0051)', () => {
    test('findById copies deactivatedAt, and never the emergency contact or the deactivating admin', async () => {
      const deactivatedAt = new Date('2026-11-21T09:00:00Z')
      mockPrisma.courier.findUnique.mockResolvedValueOnce({
        ...sampleCourierRecord,
        deactivatedAt,
        deactivatedByUserId: 'admin-1',
        emergencyContactName: 'Maria Rider',
        emergencyContactPhone: '+306911111111',
      })

      const courier = await repository.findById('courier-volos-1')

      expect(courier?.deactivatedAt).toEqual(deactivatedAt)
      const serialised = JSON.stringify(courier)
      expect(serialised).not.toContain('Maria Rider')
      expect(serialised).not.toContain('+306911111111')
      expect(serialised).not.toContain('admin-1')
    })

    test('an active rider reads deactivatedAt null', async () => {
      mockPrisma.courier.findUnique.mockResolvedValueOnce({ ...sampleCourierRecord, deactivatedAt: null })
      const courier = await repository.findById('courier-volos-1')
      expect(courier?.deactivatedAt).toBeNull()
    })
  })

  describe('hasActiveSos (Pin 7, Spec 0022 AC-7)', () => {
    test('queries sosIncident.findFirst with courierId and ACTIVE_SOS_WHERE', async () => {
      mockPrisma.sosIncident.findFirst.mockResolvedValueOnce({ id: 'sos-active-1' })

      const result = await repository.hasActiveSos('courier-1')

      expect(result).toBe(true)
      expect(mockPrisma.sosIncident.findFirst).toHaveBeenCalledWith({
        where: { courierId: 'courier-1', ...ACTIVE_SOS_WHERE },
        select: { id: true },
      })
    })

    test('returns false when findFirst returns null', async () => {
      mockPrisma.sosIncident.findFirst.mockResolvedValueOnce(null)

      const result = await repository.hasActiveSos('courier-2')

      expect(result).toBe(false)
      expect(mockPrisma.sosIncident.findFirst).toHaveBeenCalledWith({
        where: { courierId: 'courier-2', ...ACTIVE_SOS_WHERE },
        select: { id: true },
      })
    })
  })

  // Row 100 review: the offer push reads the rider's location on every offer, and a rider whose app
  // never sent one has a NULL column. That is "unknown" (null), not an error worth a log line.
  describe('getCurrentLocation (row 100 review)', () => {
    let loggerError: jest.SpyInstance
    let loggerWarn: jest.SpyInstance
    let consoleLog: jest.SpyInstance
    let consoleError: jest.SpyInstance

    beforeEach(() => {
      loggerError = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
      loggerWarn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      consoleLog = jest.spyOn(console, 'log').mockImplementation(() => undefined)
      consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    })

    afterEach(() => {
      jest.restoreAllMocks()
    })

    test('a courier with no stored location (the row has currentLocation null): null, and nothing logged', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([{ currentLocation: null }])

      const result = await repository.getCurrentLocation('courier-never-sent')

      expect(result).toBeNull()
      expect(loggerError).not.toHaveBeenCalled()
      expect(loggerWarn).not.toHaveBeenCalled()
      expect(consoleLog).not.toHaveBeenCalled()
      expect(consoleError).not.toHaveBeenCalled()
    })

    test('no courier row at all: null, and nothing logged', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([])

      const result = await repository.getCurrentLocation('courier-unknown')

      expect(result).toBeNull()
      expect(loggerError).not.toHaveBeenCalled()
      expect(consoleLog).not.toHaveBeenCalled()
    })

    test('a stored location: the GeoJSON point read as latitude and longitude', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([{ currentLocation: '{"type":"Point","coordinates":[22.9411,39.3622]}' }])

      const result = await repository.getCurrentLocation('courier-volos-1')

      expect(result).toEqual({ latitude: 39.3622, longitude: 22.9411 })
      expect(loggerError).not.toHaveBeenCalled()
    })
  })

  describe('updateCurrentLocationById (spec 0034 AC-12, spec 0038 AC-14)', () => {
    test('returns false when 0 rows were updated (e.g. offline and free)', async () => {
      mockPrisma.$executeRaw.mockResolvedValue(0)

      const result = await repository.updateCurrentLocationById('courier-loc-1', {
        latitude: 39.3622,
        longitude: 22.9411,
      })

      expect(result).toBe(false)
    })
  })

  describe('changeStatus (spec 0040 AC-1, spec 0038 AC-15)', () => {
    test('ONLINE to ONLINE writes nothing', async () => {
      txMock.$queryRaw.mockResolvedValue([{ status: EnumCourierStatus.ONLINE }])

      const result = await repository.changeStatus(
        'courier-1',
        EnumCourierStatus.ONLINE,
        EnumCourierStatusChangeCause.RIDER
      )

      expect(result).toEqual({ changed: false, fromStatus: EnumCourierStatus.ONLINE })
      expect(txMock.$executeRaw).not.toHaveBeenCalled()
      expect(txMock.courier.update).not.toHaveBeenCalled()
    })

    test('an unknown courier throws NotFound and writes nothing', async () => {
      txMock.$queryRaw.mockResolvedValue([])

      await expect(
        repository.changeStatus('unknown-courier', EnumCourierStatus.ONLINE, EnumCourierStatusChangeCause.RIDER)
      ).rejects.toThrow()

      expect(txMock.$executeRaw).not.toHaveBeenCalled()
      expect(txMock.courier.update).not.toHaveBeenCalled()
    })
  })

  describe('updateById (spec 0040 AC-1)', () => {
    test('never passes a status key to prisma.courier.update even when the argument object carries one', async () => {
      mockPrisma.courier.update.mockResolvedValue(sampleCourierRecord)

      await repository.updateById('courier-1', {
        firstName: 'UpdatedName',
        status: EnumCourierStatus.OFFLINE,
      } as any)

      expect(mockPrisma.courier.update).toHaveBeenCalledWith({
        where: { id: 'courier-1' },
        data: {
          firstName: 'UpdatedName',
        },
      })
      const callData = mockPrisma.courier.update.mock.calls[0]?.[0]?.data
      expect('status' in callData).toBe(false)
    })
  })

  // Spec 0048 (AC-11, cross check 10, review of row 80): counting active deliveries for the limit of two
  describe('liveDeliveryCount', () => {
    test('returns 0 when queryRaw returns empty array', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([])
      const count = await repository.liveDeliveryCount('courier-volos-1')

      expect(count).toBe(0)
    })
  })

  // Spec 0048 (row 81, cross check 3, rulings & decision 81.22): candidate query for mid-job add-on offers
  describe('findAddOnCandidates (spec 0048 row 81, cross check 3, decision 81.22)', () => {
    const defaultArgs = {
      location: { latitude: 39.362, longitude: 22.942 },
    }

    test('maps raw query rows to domain result with GeoPosition latitude and longitude', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([
        {
          id: 'courier-r81',
          jobId: 'job-held-1',
          distance: 450.2,
          currentLocation: JSON.stringify({
            type: 'Point',
            coordinates: [22.951, 39.362], // [lon, lat]
          }),
        },
      ])

      const results = await repository.findAddOnCandidates(defaultArgs, 5)

      expect(results).toHaveLength(1)
      expect(results[0]).toEqual({
        courierId: 'courier-r81',
        jobId: 'job-held-1',
        distance: 450.2,
        courierLocation: {
          latitude: 39.362,
          longitude: 22.951,
        },
      })
    })
  })

  describe('findOnlineForNotice (Row 207)', () => {
    test('queries ONLINE and LAST_CALL riders with deactivatedAt null, excluding OFFLINE, and selects id and userId only', async () => {
      const rows = [
        { id: 'c-online', userId: 'u-online' },
        { id: 'c-last-call', userId: 'u-last-call' },
      ]
      mockPrisma.courier.findMany.mockResolvedValueOnce(rows)

      const result = await repository.findOnlineForNotice()

      expect(result).toEqual(rows)
      expect(mockPrisma.courier.findMany).toHaveBeenCalledTimes(1)
      const queryArg = mockPrisma.courier.findMany.mock.calls[0][0]

      // Online here means ONLINE or LAST_CALL — never OFFLINE, never deactivated
      expect(queryArg.where.status.in).toContain(EnumCourierStatus.ONLINE)
      expect(queryArg.where.status.in).toContain(EnumCourierStatus.LAST_CALL)
      expect(queryArg.where.status.in).not.toContain(EnumCourierStatus.OFFLINE)
      expect(queryArg.where.status.in).toHaveLength(2)
      expect(queryArg.where.deactivatedAt).toBeNull()

      // Selects only id and userId (no names, phone numbers, or locations)
      expect(queryArg.select).toEqual({ id: true, userId: true })
    })

    test('returns an empty list when no Online or Last call riders are active', async () => {
      mockPrisma.courier.findMany.mockResolvedValueOnce([])

      const result = await repository.findOnlineForNotice()

      expect(result).toEqual([])
    })
  })
})
