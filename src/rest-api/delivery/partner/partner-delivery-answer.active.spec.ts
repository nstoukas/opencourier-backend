import { EnumCancelledBy, EnumDeliveryEventType, EnumDeliveryStatus, EnumPartnerChargeReason } from '@prisma/types'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { partnerDeliveryAnswer } from './partner-delivery-answer'

// Row 387: `hadRider`, the rule the restaurant's complaint button follows: a rider on the order now, else one who
// accepted it. The real repository over a table of events held in memory.

interface Event {
  deliveryId: string
  type: EnumDeliveryEventType
  transitionSuccessful: boolean
}

function repositoryOver(events: Event[]) {
  const matches = (row: Event, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => {
      const field = row[key as keyof Event]
      if (typeof value === 'object' && value !== null && 'in' in value) return (value.in as unknown[]).includes(field)
      return field === value
    })
  const deliveryEvent = {
    findFirst: async ({ where }: { where: Record<string, unknown> }) =>
      events.find((row) => matches(row, where)) ?? null,
    findMany: async ({ where }: { where: Record<string, unknown> }) => events.filter((row) => matches(row, where)),
  }
  return new DeliveryEventRepository({ deliveryEvent } as unknown as PrismaService)
}

const delivery = (courierId: string | null, status: EnumDeliveryStatus) =>
  ({ id: 'del-1', courierId, status, cancelledAt: null } as unknown as DeliveryEntity)

const event = (type: EnumDeliveryEventType, transitionSuccessful = true, deliveryId = 'del-1'): Event => ({
  deliveryId,
  type,
  transitionSuccessful,
})

async function hadRider(
  courierId: string | null,
  events: Event[],
  status: EnumDeliveryStatus = EnumDeliveryStatus.CANCELED
) {
  const order = { delivery: delivery(courierId, status), courierWithSettings: null }
  const answer = await partnerDeliveryAnswer(order as never, 'partner-1', undefined, undefined, repositoryOver(events))
  return answer.hadRider
}

describe('partnerDeliveryAnswer: hadRider (row 387)', () => {
  test('a rider on the order', async () => {
    await expect(hadRider('rider-1', [], EnumDeliveryStatus.ACCEPTED)).resolves.toBe(true)
  })

  test('a rider accepted, handed back and the order was then cancelled', async () => {
    const events = [
      event(EnumDeliveryEventType.ACCEPTED),
      event(EnumDeliveryEventType.HANDED_BACK),
      event(EnumDeliveryEventType.CANCELED),
    ]
    await expect(hadRider(null, events)).resolves.toBe(true)
  })

  test.each([
    ['never offered', []],
    ['only offered, declined, then expired', [EnumDeliveryEventType.CONFIRMED, EnumDeliveryEventType.REJECTED]],
  ])('%s: no rider had it', async (_how, types) => {
    await expect(
      hadRider(
        null,
        types.map((type) => event(type))
      )
    ).resolves.toBe(false)
  })

  test('an accept that failed does not count', async () => {
    await expect(hadRider(null, [event(EnumDeliveryEventType.ACCEPTED, false)])).resolves.toBe(false)
  })

  test("another order's accept does not count", async () => {
    await expect(hadRider(null, [event(EnumDeliveryEventType.ACCEPTED, true, 'del-2')])).resolves.toBe(false)
  })
})

// Spec 0110 (AC-16): the restaurant sees `waivedCharge` when its cancellation charge was taken back, `partnerCharge`
// turns null, and neither the written reason nor the admin's name ever enters the answer.
describe('partnerDeliveryAnswer: waivedCharge and privacy (Spec 0110, AC-16)', () => {
  function chargeRepoReturning(rows: Record<string, unknown>[]) {
    const prisma = { partnerCharge: { findMany: jest.fn().mockResolvedValue(rows) } }
    return new PartnerChargeRepository(prisma as unknown as PrismaService)
  }

  test('waived cancellation charge sets partnerCharge to null, fills waivedCharge, and leaks no reason or admin name', async () => {
    const order = {
      delivery: {
        id: 'del-1',
        courierId: null,
        status: EnumDeliveryStatus.CANCELED,
        cancelledAt: new Date('2026-12-20T10:00:00Z'),
        cancelledBy: EnumCancelledBy.CUSTOMER,
      } as unknown as DeliveryEntity,
      courierWithSettings: null,
    }
    // Even if a query returned extra columns, the partner answer must never include reason, admin name or cause.
    const chargeRepo = chargeRepoReturning([
      {
        id: 'ch-1',
        deliveryId: 'del-1',
        amount: 420,
        currencyCode: 'EUR',
        reason: EnumPartnerChargeReason.CANCELLATION,
        waivedAt: new Date('2026-12-21T09:00:00Z'),
        waivedCause: 'CORRECTION',
        waivedByUserId: 'admin-99',
        waivedByLabel: 'Eleni Papadopoulou',
        waiveReason: 'Internal dispatch mistake note',
      },
    ])

    const answer = await partnerDeliveryAnswer(order as never, 'partner-1', undefined, chargeRepo)

    expect(answer.cancelledBy).toBe(EnumCancelledBy.CUSTOMER)
    expect(answer.partnerCharge).toBeNull()
    expect(answer.waivedCharge).toEqual({ amount: 420, currencyCode: 'EUR' })
    expect(Object.keys(answer.waivedCharge!).sort()).toEqual(['amount', 'currencyCode'])

    const serialized = JSON.stringify(answer)
    expect(serialized).not.toContain('Eleni Papadopoulou')
    expect(serialized).not.toContain('Internal dispatch mistake note')
    expect(serialized).not.toContain('admin-99')
    expect(serialized).not.toContain('waiveReason')
    expect(serialized).not.toContain('waivedByLabel')
    expect(serialized).not.toContain('waivedCause')
  })

  test('counting cancellation charge fills partnerCharge and leaves waivedCharge null', async () => {
    const order = {
      delivery: {
        id: 'del-1',
        courierId: null,
        status: EnumDeliveryStatus.CANCELED,
        cancelledAt: new Date('2026-12-20T10:00:00Z'),
        cancelledBy: EnumCancelledBy.RESTAURANT,
      } as unknown as DeliveryEntity,
      courierWithSettings: null,
    }
    const chargeRepo = chargeRepoReturning([
      {
        deliveryId: 'del-1',
        amount: 420,
        currencyCode: 'EUR',
        reason: EnumPartnerChargeReason.CANCELLATION,
        waivedAt: null,
      },
    ])

    const answer = await partnerDeliveryAnswer(order as never, 'partner-1', undefined, chargeRepo)

    expect(answer.partnerCharge).toEqual({
      amount: 420,
      currencyCode: 'EUR',
      reason: EnumPartnerChargeReason.CANCELLATION,
    })
    expect(answer.waivedCharge).toBeNull()
  })
})
