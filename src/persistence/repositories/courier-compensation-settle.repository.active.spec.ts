import { EnumCourierCompensationReason, EnumDeliveryEventType } from '@prisma/types'
import { CourierCompensationRepository } from './courier-compensation.repository'
import { DeliveryEventRepository } from './delivery-event.repository'

// Spec 0068 (AC-1, AC-3, AC-7): repository queries for stop/reassign payout settling and standing Reassign awards.
describe('CourierCompensationRepository & DeliveryEventRepository (Spec 0068)', () => {
  describe('CourierCompensationRepository', () => {
    test('create uses passed tx when given (so stop payout commits with return) and defaults to prisma otherwise', async () => {
      const prisma = { courierCompensation: { create: jest.fn().mockResolvedValue({ id: 'c-default' }) } }
      const tx = { courierCompensation: { create: jest.fn().mockResolvedValue({ id: 'c-tx' }) } }
      const repo = new CourierCompensationRepository(prisma as any)

      const input = {
        id: 'c-tx',
        amount: 500,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        policy: 'FULL_COMPENSATION',
        message: 'Dispatch stopped (heat): delivery returned to waiting',
        courierId: 'rider-1',
        deliveryId: 'del-1',
        stopReturnOf: 'evt-return-1',
      }

      await repo.create(input, tx as any)
      expect(tx.courierCompensation.create).toHaveBeenCalledWith({ data: input })
      expect(prisma.courierCompensation.create).not.toHaveBeenCalled()

      await repo.create(input)
      expect(prisma.courierCompensation.create).toHaveBeenCalledWith({ data: input })
    })

    test('findUnsettledTakenAwayPayouts filters by deliveryId, courierId, settledAt: null, and reason DISPATCH_STOP/REASSIGNMENT oldest first (AC-3)', async () => {
      const findMany = jest.fn().mockResolvedValue([])
      const repo = new CourierCompensationRepository({ courierCompensation: { findMany } } as any)

      await repo.findUnsettledTakenAwayPayouts('del-1', 'rider-A')

      expect(findMany).toHaveBeenCalledWith({
        where: {
          deliveryId: 'del-1',
          courierId: 'rider-A',
          settledAt: null,
          reason: {
            in: [EnumCourierCompensationReason.DISPATCH_STOP, EnumCourierCompensationReason.REASSIGNMENT],
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      })
    })

    test('markSettled updates conditionally on settledAt: null and returns true only when count === 1 (AC-7)', async () => {
      const now = new Date('2026-12-12T12:00:00.000Z')
      const tx = {
        courierCompensation: {
          updateMany: jest.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 }),
        },
      }
      const repo = new CourierCompensationRepository({ courierCompensation: { updateMany: jest.fn() } } as any)

      expect(await repo.markSettled('comp-1', now, tx as any)).toBe(true)
      expect(await repo.markSettled('comp-1', now, tx as any)).toBe(false)
      expect(tx.courierCompensation.updateMany).toHaveBeenCalledWith({
        where: { id: 'comp-1', settledAt: null },
        data: { settledAt: now },
      })
    })

    test('findDeliveredWithUnsettledTakenAwayPayouts keeps only matching delivery.courierId pairs and deduplicates (AC-7)', async () => {
      const since = new Date('2026-12-11T12:00:00.000Z')
      const findMany = jest.fn().mockResolvedValue([
        // Same rider delivered it — two unsettled payouts on the same delivery should deduplicate to one pair
        { deliveryId: 'del-1', courierId: 'rider-A', delivery: { courierId: 'rider-A' } },
        { deliveryId: 'del-1', courierId: 'rider-A', delivery: { courierId: 'rider-A' } },
        // Another rider delivered it — must NOT be returned
        { deliveryId: 'del-2', courierId: 'rider-A', delivery: { courierId: 'rider-B' } },
        // No courier on delivery — must NOT be returned
        { deliveryId: 'del-3', courierId: 'rider-A', delivery: { courierId: null } },
        // Another valid pair
        { deliveryId: 'del-4', courierId: 'rider-B', delivery: { courierId: 'rider-B' } },
      ])
      const repo = new CourierCompensationRepository({ courierCompensation: { findMany } } as any)

      const pairs = await repo.findDeliveredWithUnsettledTakenAwayPayouts(since)

      // Filters by dropoffReadyAt (not updatedAt), requires a successful DROPPED_OFF event on the trail,
      // and caps each minute's sweep at 200 oldest-first rows (spec 0068 review).
      expect(findMany).toHaveBeenCalledWith({
        where: {
          settledAt: null,
          reason: {
            in: [EnumCourierCompensationReason.DISPATCH_STOP, EnumCourierCompensationReason.REASSIGNMENT],
          },
          delivery: {
            status: 'DROPPED_OFF',
            dropoffReadyAt: { gte: since },
            deliveryEvent: { some: { type: 'DROPPED_OFF', transitionSuccessful: true } },
          },
        },
        select: { deliveryId: true, courierId: true, delivery: { select: { courierId: true } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 200,
      })
      expect(pairs).toEqual([
        { deliveryId: 'del-1', courierId: 'rider-A' },
        { deliveryId: 'del-4', courierId: 'rider-B' },
      ])
    })
  })

  describe('DeliveryEventRepository.findStandingReassignAwardIds (AC-3)', () => {
    test('reads awardId from messageParams and falls back to legacy "(award <id>)" suffix only for successful REASSIGNED rows', async () => {
      const findMany = jest.fn().mockResolvedValue([
        { messageParams: { awardId: 'comp-modern-1' }, message: 'reassigned (award comp-modern-1)' },
        { messageParams: null, message: 'Admin reassigned delivery... (award comp-legacy-2)' },
        { messageParams: {}, message: 'No award id here' },
      ])
      const repo = new DeliveryEventRepository({ deliveryEvent: { findMany } } as any)

      const ids = await repo.findStandingReassignAwardIds('del-99')

      expect(findMany).toHaveBeenCalledWith({
        where: {
          deliveryId: 'del-99',
          type: EnumDeliveryEventType.REASSIGNED,
          transitionSuccessful: true,
        },
        select: { messageParams: true, message: true },
      })
      expect([...ids].sort()).toEqual(['comp-legacy-2', 'comp-modern-1'])
    })
  })
})
