import * as fs from 'fs'
import * as path from 'path'
import { DeliveryEventRepository } from './delivery-event.repository'
import { PrismaService } from '../../services/prisma/prisma.service'
import { DeliveryEventEntity } from 'src/domains/delivery-event/entities/delivery-event.entity'
import { TAP_FLOOR_EVENT_TYPES } from 'src/domains/delivery-event/utils/occurred-at.util'
import { EnumDeliveryEventSource, EnumDeliveryEventType, EnumDeliveryStatus, EnumEventActor, Prisma } from '@prisma/types'

describe('DeliveryEventRepository', () => {
  let repository: DeliveryEventRepository
  let mockPrisma: {
    deliveryEvent: {
      create: jest.Mock
      findUnique: jest.Mock
      findMany: jest.Mock
      findFirst: jest.Mock
      groupBy: jest.Mock
    }
  }

  const mockDeliveryId = 'cms57718o0007np9uq4ayigd4'
  const mockCourierId = 'courier-42'

  beforeEach(() => {
    // Construct hand-rolled fake PrismaService with mocked deliveryEvent methods
    mockPrisma = {
      deliveryEvent: {
        create: jest.fn(),
        findUnique: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        groupBy: jest.fn().mockResolvedValue([]),
      },
    }

    repository = new DeliveryEventRepository(mockPrisma as unknown as PrismaService)
  })

  describe('findManyByDeliveryId', () => {
    test('queries by delivery, ordered oldest first with a deterministic tie-break', async () => {
      await repository.findManyByDeliveryId(mockDeliveryId)

      // Assert Prisma findMany query parameters pin delivery filtering and deterministic ordering
      expect(mockPrisma.deliveryEvent.findMany).toHaveBeenCalledTimes(1)
      expect(mockPrisma.deliveryEvent.findMany).toHaveBeenCalledWith({
        where: { deliveryId: mockDeliveryId },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        // Spec 0107 (AC-7): the admin's name comes with the events, in the same query.
        include: { adminUser: { select: { id: true, email: true, username: true, displayName: true } } },
      })
    })

    // Spec 0107 (AC-7, AC-8): the one naming rule, and nothing on a row with no admin.
    test('an event read with its admin carries their label; one without has none', async () => {
      const row = { id: 'evt', deliveryId: mockDeliveryId, actor: EnumEventActor.ADMIN }
      mockPrisma.deliveryEvent.findMany.mockResolvedValue([
        {
          ...row,
          adminUserId: 'u1',
          adminUser: { id: 'u1', email: 'maria@coop.test', username: 'maria', displayName: 'Μαρία' },
        },
        { ...row, adminUserId: 'u2', adminUser: { id: 'u2', email: null, username: 'nikos', displayName: null } },
        { ...row, adminUserId: null, adminUser: null },
      ])

      const events = await repository.findManyByDeliveryId(mockDeliveryId)

      expect(events.map((event) => event.adminLabel)).toEqual(['Μαρία (maria@coop.test)', 'nikos', null])
      expect(events.map((event) => event.adminUserId)).toEqual(['u1', 'u2', null])
    })

    test('rows come back as DeliveryEventEntity instances', async () => {
      // Setup raw Prisma database records returned by query
      const rawRows = [
        {
          id: 'evt-1',
          deliveryId: mockDeliveryId,
          type: EnumDeliveryEventType.CREATED,
          actor: EnumEventActor.PARTNER,
          eventSource: EnumDeliveryEventSource.PARTNER_APP,
          oldStatus: EnumDeliveryStatus.CREATED,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          transitionSuccessful: true,
          message: null,
          occurredAt: new Date('2026-07-28T21:58:51.940Z'),
          createdAt: new Date('2026-07-28T21:58:51.940Z'),
          updatedAt: new Date('2026-07-28T21:58:51.940Z'),
        },
        {
          id: 'evt-2',
          deliveryId: mockDeliveryId,
          type: EnumDeliveryEventType.DISPATCHED,
          actor: EnumEventActor.ADMIN,
          eventSource: EnumDeliveryEventSource.OPENCOURIER,
          oldStatus: EnumDeliveryStatus.DISPATCHED,
          newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
          transitionSuccessful: false,
          message: 'Courier ID is required for dispatching',
          occurredAt: new Date('2026-07-28T22:00:00.000Z'),
          createdAt: new Date('2026-07-28T22:00:00.000Z'),
          updatedAt: new Date('2026-07-28T22:00:00.000Z'),
        },
      ]

      mockPrisma.deliveryEvent.findMany.mockResolvedValue(rawRows)

      const result = await repository.findManyByDeliveryId(mockDeliveryId)

      // Assert returned objects are instance of DeliveryEventEntity domain class
      expect(result).toHaveLength(2)
      expect(result[0]).toBeInstanceOf(DeliveryEventEntity)
      expect(result[0]?.eventSource).toBe(EnumDeliveryEventSource.PARTNER_APP)
      expect(result[0]?.transitionSuccessful).toBe(true)

      expect(result[1]).toBeInstanceOf(DeliveryEventEntity)
      expect(result[1]?.transitionSuccessful).toBe(false)
      expect(result[1]?.message).toBe('Courier ID is required for dispatching')
    })
  })

  describe('findLatestJobStepOccurredAt (Spec 0009, AC-7)', () => {
    test('queries latest successful job step event ordered by occurredAt desc, returning its occurredAt', async () => {
      const stepOccurredAt = new Date('2026-10-31T11:45:00.000Z')
      mockPrisma.deliveryEvent.findFirst.mockResolvedValue({
        occurredAt: stepOccurredAt,
      })

      const result = await repository.findLatestJobStepOccurredAt(mockDeliveryId)

      expect(mockPrisma.deliveryEvent.findFirst).toHaveBeenCalledWith({
        where: {
          deliveryId: mockDeliveryId,
          transitionSuccessful: true,
          type: { in: TAP_FLOOR_EVENT_TYPES },
        },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        select: { occurredAt: true },
      })
      expect(result).toEqual(stepOccurredAt)
    })

    test('returns null when no successful job step event exists', async () => {
      mockPrisma.deliveryEvent.findFirst.mockResolvedValue(null)

      const result = await repository.findLatestJobStepOccurredAt(mockDeliveryId)

      expect(result).toBeNull()
    })
  })

  describe('Removal & Reassignment queries (Spec 0035, AC-18, AC-23)', () => {
    describe('hasSuccessfulReassignedWithMessage (AC-23)', () => {
      test('queries findFirst with transitionSuccessful true and the exact message', async () => {
        mockPrisma.deliveryEvent.findFirst.mockResolvedValue({ id: 'evt-reassign-1' })

        const result = await repository.hasSuccessfulReassignedWithMessage('del-1', 'Reassigned to rider 2')

        expect(mockPrisma.deliveryEvent.findFirst).toHaveBeenCalledWith({
          where: {
            deliveryId: 'del-1',
            type: EnumDeliveryEventType.REASSIGNED,
            transitionSuccessful: true,
            message: 'Reassigned to rider 2',
          },
          select: { id: true },
        })
        expect(result).toBe(true)
      })

      test('returns false when no matching row is found', async () => {
        mockPrisma.deliveryEvent.findFirst.mockResolvedValue(null)

        const result = await repository.hasSuccessfulReassignedWithMessage('del-1', 'Different message')

        expect(result).toBe(false)
      })
    })

    describe('hasSuccessfulRemovalApprovedSince (AC-18, Spec 0062 AC-5)', () => {
      test('queries findFirst with transitionSuccessful true and OR matching createdAt or occurredAt gte since', async () => {
        const since = new Date('2026-11-09T10:00:00.000Z')
        mockPrisma.deliveryEvent.findFirst.mockResolvedValue({ id: 'evt-approved-1' })

        const result = await repository.hasSuccessfulRemovalApprovedSince('del-1', since)

        expect(mockPrisma.deliveryEvent.findFirst).toHaveBeenCalledWith({
          where: {
            deliveryId: 'del-1',
            type: EnumDeliveryEventType.REMOVAL_APPROVED,
            transitionSuccessful: true,
            OR: [{ createdAt: { gte: since } }, { occurredAt: { gte: since } }],
          },
          select: { id: true },
        })
        expect(result).toBe(true)
      })

      test('counts a row whose createdAt is before since when occurredAt is after since (app-ahead-of-DB clock skew)', async () => {
        const since = new Date('2026-12-03T10:00:00.500Z')
        // Database clock was 50 ms behind app clock when the row committed, while occurredAt uses the app clock.
        const storedRow = {
          id: 'evt-approved-skew',
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.REMOVAL_APPROVED,
          transitionSuccessful: true,
          createdAt: new Date('2026-12-03T10:00:00.450Z'),
          occurredAt: new Date('2026-12-03T10:00:00.520Z'),
        }

        const matchesDateFilter = (value: Date, filter: { gte?: Date } | undefined) =>
          filter?.gte ? value.getTime() >= filter.gte.getTime() : true

        // Evaluate the Prisma `where` clause against storedRow so a query using only createdAt returns null.
        const evaluateWhere = (where: Record<string, any>, row: typeof storedRow): boolean => {
          if (where.deliveryId !== undefined && row.deliveryId !== where.deliveryId) return false
          if (where.type !== undefined && row.type !== where.type) return false
          if (where.transitionSuccessful !== undefined && row.transitionSuccessful !== where.transitionSuccessful) {
            return false
          }
          if (where.createdAt !== undefined && !matchesDateFilter(row.createdAt, where.createdAt)) return false
          if (where.occurredAt !== undefined && !matchesDateFilter(row.occurredAt, where.occurredAt)) return false
          if (Array.isArray(where.OR)) {
            return where.OR.some((branch: Record<string, any>) => evaluateWhere(branch, row))
          }
          return true
        }

        mockPrisma.deliveryEvent.findFirst.mockImplementation(async ({ where }: { where: Record<string, any> }) =>
          evaluateWhere(where, storedRow) ? { id: storedRow.id } : null
        )

        expect(await repository.hasSuccessfulRemovalApprovedSince('del-1', since)).toBe(true)

        // When both createdAt and occurredAt are older than since, the same query does not match.
        const laterSince = new Date('2026-12-03T10:00:01.000Z')
        expect(await repository.hasSuccessfulRemovalApprovedSince('del-1', laterSince)).toBe(false)
      })

      test('returns false when no matching row is found', async () => {
        mockPrisma.deliveryEvent.findFirst.mockResolvedValue(null)

        const result = await repository.hasSuccessfulRemovalApprovedSince('del-1', new Date())

        expect(result).toBe(false)
      })
    })

    describe('findMessagesOfType', () => {
      test('queries findMany matching deliveryId and type with message selected, mapping null messages to empty string', async () => {
        mockPrisma.deliveryEvent.findMany.mockResolvedValueOnce([{ message: 'first' }, { message: null }])

        const result = await repository.findMessagesOfType('del-1', EnumDeliveryEventType.COURIER_PAID_FOR_REMOVAL)

        expect(mockPrisma.deliveryEvent.findMany).toHaveBeenCalledWith({
          where: {
            deliveryId: 'del-1',
            type: EnumDeliveryEventType.COURIER_PAID_FOR_REMOVAL,
          },
          select: { message: true },
        })
        expect(result).toEqual(['first', ''])
      })
    })
  })

  describe('Row 149: Add on left queries (findLatestAddOnJoinOf, hasAddOnLeftSince)', () => {
    describe('findLatestAddOnJoinOf', () => {
      test('queries findFirst with type ADD_ON_JOINED and messageParams addOnId, ordered newest first', async () => {
        const rawRow = {
          id: 'evt-join-1',
          deliveryId: 'job-1',
          type: EnumDeliveryEventType.ADD_ON_JOINED,
          courierId: 'courier-1',
          actor: EnumEventActor.SYSTEM,
          eventSource: EnumDeliveryEventSource.OPENCOURIER,
          oldStatus: EnumDeliveryStatus.ACCEPTED,
          newStatus: EnumDeliveryStatus.ACCEPTED,
          transitionSuccessful: true,
          message: 'Delivery del-addon-1 was added to this job',
          messageCode: 'ADD_ON_JOINED',
          messageParams: { courierId: 'courier-1', addOnId: 'del-addon-1' },
          occurredAt: new Date('2026-11-24T10:00:00.000Z'),
          createdAt: new Date('2026-11-24T10:00:00.000Z'),
          updatedAt: new Date('2026-11-24T10:00:00.000Z'),
        }
        mockPrisma.deliveryEvent.findFirst.mockResolvedValue(rawRow)

        const result = await repository.findLatestAddOnJoinOf('del-addon-1')

        expect(mockPrisma.deliveryEvent.findFirst).toHaveBeenCalledWith({
          where: {
            type: EnumDeliveryEventType.ADD_ON_JOINED,
            messageParams: { path: ['addOnId'], equals: 'del-addon-1' },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        })
        expect(result).toBeInstanceOf(DeliveryEventEntity)
        expect(result?.id).toBe('evt-join-1')
        expect(result?.deliveryId).toBe('job-1')
        expect(result?.courierId).toBe('courier-1')
      })

      test('returns null when no matching ADD_ON_JOINED event exists', async () => {
        mockPrisma.deliveryEvent.findFirst.mockResolvedValue(null)

        const result = await repository.findLatestAddOnJoinOf('del-never-joined')

        expect(mockPrisma.deliveryEvent.findFirst).toHaveBeenCalledWith({
          where: {
            type: EnumDeliveryEventType.ADD_ON_JOINED,
            messageParams: { path: ['addOnId'], equals: 'del-never-joined' },
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        })
        expect(result).toBeNull()
      })
    })

    describe('hasAddOnLeftSince', () => {
      test('queries findFirst with deliveryId, type ADD_ON_LEFT, addOnId path, and createdAt gte since', async () => {
        const since = new Date('2026-11-24T10:00:00.000Z')
        mockPrisma.deliveryEvent.findFirst.mockResolvedValue({ id: 'evt-left-1' })

        const result = await repository.hasAddOnLeftSince('job-1', 'del-addon-1', since)

        expect(mockPrisma.deliveryEvent.findFirst).toHaveBeenCalledWith({
          where: {
            deliveryId: 'job-1',
            type: EnumDeliveryEventType.ADD_ON_LEFT,
            messageParams: { path: ['addOnId'], equals: 'del-addon-1' },
            createdAt: { gte: since },
          },
          select: { id: true },
        })
        expect(result).toBe(true)
      })

      test('returns false when no ADD_ON_LEFT event exists since that time', async () => {
        const since = new Date('2026-11-24T10:00:00.000Z')
        mockPrisma.deliveryEvent.findFirst.mockResolvedValue(null)

        const result = await repository.hasAddOnLeftSince('job-1', 'del-addon-1', since)

        expect(mockPrisma.deliveryEvent.findFirst).toHaveBeenCalledWith({
          where: {
            deliveryId: 'job-1',
            type: EnumDeliveryEventType.ADD_ON_LEFT,
            messageParams: { path: ['addOnId'], equals: 'del-addon-1' },
            createdAt: { gte: since },
          },
          select: { id: true },
        })
        expect(result).toBe(false)
      })
    })
  })

  describe('Migration 20261031200000_add_delivery_event_occurred_at (Spec 0009, AC-4, AC-9)', () => {
    test('backfills occurredAt from createdAt and creates index on (newStatus, occurredAt)', () => {
      const migrationFilePath = path.resolve(
        __dirname,
        '../../../prisma/migrations/20261031200000_add_delivery_event_occurred_at/migration.sql'
      )
      const sql = fs.readFileSync(migrationFilePath, 'utf8')

      // Assert column added with default
      expect(sql).toMatch(
        /ALTER TABLE "DeliveryEvent" ADD COLUMN "occurredAt" TIMESTAMP\(3\) NOT NULL DEFAULT CURRENT_TIMESTAMP;/i
      )
      // Assert backfill copies createdAt so old events stay on their day
      expect(sql).toMatch(/UPDATE "DeliveryEvent" SET "occurredAt" = "createdAt";/i)
      // Assert index for earnings queries
      expect(sql).toMatch(
        /CREATE INDEX "DeliveryEvent_newStatus_occurredAt_idx" ON "DeliveryEvent"\("newStatus", "occurredAt"\);/i
      )
    })
  })

  describe('findNewestCreatedAtByDelivery (Spec 0061, AC-4)', () => {
    test('returns an empty Map without querying the database when given no delivery ids', async () => {
      const result = await repository.findNewestCreatedAtByDelivery([])

      expect(result).toBeInstanceOf(Map)
      expect(result.size).toBe(0)
      expect(mockPrisma.deliveryEvent.groupBy).not.toHaveBeenCalled()
    })

    test('groups by deliveryId using _max.createdAt (not occurredAt) and maps each id to its newest createdAt', async () => {
      const t1 = new Date('2026-12-03T11:55:00.000Z')
      const t2 = new Date('2026-12-03T11:58:00.000Z')
      mockPrisma.deliveryEvent.groupBy.mockResolvedValueOnce([
        { deliveryId: 'del-1', _max: { createdAt: t1 } },
        { deliveryId: 'del-2', _max: { createdAt: t2 } },
        { deliveryId: 'del-3', _max: { createdAt: null } },
      ])

      const result = await repository.findNewestCreatedAtByDelivery(['del-1', 'del-2', 'del-3', 'del-no-events'])

      // Pins createdAt (when the event arrived) rather than occurredAt (when a rider tapped).
      expect(mockPrisma.deliveryEvent.groupBy).toHaveBeenCalledWith({
        by: ['deliveryId'],
        where: { deliveryId: { in: ['del-1', 'del-2', 'del-3', 'del-no-events'] } },
        _max: { createdAt: true },
      })
      expect(result.get('del-1')).toEqual(t1)
      expect(result.get('del-2')).toEqual(t2)
      expect(result.has('del-3')).toBe(false)
      expect(result.has('del-no-events')).toBe(false)
    })
  })

  describe('create with optional tx (spec 0062, AC-1, AC-11)', () => {
    const createInput = {
      deliveryId: mockDeliveryId,
      type: EnumDeliveryEventType.OFFER_EXPIRED,
      actor: EnumEventActor.SYSTEM,
      eventSource: EnumDeliveryEventSource.OPENCOURIER,
      oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
      newStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
      transitionSuccessful: true,
      courierId: mockCourierId,
      message: 'Offer expired after 60 s',
      messageCode: 'OFFER_EXPIRED_AFTER',
      messageParams: { seconds: 60 },
    }

    const rawCreatedRow = {
      id: 'evt-tx-1',
      ...createInput,
      occurredAt: new Date('2026-12-03T12:00:00.000Z'),
      createdAt: new Date('2026-12-03T12:00:00.000Z'),
      updatedAt: new Date('2026-12-03T12:00:00.000Z'),
    }

    test('uses the given tx client and leaves this.prisma untouched', async () => {
      const fakeTx = {
        deliveryEvent: {
          create: jest.fn().mockResolvedValueOnce(rawCreatedRow),
        },
      }

      const saved = await repository.create(createInput, fakeTx as unknown as Prisma.TransactionClient)

      expect(fakeTx.deliveryEvent.create).toHaveBeenCalledTimes(1)
      expect(fakeTx.deliveryEvent.create).toHaveBeenCalledWith({ data: createInput })
      // Must never touch the top-level client when a transaction client is given.
      expect(mockPrisma.deliveryEvent.create).not.toHaveBeenCalled()
      expect(saved).toBeInstanceOf(DeliveryEventEntity)
      expect(saved.id).toBe('evt-tx-1')
    })

    test('falls back to this.prisma when tx is omitted', async () => {
      mockPrisma.deliveryEvent.create.mockResolvedValueOnce(rawCreatedRow)

      const saved = await repository.create(createInput)

      expect(mockPrisma.deliveryEvent.create).toHaveBeenCalledTimes(1)
      expect(mockPrisma.deliveryEvent.create).toHaveBeenCalledWith({ data: createInput })
      expect(saved).toBeInstanceOf(DeliveryEventEntity)
      expect(saved.id).toBe('evt-tx-1')
    })

    test('omits messageParams when undefined even when writing through tx', async () => {
      const inputWithoutParams = {
        ...createInput,
        messageParams: undefined,
      }
      const fakeTx = {
        deliveryEvent: {
          create: jest.fn().mockResolvedValueOnce({ ...rawCreatedRow, messageParams: null }),
        },
      }

      await repository.create(inputWithoutParams, fakeTx as unknown as Prisma.TransactionClient)

      const sentData = fakeTx.deliveryEvent.create.mock.calls[0]![0].data
      expect(sentData).not.toHaveProperty('messageParams')
      expect(mockPrisma.deliveryEvent.create).not.toHaveBeenCalled()
    })

    test('forwards an app-chosen id in create data when supplied (spec 0063, AC-1)', async () => {
      const appChosenId = 'c123456789012345678901234'
      const fakeTx = {
        deliveryEvent: {
          create: jest.fn().mockResolvedValueOnce({ ...rawCreatedRow, id: appChosenId }),
        },
      }

      const saved = await repository.create(
        { ...createInput, id: appChosenId },
        fakeTx as unknown as Prisma.TransactionClient
      )

      expect(fakeTx.deliveryEvent.create).toHaveBeenCalledWith({
        data: { ...createInput, id: appChosenId },
      })
      expect(saved.id).toBe(appChosenId)
    })
  })

  describe('existsById (spec 0063, AC-2, AC-6)', () => {
    test('queries findUnique by id selecting only id, and returns true when the row exists', async () => {
      const eventId = 'c123456789012345678901234'
      mockPrisma.deliveryEvent.findUnique.mockResolvedValueOnce({ id: eventId })

      const exists = await repository.existsById(eventId)

      expect(mockPrisma.deliveryEvent.findUnique).toHaveBeenCalledTimes(1)
      expect(mockPrisma.deliveryEvent.findUnique).toHaveBeenCalledWith({
        where: { id: eventId },
        select: { id: true },
      })
      expect(exists).toBe(true)
    })

    test('returns false when findUnique finds no row', async () => {
      const eventId = 'c999999999999999999999999'
      mockPrisma.deliveryEvent.findUnique.mockResolvedValueOnce(null)

      const exists = await repository.existsById(eventId)

      expect(mockPrisma.deliveryEvent.findUnique).toHaveBeenCalledTimes(1)
      expect(mockPrisma.deliveryEvent.findUnique).toHaveBeenCalledWith({
        where: { id: eventId },
        select: { id: true },
      })
      expect(exists).toBe(false)
    })
  })
})
