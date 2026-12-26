import { EnumDistanceUnit } from '@prisma/types'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { DeliveryWithLocationsEntity } from 'src/domains/delivery/entities/delivery-with-locations.entity'
import { LocationEntity } from 'src/domains/location/entities/location.entity'
import { ERASED_DELIVERY_VALUES } from 'src/domains/privacy/customer-erasing'
import {
  addDelivery,
  addressRow,
  CUSTOMER_SECRETS,
  FakeDatabase,
  restaurantAddressRow,
} from 'src/domains/privacy/privacy-fixtures.spec'
import { buildWorkedShifts } from 'src/domains/time-worked/worked-shifts'
import { TimeWorkedRepository } from 'src/persistence/repositories/time-worked.repository'
import { toEarningsJobDto } from 'src/rest-api/time-worked/earnings.dto'
import { DeliveryAdminDto } from './admin/dtos/delivery.admin.dto'
import { DeliveryCourierDto } from './courier/dtos/delivery.courier.dto'
import { DeliveryPartnerDto } from './partner/dtos/delivery.partner.dto'

// Spec 0078 (AC-5, the server's half): every answer that shows a delivery says when its customer was erased, so each
// app can write "Customer details erased" in place of the blank fields.
const ERASED_AT = new Date('2026-12-16T02:40:00Z')

function row(erased: boolean) {
  const delivery = addDelivery(new FakeDatabase(), 'd', new Date('2026-06-01T10:00:00Z'))
  // A Json column written with Prisma.DbNull reads back as null.
  const blanks = Object.fromEntries(
    Object.entries(ERASED_DELIVERY_VALUES).map(([k, v]) => [
      k,
      v !== null && typeof v === 'object' && !Array.isArray(v) ? null : v,
    ])
  )
  return erased ? { ...delivery, ...blanks, customerErasedAt: ERASED_AT } : delivery
}

const area = new LocationEntity(
  addressRow('area', {
    street: null,
    houseNumber: null,
    addressLine1: null,
    addressLine2: null,
    zipCode: null,
    formattedAddress: null,
    latitude: 39.36,
    longitude: 22.94,
  }) as never
)
const restaurant = new LocationEntity(restaurantAddressRow('r') as never)

// Both entities the repositories build, through each audience's answer.
const ANSWERS = [
  ['admin', (data: never) => new DeliveryAdminDto(new DeliveryEntity(data))],
  ['courier', (data: never) => new DeliveryCourierDto(new DeliveryEntity(data))],
  [
    'restaurant',
    (data: never) =>
      new DeliveryPartnerDto(new DeliveryEntity(data), { pickupLocation: restaurant, dropoffLocation: area } as never),
  ],
  [
    'courier, read with its addresses',
    (data: never) =>
      new DeliveryCourierDto(
        new DeliveryWithLocationsEntity({
          ...(data as object),
          pickupLocation: restaurant,
          dropoffLocation: area,
        } as never)
      ),
  ],
] as const

describe('An erased delivery in the answers (spec 0078, AC-5)', () => {
  test.each(ANSWERS)('%s: the date is there, and nothing of the customer', (_who, answer) => {
    const body = JSON.parse(JSON.stringify(answer(row(true) as never)))
    expect(body.customerErasedAt).toBe(ERASED_AT.toISOString())
    for (const secret of CUSTOMER_SECRETS) expect(JSON.stringify(body)).not.toContain(secret)
  })

  test.each(ANSWERS)('%s: null, not missing, while the customer is held', (_who, answer) => {
    const body = JSON.parse(JSON.stringify(answer(row(false) as never)))
    expect(body).toHaveProperty('customerErasedAt', null)
  })

  test("the restaurant still sees the neighbourhood's place, and its own order number and price", () => {
    const body = new DeliveryPartnerDto(new DeliveryEntity(row(true) as never), { dropoffLocation: area } as never)
    expect(body).toMatchObject({ orderReference: 'N-1042', totalCost: 385, tips: 100 })
  })

  describe('earnings', () => {
    const stored = (erased: boolean) => ({
      id: 'd',
      status: 'DROPPED_OFF',
      courierId: 'rider-1',
      totalCompensation: 450,
      tips: 100,
      pickupBusinessName: 'Nosh',
      delivery: { baseFee: 200, distanceFee: 150, weatherPercent: 0, weatherFee: 0, distance: 2.4, distanceUnit: EnumDistanceUnit.KILOMETERS },
      dropoffLocation: { area: 'Άγιος Κωνσταντίνος' },
      customerErasedAt: erased ? ERASED_AT : null,
      deliveryEvent: [],
    })
    const read = (erased: boolean) => {
      // Answers only the columns the read asks for, as the database does.
      const findUnique = jest.fn(async ({ select }: { select: object }) =>
        Object.fromEntries(Object.entries(stored(erased)).filter(([column]) => column in select))
      )
      return new TimeWorkedRepository({ delivery: { findUnique }, deliveryEvent: { findMany: async () => [] } } as never).findDeliveryPay('d')
    }

    test("one delivery's pay reads the date and the neighbourhood, with the same money", async () => {
      const [held, erased] = [await read(false), await read(true)]
      expect(held?.customerErasedAt).toBeNull()
      expect(erased).toEqual({ ...held, customerErasedAt: ERASED_AT })
      expect(erased).toMatchObject({ dropoffArea: 'Άγιος Κωνσταντίνος', totalCompensation: 450, paidKm: 2.4 })
    })

    test('a job in the month reads the date beside its area, from the database to the answer', async () => {
      const at = new Date('2026-06-01T10:00:00Z')
      const day = { rangeStart: new Date('2026-06-01T00:00:00Z'), rangeEnd: new Date('2026-06-02T00:00:00Z') }
      const window = { windowStart: day.rangeStart, windowEnd: day.rangeEnd }
      const step = (type: string, oldStatus: string, minutes: number) => {
        const when = new Date(at.getTime() + minutes * 60_000)
        return { id: type, deliveryId: 'd', type, oldStatus, courierId: 'rider-1', occurredAt: when, createdAt: when }
      }
      const prisma = {
        courierStatusChange: { findMany: () => Promise.resolve([]), findFirst: () => Promise.resolve(null) },
        $queryRaw: () => Promise.resolve([]),
        deliveryEvent: {
          findMany: () =>
            Promise.resolve([step('ACCEPTED', 'ASSIGNING_COURIER', 0), step('DROPPED_OFF', 'ON_THE_WAY', 30)]),
        },
        delivery: {
          findMany: ({ select }: { select: object }) =>
            Promise.resolve([Object.fromEntries(Object.entries(stored(true)).filter(([column]) => column in select))]),
        },
        courierCompensation: { findMany: () => Promise.resolve([]) },
      }
      const records = await new TimeWorkedRepository(prisma as never).findRecords({
        courierId: 'rider-1',
        ...day,
        ...window,
        withAdminLabels: false,
        withJobDetails: true,
      })
      const month = buildWorkedShifts({
        courierId: 'rider-1',
        now: day.rangeEnd,
        ...day,
        ...window,
        statusAtWindowStart: 'OFFLINE',
        statusChanges: [],
        events: records.events,
        deliveries: records.deliveries,
        compensations: [],
        deliveriesWithAnyJob: new Set(['d']),
        recordedFrom: null,
        shiftBreakMinutes: 30,
        currencyCode: 'EUR',
        timezone: 'Europe/Athens',
      })

      const jobs = [...month.shifts.flatMap((shift) => shift.jobs), ...month.jobsInNoShift].map(toEarningsJobDto)
      expect(jobs).toEqual([
        expect.objectContaining({
          deliveryId: 'd',
          customerErasedAt: ERASED_AT,
          dropoffArea: 'Άγιος Κωνσταντίνος',
          deliveryMoneyCents: 550,
        }),
      ])
    })
  })
})
