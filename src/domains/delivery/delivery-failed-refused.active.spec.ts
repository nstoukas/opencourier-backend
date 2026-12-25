// Scope row 411: the admin route refuses Failed (which paid the rider nothing) with a sentence that points to Cancel,
// and a cancel does pay. The real domain service and the real event service run here; only the stores and the outside
// services are mocks.
import { BadRequestException } from '@nestjs/common'
import {
  EnumCancelledBy,
  EnumCourierCompensationReason,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
} from '@prisma/types'
import { DeliveryDomainService } from './delivery.domain.service'
import { DeliveryEntity } from './entities/delivery.entity'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'

const deliveryId = 'del-411'
const courierId = 'courier-411'

// A mock object that makes a jest.fn for any method asked of it, so "nothing was called" covers methods not listed.
function recorder(given: Record<string, jest.Mock> = {}) {
  const fns: Record<string, jest.Mock> = { ...given }
  const object = new Proxy(fns, {
    get: (target, name: string) => {
      if (name === 'then') return undefined
      target[name] ??= jest.fn().mockResolvedValue(undefined)
      return target[name]
    },
  })
  const called = () => Object.keys(fns).filter((name) => (fns[name]?.mock.calls.length ?? 0) > 0)
  return { object: object as any, fns, called }
}

function setUp(status: EnumDeliveryStatus, holder: string | null) {
  // The one stored delivery. A conditional write changes it, and later reads see the change.
  const row: Record<string, any> = {
    id: deliveryId,
    status,
    courierId: holder,
    matchedCourierId: null,
    partnerId: 'partner-411',
    totalCompensation: 800,
    totalCost: 1200,
    currencyCode: 'EUR',
    cancelledBy: null,
    cancelledFromStatus: null,
    cancelledAt: null,
    cancellationPayoutPolicy: null,
  }
  const read = () => Promise.resolve(new DeliveryEntity({ ...row } as any))
  const deliveries = recorder({
    findById: jest.fn(read),
    findByIdOrThrow: jest.fn(read),
    update: jest.fn((_id, data) => {
      Object.assign(row, data)
      return read()
    }),
    updateIfMatches: jest.fn((_id, _expected, data) => {
      Object.assign(row, data)
      return Promise.resolve(true)
    }),
    inTransaction: jest.fn((work) => work({})),
    findIdsWaitingForCourierOldestFirst: jest.fn().mockResolvedValue([]),
  })
  const events = recorder({
    create: jest.fn().mockResolvedValue({ id: 'evt' }),
    existsById: jest.fn().mockResolvedValue(false),
  })
  const couriers = recorder({
    findById: jest.fn().mockResolvedValue({ id: courierId, userId: 'user-411' }),
    findByIdOrThrow: jest.fn().mockResolvedValue({ id: courierId, userId: 'user-411' }),
  })
  const compensations = recorder({
    findCancellationAward: jest.fn().mockResolvedValue(null),
    create: jest.fn((input) => Promise.resolve({ id: 'comp', ...input })),
  })
  const charges = recorder({ findByDeliveryId: jest.fn().mockResolvedValue(null) })
  const config = {
    instanceConfig: {
      getCancellationPayoutPolicy: jest.fn().mockResolvedValue('FULL_COMPENSATION'),
      getReassignmentPayoutPolicies: jest.fn().mockResolvedValue({ FULL_COMPENSATION: 100 }),
    },
  } as any

  const eventService = new DeliveryEventService(
    recorder().object, // config service
    recorder().object, // websocket
    couriers.object,
    deliveries.object,
    events.object,
    recorder().object, // task scheduler
    recorder().object, // task bus
    recorder().object, // partner webhooks
    recorder().object, // matching
    recorder().object, // calculation
    recorder({ removeDelayedJobsWithIdPrefix: jest.fn().mockResolvedValue([]) }).object, // BullMQ
    config,
    recorder({ getOrDefault: jest.fn().mockResolvedValue([]) }).object, // cache
    recorder().object, // offer push
    recorder({ findOn: jest.fn().mockResolvedValue(null) }).object, // dispatch stop
    recorder().object, // router
    compensations.object,
    charges.object,
    recorder({ findApprovedAfterPickup: jest.fn().mockResolvedValue(null) }).object // removal requests
  )
  const service = new DeliveryDomainService(
    deliveries.object,
    recorder().object,
    recorder().object,
    eventService,
    couriers.object,
    compensations.object,
    config,
    recorder().object
  )
  return { service, row, deliveries, events, couriers, compensations, charges }
}

describe('row 411: the admin event route refuses Failed', () => {
  // Every status, with the rider who would hold it there and with none.
  const cases = Object.values(EnumDeliveryStatus).flatMap((status) => [
    [status, courierId] as const,
    [status, null] as const,
  ])

  it.each(cases)(
    'from %s (rider %s): 400 that points to Cancel, nothing read, written or recorded',
    async (status, holder) => {
      const t = setUp(status, holder)

      const error = await t.service
        .submitDeliveryEvent({ deliveryId, eventType: EnumDeliveryEventType.FAILED, courierId: holder ?? undefined })
        .then(
          () => null,
          (e) => e
        )

      expect(error).toBeInstanceOf(BadRequestException)
      expect(error.getStatus()).toBe(400)
      expect(error.message).toContain('cannot be set to Failed')
      expect(error.message).toContain('Cancel it instead (eventType CANCELED)')
      expect(t.deliveries.called()).toEqual([])
      expect(t.events.called()).toEqual([])
      expect(t.couriers.called()).toEqual([])
      expect(t.compensations.called()).toEqual([])
      expect(t.charges.called()).toEqual([])
      expect(t.row.status).toBe(status)
    }
  )
})

describe('row 411: the cancel the refusal points to pays the rider', () => {
  it.each([
    EnumDeliveryStatus.PICKED_UP,
    EnumDeliveryStatus.ON_THE_WAY,
    EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
  ])('customer not home, cancelled from %s: full pay, recorded, no restaurant charge', async (status) => {
    const t = setUp(status, courierId)

    await t.service.submitDeliveryEvent({
      deliveryId,
      eventType: EnumDeliveryEventType.CANCELED,
      cancelledBy: EnumCancelledBy.CUSTOMER,
    })

    expect(t.row.status).toBe(EnumDeliveryStatus.CANCELED)
    expect(t.compensations.fns.create).toHaveBeenCalledTimes(1)
    expect(t.compensations.fns.create?.mock.calls[0]?.[0]).toMatchObject({
      deliveryId,
      courierId,
      amount: 800,
      reason: EnumCourierCompensationReason.CANCELLATION,
    })
    const recorded = t.events.fns.create?.mock.calls.map((call) => call[0])
    expect(recorded).toContainEqual(
      expect.objectContaining({
        type: EnumDeliveryEventType.CANCELED,
        actor: EnumEventActor.ADMIN,
        transitionSuccessful: true,
      })
    )
    expect(recorded).toContainEqual(
      expect.objectContaining({ type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION, courierId })
    )
    // The restaurant is not charged when the customer was the reason.
    expect(t.charges.fns.createOnce).toBeUndefined()
  })
})
