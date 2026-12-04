import { Logger } from '@nestjs/common'
import { CourierRepository, activeSosCourierSubQuery, busyCourierDeliverySubQuery } from './courier.repository'
import { PrismaService } from '../../services/prisma/prisma.service'
import { DELIVERY_ONGOING_STATUSES } from '../../shared-types/stateMachine'
import { ACTIVE_SOS_WHERE } from 'src/domains/sos/sos-incident-state'
import { CourierEntity } from '../../domains/courier/entities/courier.entity'
import {
  EnumCourierDeliverySetting,
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumDeliveryStatus,
  EnumStripeAccountStatus,
  EnumUserRole,
  Prisma,
} from '@prisma/types'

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

  // Active delivery statuses that must make a rider busy (no second offer)
  const ACTIVE_DELIVERY_STATUSES: EnumDeliveryStatus[] = [
    EnumDeliveryStatus.ACCEPTED,
    EnumDeliveryStatus.DISPATCHED,
    EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
    EnumDeliveryStatus.PICKED_UP,
    EnumDeliveryStatus.ON_THE_WAY,
    EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
  ]

  // Inactive / finished / cancelled statuses that must NOT make a rider busy
  const NON_BUSY_DELIVERY_STATUSES: EnumDeliveryStatus[] = [
    EnumDeliveryStatus.DROPPED_OFF,
    EnumDeliveryStatus.CANCELED,
    EnumDeliveryStatus.FAILED,
    EnumDeliveryStatus.CREATED,
  ]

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

  describe('busyCourierDeliverySubQuery', () => {
    test('carries the six active ongoing delivery statuses and open offer clause in its parameter values', () => {
      const subQuery = busyCourierDeliverySubQuery()

      // Must be a Prisma.Sql object with sql, values, and strings
      expect(subQuery).toBeDefined()
      expect(typeof subQuery.sql).toBe('string')
      expect(Array.isArray(subQuery.values)).toBe(true)
      expect(Array.isArray(subQuery.strings)).toBe(true)

      // SQL text must correlate Delivery with Courier and check status IN (...)
      expect(subQuery.sql).toContain('"Delivery"."courierId" = "Courier"."id"')
      expect(subQuery.sql).toContain('"Delivery"."status"::text IN')
      // Open offer check: rider is busy if holding an open unanswered offer or taken offer mid-accept (review of row 80)
      expect(subQuery.sql).toContain('"Delivery"."matchedCourierId" = "Courier"."id"')
      expect(subQuery.sql).toContain('("Delivery"."courierId" IS NULL OR "Delivery"."courierId" = "Courier"."id")')
      expect(subQuery.sql).toContain('"Delivery"."status"::text =')

      // Values must contain every active status
      for (const status of ACTIVE_DELIVERY_STATUSES) {
        expect(subQuery.values).toContain(status)
      }
      expect(subQuery.values).toContain(EnumDeliveryStatus.ASSIGNING_COURIER)

      // Values must not contain any finished, cancelled, or pre-assignment status
      for (const status of NON_BUSY_DELIVERY_STATUSES) {
        expect(subQuery.values).not.toContain(status)
      }

      // Values must match DELIVERY_ONGOING_STATUSES + ASSIGNING_COURIER
      expect(subQuery.values).toEqual([...DELIVERY_ONGOING_STATUSES, EnumDeliveryStatus.ASSIGNING_COURIER])
      expect(subQuery.values).toHaveLength(7)
    })

    test('treats rider as busy when an offer is taken (courierId set) while still in ASSIGNING_COURIER (review of row 80, critical)', () => {
      // In the accept window before ACCEPTED event commits, courierId is written while status is ASSIGNING_COURIER
      const subQuery = busyCourierDeliverySubQuery()
      expect(subQuery.sql).toContain('("Delivery"."courierId" IS NULL OR "Delivery"."courierId" = "Courier"."id")')
      expect(subQuery.values).toContain(EnumDeliveryStatus.ASSIGNING_COURIER)
    })
  })

  describe('activeSosCourierSubQuery (Pins 1 & 7, Spec 0022 AC-7)', () => {
    test('correlates SosIncident with Courier.id and requires closedAt, safeAt, and falseAlarmAt all IS NULL', () => {
      const subQuery = activeSosCourierSubQuery()

      expect(subQuery).toBeDefined()
      expect(typeof subQuery.sql).toBe('string')
      expect(subQuery.sql).toContain('"SosIncident"."courierId" = "Courier"."id"')
      expect(subQuery.sql).toContain('"SosIncident"."closedAt" IS NULL')
      expect(subQuery.sql).toContain('"SosIncident"."safeAt" IS NULL')
      expect(subQuery.sql).toContain('"SosIncident"."falseAlarmAt" IS NULL')
    })
  })

  describe('findNearestAvailableCourier', () => {
    const defaultArgs = {
      location: { latitude: 39.36, longitude: 22.95 },
    }

    test('excludes couriers with an active delivery across ALL active statuses via NOT EXISTS subquery', async () => {
      // Mock raw query returning one matching courier
      mockPrisma.$queryRaw.mockResolvedValue([
        {
          id: 'courier-volos-1',
          distance: 1250.5,
          currentLocation: JSON.stringify({
            type: 'Point',
            // GeoJSON order, as PostGIS returns it: [longitude, latitude] (Volos)
            coordinates: [22.951, 39.362],
          }),
        },
      ])
      mockPrisma.courier.findUniqueOrThrow.mockResolvedValue(sampleCourierRecord)

      const result = await repository.findNearestAvailableCourier(defaultArgs)

      // Verify $queryRaw was called with a Prisma.Sql object
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1)
      const querySql: Prisma.Sql = mockPrisma.$queryRaw.mock.calls[0][0]
      expect(querySql).toBeDefined()
      expect(typeof querySql.sql).toBe('string')
      expect(Array.isArray(querySql.values)).toBe(true)

      // Verify the query checks NOT EXISTS for ongoing deliveries using the shared subquery
      const sharedSubQuery = busyCourierDeliverySubQuery()
      expect(querySql.sql).toContain('NOT EXISTS')
      expect(querySql.sql).toContain(sharedSubQuery.sql)

      // Verify the query checks NOT EXISTS for active SOS (Pin 7, Spec 0022 AC-7)
      const sosSubQuery = activeSosCourierSubQuery()
      expect(querySql.sql).toContain(sosSubQuery.sql)

      // AC-1: Every active status must be in query values so busy riders get no second offer
      for (const activeStatus of ACTIVE_DELIVERY_STATUSES) {
        expect(querySql.values).toContain(activeStatus)
      }
      expect(querySql.values).toContain(EnumDeliveryStatus.ASSIGNING_COURIER)

      // AC-2: Finished/cancelled deliveries (and CREATED) must not be excluded
      for (const nonBusyStatus of NON_BUSY_DELIVERY_STATUSES) {
        expect(querySql.values).not.toContain(nonBusyStatus)
      }

      // AC-3 & AC-4: Filter statuses in the query must match DELIVERY_ONGOING_STATUSES + ASSIGNING_COURIER
      const queryDeliveryStatuses = querySql.values.filter((v): v is EnumDeliveryStatus =>
        Object.values(EnumDeliveryStatus).includes(v as EnumDeliveryStatus)
      )
      expect(queryDeliveryStatuses.sort()).toEqual([...DELIVERY_ONGOING_STATUSES, EnumDeliveryStatus.ASSIGNING_COURIER].sort())
      expect(queryDeliveryStatuses).toHaveLength(DELIVERY_ONGOING_STATUSES.length + 1)

      // Happy path: returns courier domain entity with distance and locations
      expect(result).not.toBeNull()
      expect(result?.courier).toBeInstanceOf(CourierEntity)
      expect(result?.courier.id).toBe('courier-volos-1')
      expect(result?.distance).toBe(1250.5)
      expect(result?.courierLocation).toEqual({ latitude: 39.362, longitude: 22.951 })
      expect(result?.pickupLocation).toEqual({ latitude: 39.36, longitude: 22.95 })
    })

    test('returns null when no courier is available (all busy or out of range)', async () => {
      // Mock empty result from database
      mockPrisma.$queryRaw.mockResolvedValue([])

      const result = await repository.findNearestAvailableCourier(defaultArgs)

      expect(result).toBeNull()
      // findUniqueOrThrow should not be called when no courier matches
      expect(mockPrisma.courier.findUniqueOrThrow).not.toHaveBeenCalled()
    })

    test('supports optional excludeCourierIds and maxDistanceInKM while preserving busy exclusion', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([])

      await repository.findNearestAvailableCourier({
        ...defaultArgs,
        excludeCourierIds: ['courier-volos-99'],
        maxDistanceInKM: 5,
      })

      const querySql: Prisma.Sql = mockPrisma.$queryRaw.mock.calls[0][0]
      expect(querySql.sql).toContain('"id" NOT IN')
      expect(querySql.values).toContain('courier-volos-99')

      // maxDistanceInKM: 5 reaches the query as 5000 metres
      expect(querySql.values).toContain(5000)

      // Still contains all active statuses in the subquery
      for (const activeStatus of ACTIVE_DELIVERY_STATUSES) {
        expect(querySql.values).toContain(activeStatus)
      }
    })
  })

  describe('findMostSeniorAvailableCourier', () => {
    const defaultArgs = {
      location: { latitude: 39.36, longitude: 22.95 },
    }

    test('excludes couriers with an active delivery across ALL active statuses via NOT EXISTS subquery', async () => {
      // Mock raw query returning one matching courier ordered by seniority
      mockPrisma.$queryRaw.mockResolvedValue([
        {
          id: 'courier-volos-1',
          distance: 2100.0,
          currentLocation: JSON.stringify({
            type: 'Point',
            // GeoJSON order, as PostGIS returns it: [longitude, latitude] (Volos)
            coordinates: [22.955, 39.365],
          }),
        },
      ])
      mockPrisma.courier.findUniqueOrThrow.mockResolvedValue(sampleCourierRecord)

      const result = await repository.findMostSeniorAvailableCourier(defaultArgs)

      // Verify $queryRaw was called with a Prisma.Sql object
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1)
      const querySql: Prisma.Sql = mockPrisma.$queryRaw.mock.calls[0][0]
      expect(querySql).toBeDefined()
      expect(typeof querySql.sql).toBe('string')
      expect(Array.isArray(querySql.values)).toBe(true)

      // Verify the query orders by seniority and checks NOT EXISTS for ongoing deliveries using the shared subquery
      const sharedSubQuery = busyCourierDeliverySubQuery()
      expect(querySql.sql).toContain('ORDER BY seniority ASC')
      expect(querySql.sql).toContain('NOT EXISTS')
      expect(querySql.sql).toContain(sharedSubQuery.sql)

      // Verify the query checks NOT EXISTS for active SOS (Pin 7, Spec 0022 AC-7)
      const sosSubQuery = activeSosCourierSubQuery()
      expect(querySql.sql).toContain(sosSubQuery.sql)

      // AC-1: Every active status must be in query values so busy riders get no second offer
      for (const activeStatus of ACTIVE_DELIVERY_STATUSES) {
        expect(querySql.values).toContain(activeStatus)
      }
      expect(querySql.values).toContain(EnumDeliveryStatus.ASSIGNING_COURIER)

      // AC-2: Finished/cancelled deliveries (and CREATED) must not be excluded
      for (const nonBusyStatus of NON_BUSY_DELIVERY_STATUSES) {
        expect(querySql.values).not.toContain(nonBusyStatus)
      }

      // AC-3 & AC-4: Filter statuses in the query must match DELIVERY_ONGOING_STATUSES + ASSIGNING_COURIER
      const queryDeliveryStatuses = querySql.values.filter((v): v is EnumDeliveryStatus =>
        Object.values(EnumDeliveryStatus).includes(v as EnumDeliveryStatus)
      )
      expect(queryDeliveryStatuses.sort()).toEqual([...DELIVERY_ONGOING_STATUSES, EnumDeliveryStatus.ASSIGNING_COURIER].sort())
      expect(queryDeliveryStatuses).toHaveLength(DELIVERY_ONGOING_STATUSES.length + 1)

      // Happy path: returns courier domain entity with distance and locations
      expect(result).not.toBeNull()
      expect(result?.courier).toBeInstanceOf(CourierEntity)
      expect(result?.courier.id).toBe('courier-volos-1')
      expect(result?.distance).toBe(2100.0)
      expect(result?.courierLocation).toEqual({ latitude: 39.365, longitude: 22.955 })
      expect(result?.pickupLocation).toEqual({ latitude: 39.36, longitude: 22.95 })
    })

    test('returns null when no senior courier is available (all busy or out of range)', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([])

      const result = await repository.findMostSeniorAvailableCourier(defaultArgs)

      expect(result).toBeNull()
      expect(mockPrisma.courier.findUniqueOrThrow).not.toHaveBeenCalled()
    })

    test('supports optional excludeCourierIds and maxDistanceInKM while preserving busy exclusion', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([])

      await repository.findMostSeniorAvailableCourier({
        ...defaultArgs,
        excludeCourierIds: ['courier-volos-88'],
        maxDistanceInKM: 10,
      })

      const querySql: Prisma.Sql = mockPrisma.$queryRaw.mock.calls[0][0]
      expect(querySql.sql).toContain('"id" NOT IN')
      expect(querySql.values).toContain('courier-volos-88')

      // maxDistanceInKM: 10 reaches the query as 10000 metres
      expect(querySql.values).toContain(10000)

      // Still contains all active statuses in the subquery
      for (const activeStatus of ACTIVE_DELIVERY_STATUSES) {
        expect(querySql.values).toContain(activeStatus)
      }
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

  // Spec 0051 (AC-2, AC-11, cross check 7): matching never offers to a deactivated rider. Every candidate
  // query (the nearest rider, the shortlist the travel time and fairness matchers score, and the most
  // senior rider) requires "deactivatedAt" to be null. SQL comments are dropped before the check, so a
  // rule that only survives in a comment does not pass.
  describe('candidate queries skip deactivated riders (spec 0051, AC-2, AC-11)', () => {
    const args = { location: { latitude: 39.36, longitude: 22.95 } }
    const withoutSqlComments = (sql: string) =>
      sql
        .split('\n')
        .map((line) => line.replace(/--.*$/, ''))
        .join('\n')
    const queryText = (): string => {
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1)
      return withoutSqlComments((mockPrisma.$queryRaw.mock.calls[0][0] as Prisma.Sql).sql)
    }
    // The rule must stand as its own AND condition of the candidate query's WHERE.
    const DEACTIVATED_RULE = /\bAND\s+"deactivatedAt" IS NULL\b/

    test('findNearestAvailableCourier requires "deactivatedAt" IS NULL', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([])
      await repository.findNearestAvailableCourier(args)
      const sql = queryText()
      expect(sql).toContain('"deactivatedAt" IS NULL')
      expect(sql).toMatch(DEACTIVATED_RULE)
    })

    test('findNearestAvailableCandidates (the shortlist) requires "deactivatedAt" IS NULL', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([])
      await repository.findNearestAvailableCandidates(args, 5)
      const sql = queryText()
      expect(sql).toContain('"deactivatedAt" IS NULL')
      expect(sql).toMatch(DEACTIVATED_RULE)
    })

    test('findMostSeniorAvailableCourier requires "deactivatedAt" IS NULL', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([])
      await repository.findMostSeniorAvailableCourier(args)
      const sql = queryText()
      expect(sql).toContain('ORDER BY seniority ASC')
      expect(sql).toContain('"deactivatedAt" IS NULL')
      expect(sql).toMatch(DEACTIVATED_RULE)
    })

    test('the rule is never negated or joined with OR', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([])
      await repository.findNearestAvailableCourier(args)
      await repository.findMostSeniorAvailableCourier(args)
      for (const call of mockPrisma.$queryRaw.mock.calls) {
        const sql = withoutSqlComments((call[0] as Prisma.Sql).sql)
        expect(sql).not.toContain('"deactivatedAt" IS NOT NULL')
        expect(sql).not.toMatch(/\bOR\s+"deactivatedAt"/)
      }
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

  // Row 108 review (ruling: "Accept after the deactivation commits"). A deactivation holds the rider's row
  // lock (FOR UPDATE) from its checks to its commit. FOR SHARE is what makes this read wait for it; a plain
  // read would answer from before the commit and the accept would keep the job.
  describe('isDeactivatedWaitingForLock (spec 0051, row 108 review: what an accept asks after its take)', () => {
    // A tagged template call arrives as (strings, ...values).
    const statement = () => {
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1)
      const [strings, ...values] = mockPrisma.$queryRaw.mock.calls[0] as [string[], ...unknown[]]
      return { text: strings.join('?').replace(/\s+/g, ' ').trim(), values }
    }

    test("reads the rider's own Courier row FOR SHARE, the id passed as a value", async () => {
      mockPrisma.$queryRaw.mockResolvedValue([{ deactivated: true }])

      await repository.isDeactivatedWaitingForLock('courier-volos-1')

      const { text, values } = statement()
      expect(text).toMatch(/FROM "Courier" WHERE "id" = \? FOR SHARE$/)
      expect(text).toContain('"deactivatedAt" IS NOT NULL')
      expect(values).toEqual(['courier-volos-1'])
      // Never put into the text itself.
      expect(text).not.toContain('courier-volos-1')
    })

    test('does not wait inside a transaction of its own or take the row for itself (FOR UPDATE)', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([{ deactivated: false }])

      await repository.isDeactivatedWaitingForLock('courier-volos-1')

      expect(statement().text).not.toMatch(/FOR UPDATE|NOWAIT|SKIP LOCKED/)
      expect(mockPrisma.$transaction).not.toHaveBeenCalled()
    })

    test('true for a deactivated rider', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([{ deactivated: true }])
      await expect(repository.isDeactivatedWaitingForLock('courier-volos-1')).resolves.toBe(true)
    })

    test('false for an active rider', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([{ deactivated: false }])
      await expect(repository.isDeactivatedWaitingForLock('courier-volos-1')).resolves.toBe(false)
    })

    test('false for a rider with no row', async () => {
      mockPrisma.$queryRaw.mockResolvedValue([])
      await expect(repository.isDeactivatedWaitingForLock('courier-unknown')).resolves.toBe(false)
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
    test('sets currentLocation and currentLocationAt in the same SQL statement with offline/busy condition', async () => {
      mockPrisma.$executeRaw.mockResolvedValue(1)

      const result = await repository.updateCurrentLocationById('courier-loc-1', {
        latitude: 39.3622,
        longitude: 22.9411,
      })

      expect(result).toBe(true)
      expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(1)
      const strings = mockPrisma.$executeRaw.mock.calls[0]?.[0] as string[]
      const values = mockPrisma.$executeRaw.mock.calls[0]?.slice(1)
      const sqlText = strings.join(' ? ')

      expect(sqlText).toContain('UPDATE "Courier"')
      expect(sqlText).toContain('SET "currentLocation" = ST_GeomFromText(')
      expect(sqlText).toContain('"currentLocationAt" = NOW() AT TIME ZONE \'UTC\'')
      expect(sqlText).toContain('WHERE "id" =')
      expect(sqlText).toContain('"status"::text <>')
      expect(sqlText).toContain('EXISTS')
      expect(values).toContain('POINT(22.9411 39.3622)')
      expect(values).toContain('courier-loc-1')
    })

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
    const getSqlAndValues = (mockFn: jest.Mock, callIndex = 0) => {
      const call = mockFn.mock.calls[callIndex]
      if (!call) return { sqlText: '', values: [] }
      const arg0 = call[0]
      if (Array.isArray(arg0)) {
        return { sqlText: arg0.join(' ? '), values: call.slice(1) }
      }
      if (arg0 && typeof arg0 === 'object' && Array.isArray(arg0.strings)) {
        return { sqlText: arg0.strings.join(' ? '), values: arg0.values ?? call.slice(1) }
      }
      return { sqlText: String(arg0 ?? ''), values: call.slice(1) }
    }

    test('the first query locks the row with FOR UPDATE', async () => {
      txMock.$queryRaw
        .mockResolvedValueOnce([{ status: EnumCourierStatus.ONLINE }])
        .mockResolvedValueOnce([{ createdAt: new Date('2026-12-04T01:00:00.000Z') }])

      await repository.changeStatus('courier-1', EnumCourierStatus.OFFLINE, EnumCourierStatusChangeCause.RIDER)

      expect(txMock.$queryRaw).toHaveBeenCalledTimes(2)
      const { sqlText } = getSqlAndValues(txMock.$queryRaw, 0)
      expect(sqlText).toContain('FOR UPDATE')
      expect(sqlText).toContain('SELECT "status"::text AS "status" FROM "Courier"')
    })

    test('Offline always runs the erase UPDATE (even from Offline) and writes no row when status did not change', async () => {
      txMock.$queryRaw.mockResolvedValue([{ status: EnumCourierStatus.OFFLINE }])

      const result = await repository.changeStatus(
        'courier-1',
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.RIDER
      )

      expect(result).toEqual({ changed: false, fromStatus: EnumCourierStatus.OFFLINE })
      // Offline erase UPDATE was run:
      expect(txMock.$executeRaw).toHaveBeenCalledTimes(1)
      const { sqlText, values } = getSqlAndValues(txMock.$executeRaw, 0)
      expect(sqlText).toContain('UPDATE "Courier"')
      expect(sqlText).toContain('"status" = CAST(')
      expect(sqlText).toContain('"currentLocation" = CASE WHEN EXISTS')
      expect(sqlText).toContain('"currentLocationAt" = CASE WHEN EXISTS')
      expect(sqlText).toContain('WHERE "id" =')
      expect(values).toContain('courier-1')
      // No INSERT into CourierStatusChange was run:
      expect(sqlText).not.toContain('INSERT INTO "CourierStatusChange"')
    })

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

    test('a change writes one INSERT into "CourierStatusChange" with fromStatus, toStatus, cause and adminUserId as parameters and clock_timestamp() in the text', async () => {
      const recordedAt = new Date('2026-12-04T01:05:00.000Z')
      txMock.$queryRaw
        .mockResolvedValueOnce([{ status: EnumCourierStatus.ONLINE }])
        .mockResolvedValueOnce([{ createdAt: recordedAt }])

      const result = await repository.changeStatus(
        'courier-1',
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        'admin-user-42'
      )

      expect(result).toEqual({ changed: true, fromStatus: EnumCourierStatus.ONLINE, changedAt: recordedAt })
      // Offline erase UPDATE runs via $executeRaw; lock + INSERT ... RETURNING run via $queryRaw
      expect(txMock.$executeRaw).toHaveBeenCalledTimes(1)
      expect(txMock.$queryRaw).toHaveBeenCalledTimes(2)

      const { sqlText: insertSql, values: insertValues } = getSqlAndValues(txMock.$queryRaw, 1)
      expect(insertSql).toContain('INSERT INTO "CourierStatusChange"')
      expect(insertSql).toContain('clock_timestamp()')
      expect(insertSql).toContain('RETURNING "createdAt"')

      expect(insertValues).toContain(EnumCourierStatus.ONLINE)
      expect(insertValues).toContain(EnumCourierStatus.OFFLINE)
      expect(insertValues).toContain(EnumCourierStatusChangeCause.ADMIN)
      expect(insertValues).toContain('admin-user-42')
    })

    test('non-offline status change updates courier and inserts CourierStatusChange', async () => {
      const recordedAt = new Date('2026-12-04T01:10:00.000Z')
      txMock.$queryRaw
        .mockResolvedValueOnce([{ status: EnumCourierStatus.ONLINE }])
        .mockResolvedValueOnce([{ createdAt: recordedAt }])

      const result = await repository.changeStatus(
        'courier-1',
        EnumCourierStatus.LAST_CALL,
        EnumCourierStatusChangeCause.RIDER
      )

      expect(result).toEqual({ changed: true, fromStatus: EnumCourierStatus.ONLINE, changedAt: recordedAt })
      expect(txMock.courier.update).toHaveBeenCalledWith({
        where: { id: 'courier-1' },
        data: { status: EnumCourierStatus.LAST_CALL },
      })
      expect(txMock.$executeRaw).not.toHaveBeenCalled()
      expect(txMock.$queryRaw).toHaveBeenCalledTimes(2)
      const { sqlText: insertSql } = getSqlAndValues(txMock.$queryRaw, 1)
      expect(insertSql).toContain('INSERT INTO "CourierStatusChange"')
      expect(insertSql).toContain('clock_timestamp()')
      expect(insertSql).toContain('RETURNING "createdAt"')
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

  describe('clearLocationIfOfflineAndFree (spec 0038 AC-15)', () => {
    test('clears location for single courier when courierId is passed', async () => {
      await repository.clearLocationIfOfflineAndFree('courier-loc-1')

      expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(1)
      const strings = mockPrisma.$executeRaw.mock.calls[0]?.[0] as string[]
      const values = mockPrisma.$executeRaw.mock.calls[0]?.slice(1)
      const sqlText = strings.join(' ? ')

      expect(sqlText).toContain('UPDATE "Courier"')
      expect(sqlText).toContain('"currentLocation" = NULL, "currentLocationAt" = NULL')
      expect(sqlText).toContain('"status"::text =')
      expect(sqlText).toContain('NOT EXISTS')
      expect(JSON.stringify(values)).toContain('\\"id\\" =')
      expect(JSON.stringify(values)).toContain('courier-loc-1')
    })

    test('clears location for all offline and free couriers when courierId is omitted', async () => {
      await repository.clearLocationIfOfflineAndFree()

      expect(mockPrisma.$executeRaw).toHaveBeenCalledTimes(1)
      const strings = mockPrisma.$executeRaw.mock.calls[0]?.[0] as string[]
      const values = mockPrisma.$executeRaw.mock.calls[0]?.slice(1)
      const sqlText = strings.join(' ? ')

      expect(sqlText).toContain('UPDATE "Courier"')
      expect(sqlText).toContain('"currentLocation" = NULL, "currentLocationAt" = NULL')
      expect(sqlText).toContain('"status"::text =')
      expect(sqlText).toContain('NOT EXISTS')
      expect(sqlText).not.toContain('"id" =')
    })
  })

  // Spec 0048 (AC-11, cross check 10, review of row 80): counting active deliveries for the limit of two
  describe('liveDeliveryCount', () => {
    test('queries live delivery count with liveDeliveryCountSql including taken offers', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([{ held: 2 }])
      const count = await repository.liveDeliveryCount('courier-volos-1')

      expect(count).toBe(2)
      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1)
      const query: Prisma.Sql = mockPrisma.$queryRaw.mock.calls[0][0]
      expect(query.sql).toContain('SELECT (SELECT COUNT(*)::int FROM "Delivery" WHERE')
      expect(query.sql).toContain('("Delivery"."courierId" IS NULL OR "Delivery"."courierId" =')
      expect(query.values.filter((v) => v === 'courier-volos-1')).toHaveLength(3)
    })

    test('excludes exceptDeliveryId when provided', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([{ held: 1 }])
      const count = await repository.liveDeliveryCount('courier-volos-1', 'del-except-1')

      expect(count).toBe(1)
      const query: Prisma.Sql = mockPrisma.$queryRaw.mock.calls[0][0]
      expect(query.sql).toContain('"Delivery"."id" <>')
      expect(query.values).toContain('del-except-1')
    })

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

    test('builds SQL text with JOIN LATERAL, job statuses, distance, courier active statuses, and limit', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([])

      await repository.findAddOnCandidates(defaultArgs, 5)

      expect(mockPrisma.$queryRaw).toHaveBeenCalledTimes(1)
      const querySql: Prisma.Sql = mockPrisma.$queryRaw.mock.calls[0][0]
      expect(querySql).toBeDefined()
      expect(typeof querySql.sql).toBe('string')
      expect(Array.isArray(querySql.values)).toBe(true)

      // Query structure: selects id, jobId, currentLocation as GeoJSON, and distance
      expect(querySql.sql).toContain('SELECT')
      expect(querySql.sql).toContain('"Courier"."id"')
      expect(querySql.sql).toContain('"job"."jobId"')
      expect(querySql.sql).toContain('ST_AsGeoJSON("Courier"."currentLocation") AS "currentLocation"')
      expect(querySql.sql).toContain('FROM "Courier"')

      // JOIN LATERAL for the rider's current job
      expect(querySql.sql).toContain('JOIN LATERAL (')
      expect(querySql.sql).toContain('SELECT "Delivery"."id" AS "jobId"')
      expect(querySql.sql).toContain('FROM "Delivery"')
      expect(querySql.sql).toContain('"Delivery"."courierId" = "Courier"."id"')
      expect(querySql.sql).toContain('"Delivery"."status"::text IN')
      expect(querySql.sql).toContain('LIMIT 1')
      expect(querySql.sql).toContain(') AS "job" ON TRUE')

      // Default job statuses are DELIVERY_ONGOING_STATUSES
      for (const status of DELIVERY_ONGOING_STATUSES) {
        expect(querySql.values).toContain(status)
      }

      // Courier active statuses: ONLINE and LAST_CALL
      expect(querySql.sql).toContain('"Courier"."status"::text IN')
      expect(querySql.values).toContain(EnumCourierStatus.ONLINE)
      expect(querySql.values).toContain(EnumCourierStatus.LAST_CALL)

      // Order by distance and limit
      expect(querySql.sql).toContain('ORDER BY distance')
      expect(querySql.sql).toContain('LIMIT')
      expect(querySql.values).toContain(5)
    })

    test('restricts lateral job statuses when custom jobStatuses are passed (e.g. BEFORE_PICKUP moment)', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([])

      const beforePickupStatuses = [EnumDeliveryStatus.ACCEPTED, EnumDeliveryStatus.DISPATCHED]
      await repository.findAddOnCandidates(defaultArgs, 5, beforePickupStatuses)

      const querySql: Prisma.Sql = mockPrisma.$queryRaw.mock.calls[0][0]
      // The lateral join binds jobStatuses right after the location coordinates (values[0] and values[1])
      const lateralBoundStatuses = querySql.values.slice(2, 2 + beforePickupStatuses.length)
      expect(lateralBoundStatuses).toEqual(beforePickupStatuses)
      // The lateral join parameters only have ACCEPTED and DISPATCHED, not PICKED_UP
      expect(lateralBoundStatuses).not.toContain(EnumDeliveryStatus.PICKED_UP)
      expect(lateralBoundStatuses).not.toContain(EnumDeliveryStatus.ON_THE_WAY)
    })

    test('includes restaurant condition under sameRestaurantAs (agy review fix eaf23ca)', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([])

      await repository.findAddOnCandidates(
        {
          ...defaultArgs,
          sameRestaurantAs: { partnerId: 'partner-kitchen-1', pickupLocationId: 'loc-pickup-1' },
        },
        5
      )

      const querySql: Prisma.Sql = mockPrisma.$queryRaw.mock.calls[0][0]
      expect(querySql.sql).toContain('AND "Delivery"."partnerId" =')
      expect(querySql.sql).toContain('AND "Delivery"."pickupLocationId" =')
      expect(querySql.values).toContain('partner-kitchen-1')
      expect(querySql.values).toContain('loc-pickup-1')
    })

    test('omits restaurant condition when sameRestaurantAs is undefined', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([])

      await repository.findAddOnCandidates(defaultArgs, 5)

      const querySql: Prisma.Sql = mockPrisma.$queryRaw.mock.calls[0][0]
      expect(querySql.sql).not.toContain('"Delivery"."partnerId" =')
      expect(querySql.sql).not.toContain('"Delivery"."pickupLocationId" =')
    })

    test('enforces busy rule: exactly 1 live delivery (never a third, never beside open offer)', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([])

      await repository.findAddOnCandidates(defaultArgs, 5)

      const querySql: Prisma.Sql = mockPrisma.$queryRaw.mock.calls[0][0]
      // Checks liveDeliveryCountSql("Courier"."id") = 1
      expect(querySql.sql).toContain('SELECT COUNT(*)::int FROM "Delivery" WHERE')
      expect(querySql.sql).toContain(') = 1')
    })

    test('enforces active SOS exclusion, deactivated null, and currentLocation not null', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([])

      await repository.findAddOnCandidates(defaultArgs, 5)

      const querySql: Prisma.Sql = mockPrisma.$queryRaw.mock.calls[0][0]
      // SOS check
      expect(querySql.sql).toContain('NOT EXISTS')
      expect(querySql.sql).toContain('"SosIncident"."courierId" = "Courier"."id"')
      expect(querySql.sql).toContain('"SosIncident"."closedAt" IS NULL')
      // Deactivated check
      expect(querySql.sql).toContain('AND "Courier"."deactivatedAt" IS NULL')
      // Current location not null
      expect(querySql.sql).toContain('"Courier"."currentLocation" IS NOT NULL')
    })

    test('applies boxRoomCondition and siblingLegCondition when provided in args', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([])

      await repository.findAddOnCandidates(
        {
          ...defaultArgs,
          boxUnits: 35,
          siblingOfDeliveryId: 'del-parent-order',
        },
        5
      )

      const querySql: Prisma.Sql = mockPrisma.$queryRaw.mock.calls[0][0]
      // Box room condition
      expect(querySql.sql).toContain('-- Room left in the box (spec 0043, AC-5)')
      expect(querySql.sql).toContain('SELECT COALESCE(SUM("Delivery"."boxUnits"), 0)::int FROM "Delivery"')
      expect(querySql.sql).toContain('+ ? <= ?')
      expect(querySql.values).toContain(35)
      expect(querySql.values).toContain(100)
      // Sibling leg condition
      expect(querySql.sql).toContain('-- Not a rider holding another leg of this order (spec 0046, AC-4)')
      expect(querySql.values).toContain('del-parent-order')
    })

    test('supports optional excludeCourierIds and maxDistanceInKM', async () => {
      mockPrisma.$queryRaw.mockResolvedValueOnce([])

      await repository.findAddOnCandidates(
        {
          ...defaultArgs,
          excludeCourierIds: ['courier-skip-1'],
          maxDistanceInKM: 3,
        },
        5
      )

      const querySql: Prisma.Sql = mockPrisma.$queryRaw.mock.calls[0][0]
      expect(querySql.sql).toContain('AND "Courier"."id" NOT IN')
      expect(querySql.values).toContain('courier-skip-1')
      expect(querySql.sql).toContain('ST_Distance("Courier"."currentLocation"::geography')
      expect(querySql.values).toContain(3000) // 3 km in metres
    })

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
