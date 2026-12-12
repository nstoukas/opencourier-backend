import {
  EnumCourierCompensationReason,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
} from '@prisma/types'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { CourierCompensationRepository } from './courier-compensation.repository'
import { DeliveryEventRepository } from './delivery-event.repository'

// Spec 0070 (AC-1, AC-2, AC-4, AC-6): repository reads for jobs taken away from a rider and their payouts.
describe('Taken-away job repositories (Spec 0070 AC-1, AC-2, AC-4, AC-6)', () => {
  const riderA = 'courier-rider-a'
  const riderB = 'courier-rider-b'

  describe('DeliveryEventRepository.findTakenAwayFromCourier', () => {
    interface StoredEventRow {
      id: string
      courierId: string | null
      transitionSuccessful: boolean
      type: EnumDeliveryEventType
      occurredAt: Date
      oldStatus: EnumDeliveryStatus | null
      messageParams: Record<string, unknown> | null
      message: string | null
      deliveryId: string
      delivery: {
        orderReference: string | null
        pickupBusinessName: string | null
        pickupName: string
        currencyCode: string
        dropoffName: string
        dropoffPhoneNumber: string
      }
    }

    const baseTime = new Date('2026-12-12T12:00:00.000Z')
    const since24h = new Date(baseTime.getTime() - 24 * 60 * 60 * 1000)

    const makeEventRow = (overrides: Partial<StoredEventRow> = {}): StoredEventRow => ({
      id: 'evt-1',
      courierId: riderA,
      transitionSuccessful: true,
      type: EnumDeliveryEventType.REASSIGNED,
      occurredAt: new Date('2026-12-12T11:00:00.000Z'),
      oldStatus: EnumDeliveryStatus.ACCEPTED,
      messageParams: { awardId: 'comp-1' },
      message: 'Admin note that must never leak to rider',
      deliveryId: 'del-1',
      delivery: {
        orderReference: 'ORD-1',
        pickupBusinessName: 'Volos Grill',
        pickupName: 'Volos Grill Pickup',
        currencyCode: 'EUR',
        dropoffName: 'Secret Customer',
        dropoffPhoneNumber: '+306900000000',
      },
      ...overrides,
    })

    // Evaluates the Prisma findMany query (where, orderBy, take, select) against an in-memory table,
    // so dropping a filter or cap in the repository visibly changes the returned rows.
    const createRepoWithRows = (rows: StoredEventRow[]) => {
      const findMany = jest.fn(async (args: any) => {
        const where = args?.where ?? {}
        let filtered = rows.filter((row) => {
          if (where.courierId !== undefined && row.courierId !== where.courierId) return false
          if (where.transitionSuccessful !== undefined && row.transitionSuccessful !== where.transitionSuccessful) {
            return false
          }
          if (where.type !== undefined) {
            if (typeof where.type === 'string' && row.type !== where.type) return false
            if (Array.isArray(where.type?.in) && !where.type.in.includes(row.type)) return false
          }
          if (where.occurredAt?.gte !== undefined && row.occurredAt.getTime() < where.occurredAt.gte.getTime()) {
            return false
          }
          return true
        })

        // Apply Prisma orderBy array (supports occurredAt and id in asc/desc order).
        if (Array.isArray(args?.orderBy)) {
          filtered = [...filtered].sort((a, b) => {
            for (const clause of args.orderBy) {
              if (clause.occurredAt) {
                const diff = a.occurredAt.getTime() - b.occurredAt.getTime()
                if (diff !== 0) return clause.occurredAt === 'desc' ? -diff : diff
              }
              if (clause.id) {
                const diff = a.id.localeCompare(b.id)
                if (diff !== 0) return clause.id === 'desc' ? -diff : diff
              }
            }
            return 0
          })
        }

        if (typeof args?.take === 'number') {
          filtered = filtered.slice(0, args.take)
        }

        // Apply top-level and nested delivery select projection so unrequested columns are excluded.
        if (args?.select) {
          return filtered.map((row) => {
            const projected: Record<string, unknown> = {}
            for (const [key, spec] of Object.entries(args.select)) {
              if (spec === true) {
                projected[key] = (row as unknown as Record<string, unknown>)[key]
              } else if (key === 'delivery' && spec && typeof spec === 'object' && 'select' in spec) {
                const delProjected: Record<string, unknown> = {}
                for (const [dKey, dFlag] of Object.entries((spec as { select: Record<string, boolean> }).select)) {
                  if (dFlag === true) delProjected[dKey] = (row.delivery as unknown as Record<string, unknown>)[dKey]
                }
                projected.delivery = delProjected
              }
            }
            return projected
          })
        }
        return filtered
      })

      const repo = new DeliveryEventRepository({ deliveryEvent: { findMany } } as unknown as PrismaService)
      return { repo, findMany }
    }

    test('pins exact Prisma query: rider, transitionSuccessful true, REASSIGNED/RETURNED_TO_WAITING, occurredAt >= since, newest first, take 20, privacy-safe select', async () => {
      const { repo, findMany } = createRepoWithRows([])

      await repo.findTakenAwayFromCourier(riderA, since24h)

      expect(findMany).toHaveBeenCalledTimes(1)
      expect(findMany).toHaveBeenCalledWith({
        where: {
          courierId: riderA,
          transitionSuccessful: true,
          type: { in: [EnumDeliveryEventType.REASSIGNED, EnumDeliveryEventType.RETURNED_TO_WAITING] },
          occurredAt: { gte: since24h },
        },
        select: {
          id: true,
          type: true,
          occurredAt: true,
          oldStatus: true,
          messageParams: true,
          deliveryId: true,
          delivery: { select: { orderReference: true, pickupBusinessName: true, pickupName: true, currencyCode: true } },
        },
        orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
        take: 20,
      })
    })

    test('excludes failed REASSIGNED rows (transitionSuccessful: false), other riders, and other event types (AC-1)', async () => {
      const validReassign = makeEventRow({ id: 'evt-valid-reassign', type: EnumDeliveryEventType.REASSIGNED })
      const validStop = makeEventRow({
        id: 'evt-valid-stop',
        type: EnumDeliveryEventType.RETURNED_TO_WAITING,
        occurredAt: new Date('2026-12-12T10:30:00.000Z'),
      })
      const failedReassign = makeEventRow({
        id: 'evt-failed-reassign',
        type: EnumDeliveryEventType.REASSIGNED,
        transitionSuccessful: false,
      })
      const otherRiderRow = makeEventRow({
        id: 'evt-other-rider',
        courierId: riderB,
        type: EnumDeliveryEventType.REASSIGNED,
      })
      const handedBackRow = makeEventRow({ id: 'evt-handback', type: EnumDeliveryEventType.HANDED_BACK })
      const acceptedRow = makeEventRow({ id: 'evt-accepted', type: EnumDeliveryEventType.ACCEPTED })
      const removalRow = makeEventRow({ id: 'evt-removal', type: EnumDeliveryEventType.REMOVAL_APPROVED })
      const offerExpiredRow = makeEventRow({ id: 'evt-expired', type: EnumDeliveryEventType.OFFER_EXPIRED })

      const { repo } = createRepoWithRows([
        validReassign,
        validStop,
        failedReassign,
        otherRiderRow,
        handedBackRow,
        acceptedRow,
        removalRow,
        offerExpiredRow,
      ])

      const result = await repo.findTakenAwayFromCourier(riderA, since24h)

      expect(result.map((r) => r.id)).toEqual(['evt-valid-reassign', 'evt-valid-stop'])
      // Confirm customer dropoff fields and admin message are not selected (AC-4).
      expect(result[0]).not.toHaveProperty('message')
      expect(result[0]!.delivery).not.toHaveProperty('dropoffName')
      expect(result[0]!.delivery).not.toHaveProperty('dropoffPhoneNumber')
    })

    test('excludes rows older than 24 hours and includes a row just inside the 24 hour window (AC-6)', async () => {
      const olderThan24h = makeEventRow({
        id: 'evt-too-old',
        occurredAt: new Date(since24h.getTime() - 1000),
      })
      const exactBoundary = makeEventRow({
        id: 'evt-exact-boundary',
        occurredAt: new Date(since24h.getTime()),
      })
      const justInside = makeEventRow({
        id: 'evt-just-inside',
        occurredAt: new Date(since24h.getTime() + 1000),
      })

      const { repo } = createRepoWithRows([olderThan24h, exactBoundary, justInside])

      const result = await repo.findTakenAwayFromCourier(riderA, since24h)

      expect(result.map((r) => r.id)).toEqual(['evt-just-inside', 'evt-exact-boundary'])
    })

    test('caps 21 matching rows at 20, ordered newest first with id desc tie-break (AC-6)', async () => {
      const rows: StoredEventRow[] = []
      for (let i = 1; i <= 21; i++) {
        rows.push(
          makeEventRow({
            id: `evt-${String(i).padStart(2, '0')}`,
            // Make evt-20 and evt-21 share the same occurredAt to also pin the deterministic id desc tie-break.
            occurredAt: new Date(since24h.getTime() + (i === 21 ? 20 : i) * 60_000),
          })
        )
      }

      const { repo } = createRepoWithRows(rows)

      const result = await repo.findTakenAwayFromCourier(riderA, since24h)

      expect(result).toHaveLength(20)
      // Newest first, with evt-21 before evt-20 on the tie, and oldest evt-01 dropped by the 20 cap.
      expect(result[0]!.id).toBe('evt-21')
      expect(result[1]!.id).toBe('evt-20')
      expect(result[19]!.id).toBe('evt-02')
      expect(result.some((r) => r.id === 'evt-01')).toBe(false)
    })
  })

  describe('CourierCompensationRepository.findTakenAwayPayouts', () => {
    interface StoredCompRow {
      id: string
      courierId: string
      reason: EnumCourierCompensationReason
      amount: number
      stopReturnOf: string | null
      settledAt: Date | null
      deliveryId: string
    }

    const makeCompRow = (overrides: Partial<StoredCompRow> = {}): StoredCompRow => ({
      id: 'comp-1',
      courierId: riderA,
      reason: EnumCourierCompensationReason.REASSIGNMENT,
      amount: 450,
      stopReturnOf: null,
      settledAt: null,
      deliveryId: 'del-1',
      ...overrides,
    })

    // Evaluates Prisma findMany where + select against in-memory compensation rows.
    const createRepoWithRows = (rows: StoredCompRow[]) => {
      const matchesClause = (row: StoredCompRow, clause: any): boolean => {
        if (clause.courierId !== undefined && row.courierId !== clause.courierId) return false
        if (clause.reason !== undefined && row.reason !== clause.reason) return false
        if (clause.id?.in !== undefined && !clause.id.in.includes(row.id)) return false
        if (clause.stopReturnOf?.in !== undefined) {
          if (row.stopReturnOf === null || !clause.stopReturnOf.in.includes(row.stopReturnOf)) return false
        }
        if (clause.settledAt === null && row.settledAt !== null) return false
        if (Array.isArray(clause.OR) && !clause.OR.some((branch: any) => matchesClause(row, branch))) {
          return false
        }
        return true
      }

      const findMany = jest.fn(async (args: any) => {
        const filtered = rows.filter((row) => matchesClause(row, args?.where ?? {}))
        if (args?.select) {
          return filtered.map((row) => {
            const projected: Record<string, unknown> = {}
            for (const [key, flag] of Object.entries(args.select)) {
              if (flag === true) projected[key] = (row as unknown as Record<string, unknown>)[key]
            }
            return projected
          })
        }
        return filtered
      })

      const repo = new CourierCompensationRepository({ courierCompensation: { findMany } } as unknown as PrismaService)
      return { repo, findMany }
    }

    test('returns [] without querying Prisma when both awardIds and stopReturnIds are empty', async () => {
      const { repo, findMany } = createRepoWithRows([makeCompRow()])

      const result = await repo.findTakenAwayPayouts(riderA, [], [])

      expect(result).toEqual([])
      expect(findMany).not.toHaveBeenCalled()
    })

    test('pins exact Prisma query with courierId ANDed with REASSIGNMENT and DISPATCH_STOP OR branches and raw amount select', async () => {
      const { repo, findMany } = createRepoWithRows([])

      await repo.findTakenAwayPayouts(riderA, ['comp-r1'], ['evt-stop-1'])

      expect(findMany).toHaveBeenCalledWith({
        where: {
          courierId: riderA,
          OR: [
            { id: { in: ['comp-r1'] }, reason: EnumCourierCompensationReason.REASSIGNMENT },
            { stopReturnOf: { in: ['evt-stop-1'] }, reason: EnumCourierCompensationReason.DISPATCH_STOP },
          ],
        },
        select: { id: true, amount: true, stopReturnOf: true },
      })
    })

    test('omits empty OR branch when only awardIds or only stopReturnIds is passed', async () => {
      const { repo, findMany } = createRepoWithRows([])

      await repo.findTakenAwayPayouts(riderA, ['comp-r1'], [])
      expect(findMany).toHaveBeenLastCalledWith({
        where: {
          courierId: riderA,
          OR: [{ id: { in: ['comp-r1'] }, reason: EnumCourierCompensationReason.REASSIGNMENT }],
        },
        select: { id: true, amount: true, stopReturnOf: true },
      })

      await repo.findTakenAwayPayouts(riderA, [], ['evt-stop-1'])
      expect(findMany).toHaveBeenLastCalledWith({
        where: {
          courierId: riderA,
          OR: [{ stopReturnOf: { in: ['evt-stop-1'] }, reason: EnumCourierCompensationReason.DISPATCH_STOP }],
        },
        select: { id: true, amount: true, stopReturnOf: true },
      })
    })

    test('never returns another rider payout row even when its id or stopReturnOf matches (AC-2, security)', async () => {
      const myReassign = makeCompRow({ id: 'comp-mine', courierId: riderA, amount: 300 })
      const otherRiderReassign = makeCompRow({ id: 'comp-other', courierId: riderB, amount: 900 })
      const myStop = makeCompRow({
        id: 'comp-stop-mine',
        courierId: riderA,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        stopReturnOf: 'evt-stop-mine',
        amount: 500,
      })
      const otherRiderStop = makeCompRow({
        id: 'comp-stop-other',
        courierId: riderB,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        stopReturnOf: 'evt-stop-other',
        amount: 800,
      })

      const { repo } = createRepoWithRows([myReassign, otherRiderReassign, myStop, otherRiderStop])

      const result = await repo.findTakenAwayPayouts(
        riderA,
        ['comp-mine', 'comp-other'],
        ['evt-stop-mine', 'evt-stop-other']
      )

      expect(result).toEqual([
        { id: 'comp-mine', amount: 300, stopReturnOf: null },
        { id: 'comp-stop-mine', amount: 500, stopReturnOf: 'evt-stop-mine' },
      ])
    })

    test('pins reason per branch, keeps settled rows with their raw amount, and keeps 0-cent payouts (AC-2)', async () => {
      const wrongReasonRow = makeCompRow({
        id: 'comp-cancel',
        courierId: riderA,
        reason: EnumCourierCompensationReason.CANCELLATION,
        amount: 450,
      })
      const settledReassign = makeCompRow({
        id: 'comp-settled',
        courierId: riderA,
        reason: EnumCourierCompensationReason.REASSIGNMENT,
        amount: 650,
        settledAt: new Date('2026-12-12T11:30:00.000Z'),
      })
      const zeroStopPayout = makeCompRow({
        id: 'comp-zero',
        courierId: riderA,
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        stopReturnOf: 'evt-stop-zero',
        amount: 0,
      })

      const { repo } = createRepoWithRows([wrongReasonRow, settledReassign, zeroStopPayout])

      const result = await repo.findTakenAwayPayouts(riderA, ['comp-cancel', 'comp-settled'], ['evt-stop-zero'])

      expect(result).toEqual([
        { id: 'comp-settled', amount: 650, stopReturnOf: null },
        { id: 'comp-zero', amount: 0, stopReturnOf: 'evt-stop-zero' },
      ])
    })
  })
})
