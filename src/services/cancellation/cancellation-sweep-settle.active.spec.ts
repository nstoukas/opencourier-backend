import {
  CourierCompensation,
  EnumCourierCompensationReason,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
} from '@prisma/types'
import { ConfigService } from '@nestjs/config'
import { BullMQService } from 'src/integrations/bullMQ/bullMQ.service'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { TaskBusService } from 'src/services/taskBus/taskBus.service'
import { CancellationSweepService } from './cancellation-sweep.service'

// Spec 0068 (AC-7): the minute sweep retries settling any DROPPED_OFF delivery from the last 24 h
// whose rider still holds an unsettled stop or Reassign payout, settling each row at most once.
describe('CancellationSweepService.settleTakenAwayPayouts (Spec 0068 AC-7)', () => {
  const now = new Date('2026-12-12T12:00:00.000Z')
  const expectedSince = new Date(now.getTime() - 24 * 60 * 60 * 1000)

  const makeDeliveryRepo = () =>
    ({
      findCancellationsToSettle: jest.fn().mockResolvedValue([]),
      findWaitPayToSettle: jest.fn().mockResolvedValue([]),
      findReturnTripsToSettle: jest.fn().mockResolvedValue([]),
    }) as unknown as DeliveryRepository

  test('queries the last 24 hours and calls settlePayoutsAtDropOffGuarded for each pair', async () => {
    const eventService = {
      settleCancellation: jest.fn().mockResolvedValue(undefined),
      settleWaitPay: jest.fn().mockResolvedValue(undefined),
      settleReturnTrip: jest.fn().mockResolvedValue(undefined),
      completeTakenAccepts: jest.fn().mockResolvedValue(0),
      findDropOffsToSettle: jest.fn().mockResolvedValue([
        { deliveryId: 'del-1', courierId: 'rider-A' },
        { deliveryId: 'del-2', courierId: 'rider-B' },
      ]),
      settlePayoutsAtDropOffGuarded: jest.fn().mockResolvedValue(undefined),
      findEndedSplitLegsStillCharged: jest.fn().mockResolvedValue([]),
      retrySplitChargeTakeBack: jest.fn().mockResolvedValue(false),
    } as unknown as DeliveryEventService

    const sweep = new CancellationSweepService(
      makeDeliveryRepo(),
      eventService,
      { addRepeatableJob: jest.fn() } as unknown as BullMQService,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      { findApprovedUnsettled: jest.fn().mockResolvedValue([]) } as any,
      { sweepApprovedUnsettled: jest.fn().mockResolvedValue(undefined) } as any
    )

    await sweep.sweep(now)

    expect(eventService.findDropOffsToSettle).toHaveBeenCalledWith(expectedSince)
    expect(eventService.settlePayoutsAtDropOffGuarded).toHaveBeenCalledTimes(2)
    expect(eventService.settlePayoutsAtDropOffGuarded).toHaveBeenNthCalledWith(1, 'del-1', 'rider-A')
    expect(eventService.settlePayoutsAtDropOffGuarded).toHaveBeenNthCalledWith(2, 'del-2', 'rider-B')
  })

  test('logs and does not throw if findDropOffsToSettle fails', async () => {
    const eventService = {
      settleCancellation: jest.fn().mockResolvedValue(undefined),
      settleWaitPay: jest.fn().mockResolvedValue(undefined),
      settleReturnTrip: jest.fn().mockResolvedValue(undefined),
      completeTakenAccepts: jest.fn().mockResolvedValue(0),
      findDropOffsToSettle: jest.fn().mockRejectedValue(new Error('DB connection lost')),
      settlePayoutsAtDropOffGuarded: jest.fn(),
      findEndedSplitLegsStillCharged: jest.fn().mockResolvedValue([]),
      retrySplitChargeTakeBack: jest.fn().mockResolvedValue(false),
    } as unknown as DeliveryEventService

    const sweep = new CancellationSweepService(
      makeDeliveryRepo(),
      eventService,
      { addRepeatableJob: jest.fn() } as unknown as BullMQService,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      { findApprovedUnsettled: jest.fn().mockResolvedValue([]) } as any,
      { sweepApprovedUnsettled: jest.fn().mockResolvedValue(undefined) } as any
    )
    const errorSpy = jest.spyOn((sweep as any).logger, 'error').mockImplementation(() => {})

    await expect(sweep.sweep(now)).resolves.toBeUndefined()
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('The payout settling sweep could not read'))
    expect(eventService.settlePayoutsAtDropOffGuarded).not.toHaveBeenCalled()
  })

  test('wired sweep settles an unsettled stop payout ONCE across two consecutive runs', async () => {
    const compRows: Array<CourierCompensation & { delivery: { status: string; updatedAt: Date; courierId: string } }> = [
      {
        id: 'comp-retry-1',
        amount: 600,
        currencyCode: 'EUR',
        reason: EnumCourierCompensationReason.DISPATCH_STOP,
        policy: 'FULL_COMPENSATION',
        message: 'Dispatch stopped (heat): delivery returned to waiting',
        courierId: 'rider-A',
        deliveryId: 'del-retry-1',
        cancellationOf: null,
        waitOf: null,
        removalOf: null,
        returnOf: null,
        reviewOf: null,
        splitWaitOf: null,
        waitMinutes: null,
        stopReturnOf: 'evt-ret-1',
        settledAt: null,
        createdAt: new Date('2026-12-12T10:00:00.000Z'),
        delivery: {
          status: EnumDeliveryStatus.DROPPED_OFF,
          updatedAt: new Date('2026-12-12T11:00:00.000Z'),
          courierId: 'rider-A',
        },
      },
    ]
    const savedEvents: any[] = []

    const prismaMock = {
      courierCompensation: {
        findMany: jest.fn(async ({ where }: { where: any }) =>
          compRows.filter((r) => {
            if (where.deliveryId !== undefined && r.deliveryId !== where.deliveryId) return false
            if (where.courierId !== undefined && r.courierId !== where.courierId) return false
            if (where.settledAt === null && r.settledAt !== null) return false
            if (where.reason?.in && !where.reason.in.includes(r.reason)) return false
            if (where.delivery?.status && r.delivery.status !== where.delivery.status) return false
            if (where.delivery?.updatedAt?.gte && r.delivery.updatedAt < where.delivery.updatedAt.gte) return false
            return true
          })
        ),
        updateMany: jest.fn(async ({ where, data }: { where: any; data: { settledAt: Date } }) => {
          const target = compRows.find((r) => r.id === where.id && r.settledAt === null)
          if (!target) return { count: 0 }
          target.settledAt = data.settledAt
          return { count: 1 }
        }),
      },
      deliveryEvent: {
        create: jest.fn(async ({ data }: { data: any }) => {
          savedEvents.push(data)
          return data
        }),
        findMany: jest.fn().mockResolvedValue([]),
      },
    }

    const compRepo = new CourierCompensationRepository(prismaMock as any)
    const eventRepo = new DeliveryEventRepository(prismaMock as any)
    const deliveryRepo = {
      ...makeDeliveryRepo(),
      inTransaction: jest.fn(async (work: (tx: any) => Promise<any>) => work(prismaMock)),
    } as any

    const eventService = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      {} as any,
      {} as any,
      deliveryRepo,
      eventRepo,
      {} as any,
      { registerTaskHandler: jest.fn() } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      compRepo,
      { findEndedSplitLegsStillCharged: jest.fn().mockResolvedValue([]) } as any,
      {} as any
    )

    const sweep = new CancellationSweepService(
      deliveryRepo,
      eventService,
      { addRepeatableJob: jest.fn() } as unknown as BullMQService,
      { registerTaskHandler: jest.fn() } as unknown as TaskBusService,
      { findApprovedUnsettled: jest.fn().mockResolvedValue([]) } as any,
      { sweepApprovedUnsettled: jest.fn().mockResolvedValue(undefined) } as any
    )

    // Sweep 1 settles the row and writes one COURIER_PAY_SETTLED event
    await sweep.sweep(now)
    expect(compRows[0]!.settledAt).toBeInstanceOf(Date)
    expect(savedEvents).toHaveLength(1)
    expect(savedEvents[0]).toMatchObject({
      deliveryId: 'del-retry-1',
      type: EnumDeliveryEventType.COURIER_PAY_SETTLED,
      actor: EnumEventActor.SYSTEM,
      courierId: 'rider-A',
    })

    // Sweep 2 finds nothing unsettled and writes no second event
    await sweep.sweep(new Date(now.getTime() + 60_000))
    expect(savedEvents).toHaveLength(1)
  })
})
