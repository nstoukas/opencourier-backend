import { EnumCancelledBy, EnumDeliveryEventType, EnumDeliveryStatus } from '@prisma/types'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { DeliveryPartnerRestApiController } from './delivery.partner.rest-api.controller'

// Row 348: every partner answer says whether a rider has already picked the food up (`foodLeftShop`), also after the
// order was given to another rider or was cancelled. The real event repository runs over a list of event rows.
describe('Partner answers: foodLeftShop (row 348)', () => {
  const partner = new PartnerEntity({ id: 'partner-volos' } as any)

  type EventRow = { deliveryId: string; type: EnumDeliveryEventType; transitionSuccessful: boolean }
  const pickedUp = (deliveryId: string, transitionSuccessful = true): EventRow => ({
    deliveryId,
    type: EnumDeliveryEventType.PICKED_UP,
    transitionSuccessful,
  })

  const order = (id: string, status: EnumDeliveryStatus = EnumDeliveryStatus.ASSIGNING_COURIER) =>
    new DeliveryEntity({
      id,
      partnerId: partner.id,
      status,
      cancelledBy: status === EnumDeliveryStatus.CANCELED ? EnumCancelledBy.RESTAURANT : null,
      deliveryQuoteId: `quote-${id}`,
      pickupLocation: { id: 'loc-1' },
      dropoffLocation: { id: 'loc-2' },
      createdAt: new Date('2026-12-24T10:00:00Z'),
    } as any)

  const withRelations = (delivery: DeliveryEntity) => ({
    delivery,
    courierWithSettings: null,
    pickupLocation: { id: 'loc-1' },
    dropoffLocation: { id: 'loc-2' },
  })

  function setup(events: EventRow[]) {
    const service = {
      getManyByPartnerId: jest.fn(),
      getByIdWithRelations: jest.fn(),
      getOrderLegsWithRelations: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      cancel: jest.fn(),
      delayReady: jest.fn(),
      markFoodReady: jest.fn(),
    }
    // Answers the way the table would for the filters the query really sends; an unknown filter fails loudly.
    const findMany = jest.fn(async ({ where }: any) => {
      const { deliveryId, type, transitionSuccessful, ...unknown } = where
      if (Object.keys(unknown).length > 0) throw new Error(`Unexpected filter: ${Object.keys(unknown)}`)
      return events.filter(
        (row) =>
          deliveryId.in.includes(row.deliveryId) &&
          (type === undefined || row.type === type) &&
          (transitionSuccessful === undefined || row.transitionSuccessful === transitionSuccessful)
      )
    })
    const controller = new DeliveryPartnerRestApiController(
      service as any,
      undefined,
      undefined,
      new DeliveryEventRepository({ deliveryEvent: { findMany } } as unknown as PrismaService)
    )
    return { controller, service, findMany }
  }

  it('the list tells an order that changed rider after its pickup from one never picked up, with one read for all', async () => {
    const { controller, service, findMany } = setup([
      pickedUp('changed-rider'),
      pickedUp('cancelled-after'),
      pickedUp('refused', false),
      { deliveryId: 'arrived', type: EnumDeliveryEventType.ARRIVED_AT_PICKUP_LOCATION, transitionSuccessful: true },
    ])
    service.getManyByPartnerId.mockResolvedValue({
      data: [
        order('changed-rider'),
        order('never'),
        order('refused', EnumDeliveryStatus.DISPATCHED),
        order('arrived', EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION),
        order('cancelled-after', EnumDeliveryStatus.CANCELED),
        order('cancelled-before', EnumDeliveryStatus.CANCELED),
        order('on-the-way', EnumDeliveryStatus.ON_THE_WAY),
      ],
      historyDays: 30,
      pagination: undefined,
    })

    const { data } = await controller.listDeliveries({ page: 1, perPage: 20 }, partner)

    expect(Object.fromEntries(data.map((answer) => [answer.id, answer.foodLeftShop]))).toEqual({
      'changed-rider': true,
      never: false,
      refused: false,
      arrived: false,
      'cancelled-after': true,
      'cancelled-before': false,
      'on-the-way': true,
    })
    expect(findMany).toHaveBeenCalledTimes(1)
  })

  it("the order's legs each say it for themselves, with one read for all", async () => {
    const { controller, service, findMany } = setup([pickedUp('leg-1')])
    service.getOrderLegsWithRelations.mockResolvedValue({
      legs: [withRelations(order('leg-1')), withRelations(order('leg-2'))],
      missingLegNumbers: [],
    })

    const { legs } = await controller.getOrderLegs('leg-1', partner)

    expect(legs.map((leg) => leg.foodLeftShop)).toEqual([true, false])
    expect(findMany).toHaveBeenCalledTimes(1)
  })

  // Every other route that answers with one order.
  type Setup = ReturnType<typeof setup>
  const routes: [string, (s: Setup, delivery: DeliveryEntity) => Promise<{ foodLeftShop: boolean }>][] = [
    [
      'GET one order',
      ({ controller, service }, delivery) => {
        service.getByIdWithRelations.mockResolvedValue(withRelations(delivery))
        return controller.getDelivery(delivery.id, partner)
      },
    ],
    [
      'create (the same order sent twice)',
      ({ controller, service }, delivery) => {
        service.create.mockResolvedValue(delivery)
        return controller.createDelivery({} as any, partner)
      },
    ],
    [
      'update',
      ({ controller, service }, delivery) => {
        service.update.mockResolvedValue(delivery)
        return controller.updateDelivery(delivery.id, {} as any, partner)
      },
    ],
    [
      'cancel',
      ({ controller, service }, delivery) => {
        service.cancel.mockResolvedValue(delivery)
        return controller.cancelDelivery(delivery.id, partner, {} as any)
      },
    ],
    [
      'ready delay',
      ({ controller, service }, delivery) => {
        service.delayReady.mockResolvedValue(delivery)
        return controller.delayReady(delivery.id, partner, { minutes: 5, expectedReadyAt: null } as any)
      },
    ],
    [
      'food ready',
      ({ controller, service }, delivery) => {
        service.markFoodReady.mockResolvedValue(delivery)
        return controller.markFoodReady(delivery.id, partner)
      },
    ],
  ]

  describe.each(routes)('%s', (_name, ask) => {
    it.each([EnumDeliveryStatus.ASSIGNING_COURIER, EnumDeliveryStatus.CANCELED])(
      '%s after a pickup: true; a refused pickup or none: false',
      async (status) => {
        expect((await ask(setup([pickedUp('del-1')]), order('del-1', status))).foodLeftShop).toBe(true)
        expect((await ask(setup([pickedUp('del-1', false)]), order('del-1', status))).foodLeftShop).toBe(false)
        expect((await ask(setup([pickedUp('another-order')]), order('del-1', status))).foodLeftShop).toBe(false)
      }
    )
  })

  it.each([
    EnumDeliveryStatus.PICKED_UP,
    EnumDeliveryStatus.ON_THE_WAY,
    EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
    EnumDeliveryStatus.DROPPED_OFF,
  ])('%s is true by its status alone', async (status) => {
    const s = setup([])
    s.service.getByIdWithRelations.mockResolvedValue(withRelations(order('del-1', status)))

    expect((await s.controller.getDelivery('del-1', partner)).foodLeftShop).toBe(true)
  })
})
