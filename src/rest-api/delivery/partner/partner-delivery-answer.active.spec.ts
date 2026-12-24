import { EnumDeliveryEventType, EnumDeliveryStatus } from '@prisma/types'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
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
