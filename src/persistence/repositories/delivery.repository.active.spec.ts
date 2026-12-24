import { EnumDeliveryStatus, Prisma } from '@prisma/types'
import { DeliveryRepository } from './delivery.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { DELIVERY_ONGOING_STATUSES } from 'src/shared-types'
import { LocationEntity } from 'src/domains/location/entities/location.entity'
import { StackStop } from 'src/domains/delivery/stack'

describe('DeliveryRepository - mid-job add-ons (spec 0048 row 81, rulings & decision 81.22)', () => {
  let repository: DeliveryRepository
  let mockPrisma: any
  let fakeTx: {
    $queryRaw: jest.Mock
    delivery: {
      count: jest.Mock
      findUnique: jest.Mock
      findUniqueOrThrow: jest.Mock
      updateMany: jest.Mock
    }
  }

  beforeEach(() => {
    fakeTx = {
      $queryRaw: jest.fn(),
      delivery: {
        count: jest.fn(),
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        updateMany: jest.fn(),
      },
    }

    // Interactive transaction mock: executes the callback with fakeTx.
    // If the callback throws (such as RollBack), the transaction promise rejects.
    mockPrisma = {
      $transaction: jest.fn(async (cb: (tx: any) => Promise<any>) => cb(fakeTx)),
      delivery: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    }

    repository = new DeliveryRepository(mockPrisma as unknown as PrismaService)
  })

  describe('claimAddOnWithinBox (spec 0048 AC-6, AC-11, decision 81.22)', () => {
    const courierId = 'courier-r81'
    const deliveryId = 'del-addon-1'
    const jobId = 'job-held-1'
    const allowedJobStatuses: EnumDeliveryStatus[] = [
      EnumDeliveryStatus.ACCEPTED,
      EnumDeliveryStatus.DISPATCHED,
    ]

    test('happy path: returns CLAIMED when rider holds exactly the job in an allowed status and box fits', async () => {
      // 1. Not deactivated
      fakeTx.$queryRaw.mockResolvedValueOnce([{ deactivated: false }])
      // 2. Sibling leg check: no sibling leg held
      fakeTx.$queryRaw.mockResolvedValueOnce([{ exists: false }])
      // 3. Live delivery count: exactly 1 held
      fakeTx.$queryRaw.mockResolvedValueOnce([{ held: 1 }])
      // 4. Job check: held job is still this courier's in allowedJobStatuses
      fakeTx.delivery.count.mockResolvedValueOnce(1)
      // 5. Read delivery boxUnits
      fakeTx.delivery.findUnique.mockResolvedValueOnce({ boxUnits: 30 })
      // 6. Held box units sum
      fakeTx.$queryRaw.mockResolvedValueOnce([{ held: 20 }]) // 20 + 30 = 50 <= 100
      // 7. Update conditional write hits
      fakeTx.delivery.updateMany.mockResolvedValueOnce({ count: 1 })

      const outcome = await repository.claimAddOnWithinBox(
        deliveryId,
        courierId,
        jobId,
        allowedJobStatuses,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER },
        { matchedCourierId: courierId }
      )

      expect(outcome).toBe('CLAIMED')
      expect(fakeTx.delivery.count).toHaveBeenCalledWith({
        where: {
          id: jobId,
          courierId,
          status: { in: allowedJobStatuses },
        },
      })
      expect(fakeTx.delivery.updateMany).toHaveBeenCalledWith({
        where: {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          id: deliveryId,
          boxUnits: 30,
        },
        data: { matchedCourierId: courierId },
      })
    })

    test('returns JOB_CHANGED when held job count is 0 (job completed, dropped off, or reassigned)', async () => {
      fakeTx.$queryRaw.mockResolvedValueOnce([{ deactivated: false }])
      fakeTx.$queryRaw.mockResolvedValueOnce([{ exists: false }])
      fakeTx.$queryRaw.mockResolvedValueOnce([{ held: 1 }]) // live count was 1
      // Job count returns 0 because jobId is no longer held by courierId in allowedJobStatuses
      fakeTx.delivery.count.mockResolvedValueOnce(0)

      const outcome = await repository.claimAddOnWithinBox(
        deliveryId,
        courierId,
        jobId,
        allowedJobStatuses,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER },
        { matchedCourierId: courierId }
      )

      expect(outcome).toBe('JOB_CHANGED')
      // Delivery was never read or updated
      expect(fakeTx.delivery.findUnique).not.toHaveBeenCalled()
      expect(fakeTx.delivery.updateMany).not.toHaveBeenCalled()
    })

    test('returns JOB_CHANGED when live delivery count is not 1 (e.g. held count is 0)', async () => {
      fakeTx.$queryRaw.mockResolvedValueOnce([{ deactivated: false }])
      fakeTx.$queryRaw.mockResolvedValueOnce([{ exists: false }])
      // Live count is 0 (rider finished job)
      fakeTx.$queryRaw.mockResolvedValueOnce([{ held: 0 }])
      fakeTx.delivery.count.mockResolvedValueOnce(1)

      const outcome = await repository.claimAddOnWithinBox(
        deliveryId,
        courierId,
        jobId,
        allowedJobStatuses,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER },
        { matchedCourierId: courierId }
      )

      expect(outcome).toBe('JOB_CHANGED')
      expect(fakeTx.delivery.findUnique).not.toHaveBeenCalled()
      expect(fakeTx.delivery.updateMany).not.toHaveBeenCalled()
    })

    test('returns JOB_CHANGED when held job transitioned past the allowed addOnMoment status', async () => {
      // E.g. Moment was BEFORE_PICKUP (job must be ACCEPTED or DISPATCHED),
      // but rider tapped PICKED_UP in the moment between matching and claim.
      fakeTx.$queryRaw.mockResolvedValueOnce([{ deactivated: false }])
      fakeTx.$queryRaw.mockResolvedValueOnce([{ exists: false }])
      fakeTx.$queryRaw.mockResolvedValueOnce([{ held: 1 }])
      // Count query filters by status: { in: allowedJobStatuses }.
      // Since status in DB is now PICKED_UP, count returns 0.
      fakeTx.delivery.count.mockResolvedValueOnce(0)

      const outcome = await repository.claimAddOnWithinBox(
        deliveryId,
        courierId,
        jobId,
        [EnumDeliveryStatus.ACCEPTED, EnumDeliveryStatus.DISPATCHED],
        { status: EnumDeliveryStatus.ASSIGNING_COURIER },
        { matchedCourierId: courierId }
      )

      expect(outcome).toBe('JOB_CHANGED')
      expect(fakeTx.delivery.updateMany).not.toHaveBeenCalled()
    })

    test('returns BOX_FULL when held job and add-on exceed 100 box units', async () => {
      fakeTx.$queryRaw.mockResolvedValueOnce([{ deactivated: false }])
      fakeTx.$queryRaw.mockResolvedValueOnce([{ exists: false }])
      fakeTx.$queryRaw.mockResolvedValueOnce([{ held: 1 }])
      fakeTx.delivery.count.mockResolvedValueOnce(1)
      fakeTx.delivery.findUnique.mockResolvedValueOnce({ boxUnits: 60 })
      fakeTx.$queryRaw.mockResolvedValueOnce([{ held: 50 }]) // 50 + 60 = 110 > 100

      const outcome = await repository.claimAddOnWithinBox(
        deliveryId,
        courierId,
        jobId,
        allowedJobStatuses,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER },
        { matchedCourierId: courierId }
      )

      expect(outcome).toBe('BOX_FULL')
      expect(fakeTx.delivery.updateMany).not.toHaveBeenCalled()
    })

    test('returns NOT_WAITING when delivery conditional write misses', async () => {
      fakeTx.$queryRaw.mockResolvedValueOnce([{ deactivated: false }])
      fakeTx.$queryRaw.mockResolvedValueOnce([{ exists: false }])
      fakeTx.$queryRaw.mockResolvedValueOnce([{ held: 1 }])
      fakeTx.delivery.count.mockResolvedValueOnce(1)
      fakeTx.delivery.findUnique.mockResolvedValueOnce({ boxUnits: 30 })
      fakeTx.$queryRaw.mockResolvedValueOnce([{ held: 20 }])
      // Missed write: count === 0
      fakeTx.delivery.updateMany.mockResolvedValueOnce({ count: 0 })

      const outcome = await repository.claimAddOnWithinBox(
        deliveryId,
        courierId,
        jobId,
        allowedJobStatuses,
        { status: EnumDeliveryStatus.ASSIGNING_COURIER },
        { matchedCourierId: courierId }
      )

      expect(outcome).toBe('NOT_WAITING')
    })
  })

  describe('joinAcceptedAddOn (spec 0048 AC-10, agy review fix 6a3720c, decision 81.22)', () => {
    const courierId = 'courier-r81'
    const addOnId = 'del-addon-1'
    const jobId = 'job-held-1'
    const stops: StackStop[] = [
      { deliveryId: jobId, stop: 'PICKUP' },
      { deliveryId: addOnId, stop: 'PICKUP' },
      { deliveryId: jobId, stop: 'DROPOFF' },
      { deliveryId: addOnId, stop: 'DROPOFF' },
    ]

    test('happy path: joins both deliveries into the same offerGroupId and stopSequence', async () => {
      // Both updateMany calls return count: 1
      fakeTx.delivery.updateMany
        .mockResolvedValueOnce({ count: 1 }) // job update
        .mockResolvedValueOnce({ count: 1 }) // addOn update
      fakeTx.delivery.findUniqueOrThrow.mockResolvedValueOnce({ status: EnumDeliveryStatus.DISPATCHED })

      const joined = await repository.joinAcceptedAddOn(addOnId, jobId, courierId, stops)

      // Row 146 review: returns job status from inside the transaction, not boolean true
      expect(joined).toBe(EnumDeliveryStatus.DISPATCHED)
      expect(joined).not.toBe(true)
      expect(fakeTx.delivery.findUniqueOrThrow).toHaveBeenCalledWith({
        where: { id: jobId },
        select: { status: true },
      })
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1)

      // 1. Job updated with groupId and stopSequence
      expect(fakeTx.delivery.updateMany).toHaveBeenNthCalledWith(1, {
        where: { id: jobId, courierId, status: { in: DELIVERY_ONGOING_STATUSES } },
        data: {
          offerGroupId: expect.any(String),
          stopSequence: stops.map((s) => ({ deliveryId: s.deliveryId, stop: s.stop })),
        },
      })

      // 2. Add-on updated with same groupId and stopSequence, filtering by ongoing status
      const assignedGroupId = fakeTx.delivery.updateMany.mock.calls[0][0].data.offerGroupId
      expect(fakeTx.delivery.updateMany).toHaveBeenNthCalledWith(2, {
        where: { id: addOnId, courierId, status: { in: DELIVERY_ONGOING_STATUSES } },
        data: {
          offerGroupId: assignedGroupId,
          stopSequence: stops.map((s) => ({ deliveryId: s.deliveryId, stop: s.stop })),
        },
      })

      // Fallback cleanup not called on success
      expect(mockPrisma.delivery.updateMany).not.toHaveBeenCalled()
    })

    test('job miss: when job is no longer ongoing with this courier, rolls back and clears stopSequence on addOn', async () => {
      // Job update misses (count: 0) because job ended or moved
      fakeTx.delivery.updateMany.mockResolvedValueOnce({ count: 0 })

      const joined = await repository.joinAcceptedAddOn(addOnId, jobId, courierId, stops)

      // Returns null on rollback: never a status, never false
      expect(joined).toBeNull()
      expect(joined).not.toBe(false)
      expect(joined).not.toBe(EnumDeliveryStatus.DISPATCHED)
      // addOn update inside transaction was not called because job threw RollBack
      expect(fakeTx.delivery.updateMany).toHaveBeenCalledTimes(1)
      // Outside transaction: addOn's stopSequence is cleared to DbNull so it goes on alone
      expect(mockPrisma.delivery.updateMany).toHaveBeenCalledWith({
        where: { id: addOnId },
        data: { stopSequence: Prisma.DbNull },
      })
    })

    test('add-on miss (agy review fix 6a3720c): when add-on update misses, transaction rolls back so job keeps no orphan groupId', async () => {
      // Job update hits (count: 1), but addOn update misses (count: 0 - e.g. admin moved addOn order)
      fakeTx.delivery.updateMany
        .mockResolvedValueOnce({ count: 1 }) // job write hits
        .mockResolvedValueOnce({ count: 0 }) // addOn write misses

      const joined = await repository.joinAcceptedAddOn(addOnId, jobId, courierId, stops)

      // Returns null on rollback: never a status, never false
      expect(joined).toBeNull()
      expect(joined).not.toBe(false)
      expect(joined).not.toBe(EnumDeliveryStatus.DISPATCHED)
      expect(fakeTx.delivery.updateMany).toHaveBeenCalledTimes(2)

      // The transaction threw RollBack, rolling back the job update in the DB.
      // Outside transaction: addOn's stopSequence is cleared to DbNull
      expect(mockPrisma.delivery.updateMany).toHaveBeenCalledWith({
        where: { id: addOnId },
        data: { stopSequence: Prisma.DbNull },
      })
    })

    test('rethrows unexpected database error that is not a RollBack', async () => {
      const dbError = new Error('Database connection failed')
      fakeTx.delivery.updateMany.mockRejectedValueOnce(dbError)

      await expect(repository.joinAcceptedAddOn(addOnId, jobId, courierId, stops)).rejects.toThrow(
        'Database connection failed'
      )

      expect(mockPrisma.delivery.updateMany).not.toHaveBeenCalled()
    })

    test('the add on update carries the ongoing status filter (row 146 review fix 176f818)', async () => {
      fakeTx.delivery.updateMany
        .mockResolvedValueOnce({ count: 1 }) // job update
        .mockResolvedValueOnce({ count: 1 }) // addOn update
      fakeTx.delivery.findUniqueOrThrow.mockResolvedValueOnce({ status: EnumDeliveryStatus.ACCEPTED })

      await repository.joinAcceptedAddOn(addOnId, jobId, courierId, stops)

      // Add-on update must carry status filter { in: DELIVERY_ONGOING_STATUSES }
      expect(fakeTx.delivery.updateMany).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          where: {
            id: addOnId,
            courierId,
            status: { in: DELIVERY_ONGOING_STATUSES },
          },
        })
      )
    })

    test('when add on is cancelled between accept and join, update matches nothing (count 0), transaction rolls back, job keeps no groupId, add on stop list is cleared, and joinAcceptedAddOn returns null', async () => {
      // In the database: job is ongoing, but add-on was cancelled between its accept and this join.
      // Under spec 0015, a cancelled order keeps courierId for payout accounting, but its status is CANCELED.
      const dbAddOn = {
        id: addOnId,
        courierId,
        status: EnumDeliveryStatus.CANCELED,
      }

      fakeTx.delivery.updateMany.mockImplementation(async ({ where }: { where: any }) => {
        if (where.id === jobId) return { count: 1 }
        if (where.id === addOnId) {
          // If the update checks ongoing status: CANCELED is not ongoing -> 0 matches.
          // If the status filter is dropped (the bug): id and courierId match -> 1 match.
          const matchesStatus = where.status?.in ? where.status.in.includes(dbAddOn.status) : true
          const matchesCourier = where.courierId === dbAddOn.courierId
          return { count: matchesStatus && matchesCourier ? 1 : 0 }
        }
        return { count: 0 }
      })
      fakeTx.delivery.findUniqueOrThrow.mockResolvedValue({ status: EnumDeliveryStatus.ACCEPTED })

      const joined = await repository.joinAcceptedAddOn(addOnId, jobId, courierId, stops)

      // 1. Returns null on rollback (never the job's status)
      expect(joined).toBeNull()

      // 2. Transaction rolled back: job was never read for commit, findUniqueOrThrow never called
      expect(fakeTx.delivery.findUniqueOrThrow).not.toHaveBeenCalled()

      // 3. Add-on stopSequence cleared outside the rolled-back transaction so it goes on alone
      expect(mockPrisma.delivery.updateMany).toHaveBeenCalledWith({
        where: { id: addOnId },
        data: { stopSequence: Prisma.DbNull },
      })
    })
  })

  describe('findTakenGroupMembers (decision 128.6)', () => {
    test('queries deliveries for offerGroupId, matchedCourierId, offeredAt, courierId, and ASSIGNING_COURIER status', async () => {
      const offeredAt = new Date('2026-11-23T08:00:00Z')
      const mockRows = [
        {
          id: 'del-1',
          offerGroupId: 'grp-stack-1',
          matchedCourierId: 'courier-r80',
          courierId: 'courier-r80',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          offeredAt,
          createdAt: new Date('2026-11-23T07:55:00Z'),
        },
        {
          id: 'del-2',
          offerGroupId: 'grp-stack-1',
          matchedCourierId: 'courier-r80',
          courierId: 'courier-r80',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          offeredAt,
          createdAt: new Date('2026-11-23T07:56:00Z'),
        },
      ]
      mockPrisma.delivery.findMany = jest.fn().mockResolvedValueOnce(mockRows)

      const result = await repository.findTakenGroupMembers('grp-stack-1', 'courier-r80', offeredAt)

      expect(mockPrisma.delivery.findMany).toHaveBeenCalledWith({
        where: {
          offerGroupId: 'grp-stack-1',
          matchedCourierId: 'courier-r80',
          offeredAt,
          courierId: 'courier-r80',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })
      expect(result).toHaveLength(2)
      expect(result[0]?.id).toBe('del-1')
      expect(result[1]?.id).toBe('del-2')
    })
  })

  describe('findTakenNotAccepted (spec 0048, widened by row 172 & reviews)', () => {
    test("findTakenNotAccepted's where has status ASSIGNING_COURIER, courierId not null, updatedAt lt before, and NO offerGroupId condition; returns only rows whose matchedCourierId equals courierId and logs mismatched rows (row 172)", async () => {
      const before = new Date('2026-11-26T01:00:00.000Z')
      const mockRows = [
        {
          id: 'del-single-matched',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: 'courier-1',
          matchedCourierId: 'courier-1',
          offerGroupId: null,
          updatedAt: new Date('2026-11-26T00:58:00.000Z'),
        },
        {
          id: 'del-pair-matched',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: 'courier-2',
          matchedCourierId: 'courier-2',
          offerGroupId: 'grp-pair-1',
          updatedAt: new Date('2026-11-26T00:57:00.000Z'),
        },
        {
          id: 'del-unmatched-courier',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: 'courier-3',
          matchedCourierId: 'courier-4',
          offerGroupId: null,
          updatedAt: new Date('2026-11-26T00:56:00.000Z'),
        },
      ]
      mockPrisma.delivery.findMany = jest.fn().mockResolvedValueOnce(mockRows)
      const warnSpy = jest.spyOn((repository as any).logger, 'warn')

      const result = await repository.findTakenNotAccepted(before)

      expect(mockPrisma.delivery.findMany).toHaveBeenCalledWith({
        where: {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: { not: null },
          updatedAt: { lt: before },
        },
        orderBy: { updatedAt: 'asc' },
        take: 50,
      })

      // Pin that there is NO offerGroupId condition in where
      const findManyCall = mockPrisma.delivery.findMany.mock.calls[0][0]
      expect(findManyCall.where).not.toHaveProperty('offerGroupId')
      expect(findManyCall.where.offerGroupId).toBeUndefined()
      expect(findManyCall.where.updatedAt).toEqual({ lt: before })

      // Returns only rows whose matchedCourierId equals courierId
      expect(result).toHaveLength(2)
      expect(result.map((r) => r.id)).toEqual(['del-single-matched', 'del-pair-matched'])
      for (const entity of result) {
        expect(entity.matchedCourierId).toBe(entity.courierId)
      }

      // Pin that mismatched rows are logged (Fable review & ruling 3)
      expect(warnSpy).toHaveBeenCalledWith(
        'Taken deliveries whose rider is not the one offered, left to an admin: del-unmatched-courier'
      )
    })

    test('findTakenNotAccepted excludes fresh claims (updatedAt >= before) via where.updatedAt.lt', async () => {
      const before = new Date('2026-11-26T01:00:00.000Z')
      const mockDatabase = [
        {
          id: 'del-claimed-fresh',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: 'courier-fresh',
          matchedCourierId: 'courier-fresh',
          offerGroupId: null,
          updatedAt: new Date('2026-11-26T01:00:30.000Z'), // >= before (claimed 30s ago)
        },
        {
          id: 'del-claimed-exact-boundary',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: 'courier-boundary',
          matchedCourierId: 'courier-boundary',
          offerGroupId: null,
          updatedAt: new Date('2026-11-26T01:00:00.000Z'), // == before
        },
        {
          id: 'del-claimed-old-enough',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          courierId: 'courier-old',
          matchedCourierId: 'courier-old',
          offerGroupId: null,
          updatedAt: new Date('2026-11-26T00:58:30.000Z'), // < before (claimed 1.5 min ago)
        },
      ]

      // Simulate Prisma filtering with where: { updatedAt: { lt: before } }
      mockPrisma.delivery.findMany = jest.fn().mockImplementation(({ where }: any) => {
        return mockDatabase.filter(
          (row) =>
            row.status === where.status &&
            row.courierId !== null &&
            row.updatedAt.getTime() < where.updatedAt.lt.getTime()
        )
      })

      const result = await repository.findTakenNotAccepted(before)

      expect(result).toHaveLength(1)
      expect(result[0]?.id).toBe('del-claimed-old-enough')
      expect(result.map((r) => r.id)).not.toContain('del-claimed-fresh')
      expect(result.map((r) => r.id)).not.toContain('del-claimed-exact-boundary')
    })
  })

  describe('Spec 0061: waiting order sweep queries (findLateOffers, findWaitingForCourier)', () => {
    describe('findLateOffers (AC-5, AC-8)', () => {
      test('queries open offers with a deadline strictly before `before`, courierId null, oldest deadline first, capped by `take`', async () => {
        const before = new Date('2026-12-03T12:00:00.000Z')
        const offeredAt = new Date('2026-12-03T11:57:00.000Z')
        mockPrisma.delivery.findMany = jest.fn().mockResolvedValueOnce([
          { id: 'del-late-1', matchedCourierId: 'courier-1', offeredAt },
        ])

        const rows = await repository.findLateOffers(before, 50)

        expect(mockPrisma.delivery.findMany).toHaveBeenCalledWith({
          where: {
            status: EnumDeliveryStatus.ASSIGNING_COURIER,
            matchedCourierId: { not: null },
            courierId: null,
            offeredAt: { not: null },
            offerExpiresAt: { lt: before },
          },
          select: { id: true, matchedCourierId: true, offeredAt: true },
          orderBy: [{ offerExpiresAt: 'asc' }, { id: 'asc' }],
          take: 50,
        })
        expect(rows).toEqual([{ id: 'del-late-1', matchedCourierId: 'courier-1', offeredAt }])
      })

      test('excludes hand offers (no deadline), taken offers (courierId set), and offers less than 60s late (59s late)', async () => {
        const now = new Date('2026-12-03T12:01:00.000Z')
        const before = new Date(now.getTime() - 60 * 1000) // 12:00:00.000Z
        const mockDatabase = [
          {
            id: 'del-61s-late',
            status: EnumDeliveryStatus.ASSIGNING_COURIER,
            matchedCourierId: 'courier-1',
            courierId: null,
            offeredAt: new Date('2026-12-03T11:59:30.000Z'),
            offerExpiresAt: new Date(now.getTime() - 61 * 1000), // 11:59:59.000Z (< before)
          },
          {
            id: 'del-59s-late',
            status: EnumDeliveryStatus.ASSIGNING_COURIER,
            matchedCourierId: 'courier-2',
            courierId: null,
            offeredAt: new Date('2026-12-03T11:59:31.000Z'),
            offerExpiresAt: new Date(now.getTime() - 59 * 1000), // 12:00:01.000Z (>= before)
          },
          {
            id: 'del-hand-offer-no-deadline',
            status: EnumDeliveryStatus.ASSIGNING_COURIER,
            matchedCourierId: 'courier-3',
            courierId: null,
            offeredAt: new Date('2026-12-03T11:50:00.000Z'),
            offerExpiresAt: null, // hand offer or expiry-off offer
          },
          {
            id: 'del-taken-by-rider',
            status: EnumDeliveryStatus.ASSIGNING_COURIER,
            matchedCourierId: 'courier-4',
            courierId: 'courier-4', // already taken
            offeredAt: new Date('2026-12-03T11:50:00.000Z'),
            offerExpiresAt: new Date(now.getTime() - 120 * 1000),
          },
        ]

        // Simulate Prisma's exact WHERE clause evaluation (SQL `offerExpiresAt < before` is false for NULL).
        mockPrisma.delivery.findMany = jest.fn().mockImplementation(({ where, take }: any) => {
          return mockDatabase
            .filter((row) => {
              if (row.status !== where.status) return false
              if (where.matchedCourierId?.not === null && row.matchedCourierId === null) return false
              if (where.courierId === null && row.courierId !== null) return false
              if (where.offeredAt?.not === null && row.offeredAt === null) return false
              if (where.offerExpiresAt?.lt) {
                if (row.offerExpiresAt === null) return false
                if (row.offerExpiresAt.getTime() >= where.offerExpiresAt.lt.getTime()) return false
              }
              return true
            })
            .slice(0, take)
        })

        const result = await repository.findLateOffers(before, 50)

        expect(result.map((r) => r.id)).toEqual(['del-61s-late'])
      })
    })

    describe('findWaitingForCourier (AC-4)', () => {
      test('queries deliveries in ASSIGNING_COURIER with neither matchedCourierId nor courierId, oldest createdAt first', async () => {
        const createdAt = new Date('2026-12-03T11:00:00.000Z')
        mockPrisma.delivery.findMany = jest.fn().mockResolvedValueOnce([{ id: 'del-wait-1', createdAt }])

        const rows = await repository.findWaitingForCourier()

        expect(mockPrisma.delivery.findMany).toHaveBeenCalledWith({
          where: {
            status: EnumDeliveryStatus.ASSIGNING_COURIER,
            matchedCourierId: null,
            courierId: null,
          },
          select: { id: true, createdAt: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        })
        expect(rows).toEqual([{ id: 'del-wait-1', createdAt }])
      })
    })
  })

  describe('isRiderOnDelivery (row 196)', () => {
    const deliveryId = 'del-row196-1'
    const courierId = 'courier-row196-1'

    beforeEach(() => {
      // Top-level prisma.delivery.count is used outside interactive transactions.
      mockPrisma.delivery.count = jest.fn()
    })

    test('returns true when count is 1 and queries by delivery id with matchedCourierId or courierId', async () => {
      mockPrisma.delivery.count.mockResolvedValueOnce(1)

      const result = await repository.isRiderOnDelivery(deliveryId, courierId)

      expect(result).toBe(true)
      expect(mockPrisma.delivery.count).toHaveBeenCalledTimes(1)
      expect(mockPrisma.delivery.count).toHaveBeenCalledWith({
        where: {
          id: deliveryId,
          OR: [{ matchedCourierId: courierId }, { courierId }],
        },
      })
    })

    test('returns false when count is 0 (rider is no longer offered or holding the delivery)', async () => {
      mockPrisma.delivery.count.mockResolvedValueOnce(0)

      const result = await repository.isRiderOnDelivery(deliveryId, courierId)

      expect(result).toBe(false)
    })

    test('returns false when count is neither 0 nor 1 (strict count === 1 check)', async () => {
      mockPrisma.delivery.count.mockResolvedValueOnce(2)

      const result = await repository.isRiderOnDelivery(deliveryId, courierId)

      expect(result).toBe(false)
    })

    test('propagates database errors so callers can fall back to taking the skip entry back', async () => {
      const dbErr = new Error('Connection terminated unexpectedly')
      mockPrisma.delivery.count.mockRejectedValueOnce(dbErr)

      await expect(repository.isRiderOnDelivery(deliveryId, courierId)).rejects.toBe(dbErr)
    })
  })

  describe('updateIfMatches with tx & inTransaction (spec 0062, AC-1, AC-11)', () => {
    const deliveryId = 'del-tx-0062'
    const where = { status: EnumDeliveryStatus.ASSIGNING_COURIER, matchedCourierId: 'courier-1', courierId: null }
    const data = { matchedCourierId: null, offeredAt: null, offerExpiresAt: null }

    test('updateIfMatches uses the given tx client and leaves this.prisma untouched (returns true on count 1, false on count 0)', async () => {
      fakeTx.delivery.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 })

      const matched = await repository.updateIfMatches(deliveryId, where, data, fakeTx as unknown as Prisma.TransactionClient)
      const missed = await repository.updateIfMatches(deliveryId, where, data, fakeTx as unknown as Prisma.TransactionClient)

      expect(matched).toBe(true)
      expect(missed).toBe(false)
      expect(fakeTx.delivery.updateMany).toHaveBeenCalledTimes(2)
      expect(fakeTx.delivery.updateMany).toHaveBeenNthCalledWith(1, {
        where: { ...where, id: deliveryId },
        data,
      })
      // Must never write through the top-level client when a transaction client is given.
      expect(mockPrisma.delivery.updateMany).not.toHaveBeenCalled()
    })

    test('updateIfMatches falls back to this.prisma when tx is omitted', async () => {
      mockPrisma.delivery.updateMany.mockResolvedValueOnce({ count: 1 })

      const matched = await repository.updateIfMatches(deliveryId, where, data)

      expect(matched).toBe(true)
      expect(mockPrisma.delivery.updateMany).toHaveBeenCalledTimes(1)
      expect(mockPrisma.delivery.updateMany).toHaveBeenCalledWith({
        where: { ...where, id: deliveryId },
        data,
      })
      expect(fakeTx.delivery.updateMany).not.toHaveBeenCalled()
    })

    test('inTransaction delegates to this.prisma.$transaction(work) with no options and returns work result', async () => {
      const work = jest.fn(async (tx: Prisma.TransactionClient) => {
        expect(tx).toBe(fakeTx)
        return 'committed-result'
      })

      const result = await repository.inTransaction(work)

      expect(result).toBe('committed-result')
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1)
      expect(mockPrisma.$transaction).toHaveBeenCalledWith(work)
      expect(work).toHaveBeenCalledWith(fakeTx)
    })

    test('inTransaction propagates errors thrown inside work', async () => {
      const dbErr = new Error('Transaction aborted')
      const work = jest.fn(async () => {
        throw dbErr
      })

      await expect(repository.inTransaction(work)).rejects.toBe(dbErr)
      expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1)
    })
  })

  // Row 242: the route minutes the estimated delivery time is built from are the quote's `duration`, fixed at pricing.
  describe('findRouteMinutes (row 242)', () => {
    beforeEach(() => {
      mockPrisma.deliveryQuote = { findUnique: jest.fn() }
    })

    test('asks only the duration of the quote, by its id, and answers it', async () => {
      mockPrisma.deliveryQuote.findUnique.mockResolvedValue({ duration: 14 })

      await expect(repository.findRouteMinutes('quote-1')).resolves.toBe(14)
      expect(mockPrisma.deliveryQuote.findUnique).toHaveBeenCalledTimes(1)
      expect(mockPrisma.deliveryQuote.findUnique).toHaveBeenCalledWith({
        where: { id: 'quote-1' },
        select: { duration: true },
      })
    })

    test('a duration of 0 is answered as 0, not as missing', async () => {
      mockPrisma.deliveryQuote.findUnique.mockResolvedValue({ duration: 0 })
      await expect(repository.findRouteMinutes('quote-1')).resolves.toBe(0)
    })

    test('an unknown quote answers null', async () => {
      mockPrisma.deliveryQuote.findUnique.mockResolvedValue(null)
      await expect(repository.findRouteMinutes('quote-gone')).resolves.toBeNull()
    })

    test('a quote with no duration answers null', async () => {
      mockPrisma.deliveryQuote.findUnique.mockResolvedValue({ duration: null })
      await expect(repository.findRouteMinutes('quote-1')).resolves.toBeNull()
    })
  })
})

// Row 364: the delivery page reads the order, its quote and its two places in one read.
describe('DeliveryRepository.findByIdOrThrowWithQuote (row 364)', () => {
  const quote = { id: 'quote-1', quoteRangeFrom: 350 }
  // As the database rows are: `isAreaOnly` is a column no reader outside the repositories may see (spec 0078).
  const pickupLocation = { id: 'loc-pickup', street: 'Ιάσονος', houseNumber: '12', isAreaOnly: false }
  const dropoffLocation = { id: 'loc-dropoff', street: 'Κουμουνδούρου', houseNumber: '20', isAreaOnly: true }
  const customerErasedAt = new Date('2026-12-20T02:00:00Z')
  const columns = { id: 'del-1', pickupLocationId: 'loc-pickup', dropoffLocationId: 'loc-dropoff', customerErasedAt }
  const related = { delivery: quote, pickupLocation, dropoffLocation }

  // Answers as Prisma does: a related row is there only when the read asked for it.
  const findUniqueOrThrow = jest.fn(async ({ include = {} }: { include?: Record<string, boolean> }) => ({
    ...columns,
    ...Object.fromEntries(Object.entries(related).filter(([name]) => include[name])),
  }))
  const repository = new DeliveryRepository({ delivery: { findUniqueOrThrow } } as unknown as PrismaService)

  test('returns the pickup and the drop off places, each under its own name, beside the quote', async () => {
    const found = await repository.findByIdOrThrowWithQuote('del-1')

    expect(findUniqueOrThrow).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'del-1' } }))
    expect(found.pickupLocation).toMatchObject({ id: 'loc-pickup', street: 'Ιάσονος', houseNumber: '12' })
    expect(found.dropoffLocation).toMatchObject({ id: 'loc-dropoff', street: 'Κουμουνδούρου', houseNumber: '20' })
    expect(found.quote.id).toBe('quote-1')
  })

  test('the places are entities, without the isAreaOnly column', async () => {
    const found = await repository.findByIdOrThrowWithQuote('del-1')

    for (const location of [found.pickupLocation, found.dropoffLocation]) {
      expect(location).toBeInstanceOf(LocationEntity)
      expect(location).not.toHaveProperty('isAreaOnly')
    }
  })

  test.each(['pickupLocation', 'dropoffLocation'] as const)('a missing %s answers null, and the other stays', async (gone) => {
    findUniqueOrThrow.mockResolvedValueOnce({ ...columns, ...related, [gone]: null })

    const found = await repository.findByIdOrThrowWithQuote('del-1')

    const other = gone === 'pickupLocation' ? 'dropoffLocation' : 'pickupLocation'
    expect(found[gone]).toBeNull()
    expect(found[other]?.id).toBe(related[other].id)
  })

  test('the delivery entity holds its own columns and none of the included rows', async () => {
    const { delivery } = await repository.findByIdOrThrowWithQuote('del-1')

    expect(delivery.id).toBe('del-1')
    // The page needs this one to hide an erased customer's address.
    expect(delivery.customerErasedAt).toEqual(customerErasedAt)
    for (const name of Object.keys(related)) expect(delivery).not.toHaveProperty(name)
    expect(JSON.stringify(delivery)).not.toContain('Κουμουνδούρου')
  })
})
