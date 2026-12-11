import { BoxSize, EnumDeliveryEventSource, EnumDeliveryEventType, EnumDeliveryStatus, EnumEventActor } from '@prisma/types'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { EventWithOutcome, unchangedStatusOutcome } from 'src/services/delivery-event/delivery-event.service'
import { DeliveryPartnerRestApiService } from './delivery.partner.rest-api.service'

// Row 210, clauses 1 to 3: what a restaurant's edit passes to writeWithEvents (which records, in which order), and what
// a failed event write leaves behind. A real DeliveryDomainService builds the size records; the event service is a fake.
describe('Partner edit records (row 210)', () => {
  const partnerId = 'partner-nosh'
  let partnerService: DeliveryPartnerRestApiService
  let eventService: any
  let deliveryRepository: any
  let locationDomainService: any

  const sharedLocation = {
    id: 'loc-shared',
    addressLine1: '10 Iasonos St',
    addressLine2: null,
    city: 'Volos',
    state: null,
    street: 'Iasonos',
    zipCode: '38221',
    countryCode: 'GR',
    stateCode: null,
    houseNumber: '10',
    formattedAddress: '10 Iasonos St, Volos',
    latitude: 39.36,
    longitude: 22.94,
  }

  const makeDelivery = (overrides: Record<string, unknown> = {}): DeliveryEntity =>
    new DeliveryEntity({
      id: 'del-210',
      partnerId,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      createdAt: new Date(),
      dropoffLocationId: 'loc-shared',
      deliveryQuoteId: 'quote-1',
      tips: 150,
      currencyCode: 'EUR',
      orderReference: 'ORD-210',
      matchedCourierId: null,
      courierId: null,
      boxSize: BoxSize.MEDIUM,
      boxUnits: 50,
      boxSizeAssumed: false,
      legNumber: null,
      legCount: null,
      pickupNotes: null,
      dropoffNotes: null,
      pickupReadyAt: null,
      pickupDeadlineAt: null,
      dropoffReadyAt: null,
      dropoffDeadlineAt: null,
      pickupVerification: null,
      dropoffVerification: null,
      ...overrides,
    } as any)

  // The wire input: only what is sent is set; anything left out stays as it is.
  const MOVED = { dropoffLatitude: 39.3604, dropoffLongitude: 22.9402 }

  const records = (call = 0): EventWithOutcome[] => eventService.writeWithEvents.mock.calls[call][3]
  const types = (call = 0) => records(call).map((r) => r.event.type)

  beforeEach(() => {
    deliveryRepository = {
      findByIdOrThrow: jest.fn(),
      updateIfMatches: jest.fn(),
      inTransaction: jest.fn(),
      update: jest.fn(),
    }
    const configDomainService = {
      instanceConfig: {
        getRestaurantHistoryDays: jest.fn().mockResolvedValue(30),
        getBoxDefaultSize: jest.fn().mockResolvedValue(BoxSize.MEDIUM),
        getBoxUnitsSmall: jest.fn().mockResolvedValue(30),
        getBoxUnitsMedium: jest.fn().mockResolvedValue(50),
        getBoxUnitsLarge: jest.fn().mockResolvedValue(100),
      },
    }
    eventService = {
      writeWithEvents: jest.fn().mockResolvedValue(true),
      notifyJobEdited: jest.fn().mockResolvedValue(undefined),
      recordBoxEvent: jest.fn(),
      recordDropoffPointCorrectedEvent: jest.fn(),
    }
    locationDomainService = {
      getById: jest.fn().mockResolvedValue(sharedLocation),
      getByIds: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ id: 'loc-new' }),
      deleteIfUnused: jest.fn().mockResolvedValue(true),
    }
    const domain = new DeliveryDomainService(
      deliveryRepository,
      { emit: jest.fn() } as any,
      {} as any,
      eventService,
      {} as any,
      {} as any,
      configDomainService as any,
      {} as any
    )
    partnerService = new DeliveryPartnerRestApiService(
      { getByIdOrThrow: jest.fn().mockResolvedValue({ id: 'quote-1', dropoffLocationId: 'loc-shared' }) } as any,
      domain,
      {} as any,
      locationDomainService,
      {} as any,
      { isValidDeliveryLocationDrift: jest.fn().mockResolvedValue(true) } as any,
      { findOn: jest.fn().mockResolvedValue(null) } as any,
      configDomainService as any,
      eventService,
      {} as any
    )
  })

  // `update` reads the delivery through the repository; the last read is the answer.
  const reads = (...deliveries: DeliveryEntity[]) => {
    for (const d of deliveries) deliveryRepository.findByIdOrThrow.mockResolvedValueOnce(d)
    deliveryRepository.findByIdOrThrow.mockResolvedValue(deliveries[deliveries.length - 1])
  }

  describe('one change alone gives one record of the right type and text', () => {
    test('tip alone: TIP_CHANGED with both amounts, actor PARTNER, status unchanged', async () => {
      const d = makeDelivery()
      reads(d)

      await partnerService.update(d.id, partnerId, { tipByCustomer: 300 } as any)

      expect(records()).toEqual([
        {
          event: {
            deliveryId: 'del-210',
            type: EnumDeliveryEventType.TIP_CHANGED,
            actor: EnumEventActor.PARTNER,
            source: EnumDeliveryEventSource.PARTNER_APP,
            message: 'Tip changed by the restaurant from 150 to 300 EUR (cents)',
            messageCode: 'TIP_CHANGED_BY_RESTAURANT',
            messageParams: { oldTip: 150, newTip: 300, currency: 'EUR' },
          },
          outcome: unchangedStatusOutcome(EnumDeliveryStatus.ASSIGNING_COURIER),
        },
      ])
    })

    test('size change alone: BOX_SIZE_CHANGED from the old size to the new', async () => {
      const d = makeDelivery()
      reads(d)

      await partnerService.update(d.id, partnerId, { boxSize: BoxSize.LARGE } as any)

      expect(types()).toEqual([EnumDeliveryEventType.BOX_SIZE_CHANGED])
      const { event, outcome } = records()[0]!
      expect(event).toEqual(
        expect.objectContaining({
          deliveryId: 'del-210',
          actor: EnumEventActor.PARTNER,
          source: EnumDeliveryEventSource.PARTNER_APP,
          messageCode: 'BOX_SIZE_CHANGED_BY_RESTAURANT',
          messageParams: {
            fromSize: BoxSize.MEDIUM,
            fromUnits: 50,
            toSize: BoxSize.LARGE,
            toUnits: 100,
          },
        })
      )
      expect(outcome).toEqual(unchangedStatusOutcome(EnumDeliveryStatus.ASSIGNING_COURIER))
    })

    test('size confirmation alone: BOX_SIZE_CONFIRMED with the size and units', async () => {
      const d = makeDelivery({ boxSizeAssumed: true })
      reads(d)

      await partnerService.update(d.id, partnerId, { boxSize: BoxSize.MEDIUM } as any)

      expect(types()).toEqual([EnumDeliveryEventType.BOX_SIZE_CONFIRMED])
      const { event, outcome } = records()[0]!
      expect(event).toEqual(
        expect.objectContaining({
          actor: EnumEventActor.PARTNER,
          source: EnumDeliveryEventSource.PARTNER_APP,
          messageCode: 'BOX_SIZE_CONFIRMED_BY_RESTAURANT',
          messageParams: { size: BoxSize.MEDIUM, units: 50 },
        })
      )
      expect(outcome).toEqual(unchangedStatusOutcome(EnumDeliveryStatus.ASSIGNING_COURIER))
    })

    test('point move alone: DROPOFF_POINT_CORRECTED with the metres moved, from and to', async () => {
      const d = makeDelivery()
      reads(d)

      await partnerService.update(d.id, partnerId, MOVED as any)

      expect(types()).toEqual([EnumDeliveryEventType.DROPOFF_POINT_CORRECTED])
      const { event, outcome } = records()[0]!
      expect(event).toEqual(
        expect.objectContaining({
          deliveryId: 'del-210',
          actor: EnumEventActor.PARTNER,
          source: EnumDeliveryEventSource.PARTNER_APP,
          messageCode: 'DROPOFF_MOVED_BY_RESTAURANT',
          messageParams: { metres: expect.any(Number), from: '39.36000, 22.94000', to: '39.36040, 22.94020' },
        })
      )
      expect((event as any).messageParams.metres).toBeGreaterThan(0)
      expect(outcome).toEqual(unchangedStatusOutcome(EnumDeliveryStatus.ASSIGNING_COURIER))
    })
  })

  describe('several changes in one edit go in one call, in a fixed order', () => {
    test('tip, size change and point together: TIP_CHANGED, BOX_SIZE_CHANGED, DROPOFF_POINT_CORRECTED, one write', async () => {
      const d = makeDelivery()
      reads(d)

      await partnerService.update(d.id, partnerId, { tipByCustomer: 0, boxSize: BoxSize.SMALL, ...MOVED } as any)

      expect(eventService.writeWithEvents).toHaveBeenCalledTimes(1)
      expect(types()).toEqual([
        EnumDeliveryEventType.TIP_CHANGED,
        EnumDeliveryEventType.BOX_SIZE_CHANGED,
        EnumDeliveryEventType.DROPOFF_POINT_CORRECTED,
      ])
    })

    test('a confirmation with a tip: BOX_SIZE_CONFIRMED first, then TIP_CHANGED', async () => {
      const d = makeDelivery({ boxSizeAssumed: true })
      reads(d)

      await partnerService.update(d.id, partnerId, { boxSize: BoxSize.MEDIUM, tipByCustomer: 400 } as any)

      expect(types()).toEqual([EnumDeliveryEventType.BOX_SIZE_CONFIRMED, EnumDeliveryEventType.TIP_CHANGED])
    })

    test('a confirmation, a tip and a point: confirmation, tip, point', async () => {
      const d = makeDelivery({ boxSizeAssumed: true })
      reads(d)

      await partnerService.update(d.id, partnerId, { boxSize: BoxSize.MEDIUM, tipByCustomer: 400, ...MOVED } as any)

      expect(types()).toEqual([
        EnumDeliveryEventType.BOX_SIZE_CONFIRMED,
        EnumDeliveryEventType.TIP_CHANGED,
        EnumDeliveryEventType.DROPOFF_POINT_CORRECTED,
      ])
    })

    test('an edit of notes only passes an empty list', async () => {
      const d = makeDelivery()
      reads(d)

      await partnerService.update(d.id, partnerId, { pickupNotes: 'ring twice' } as any)

      expect(eventService.writeWithEvents).toHaveBeenCalledTimes(1)
      expect(records()).toEqual([])
    })
  })

  describe('clause 3: a failed event write', () => {
    test('writeWithEvents throwing: update rejects with it, the rider is not told, the Location the edit made is removed', async () => {
      const boom = new Error('event row failed')
      const d = makeDelivery()
      reads(d)
      eventService.writeWithEvents.mockRejectedValue(boom)

      await expect(partnerService.update(d.id, partnerId, { tipByCustomer: 300, ...MOVED } as any)).rejects.toBe(boom)

      expect(locationDomainService.create).toHaveBeenCalledTimes(1)
      expect(eventService.notifyJobEdited).not.toHaveBeenCalled()
      expect(locationDomainService.deleteIfUnused).toHaveBeenCalledTimes(1)
      expect(locationDomainService.deleteIfUnused).toHaveBeenCalledWith('loc-new')
    })

    test('a landed write keeps the Location it made, and the rider is told', async () => {
      const d = makeDelivery()
      reads(d)

      await partnerService.update(d.id, partnerId, MOVED as any)

      expect(locationDomainService.deleteIfUnused).not.toHaveBeenCalled()
      expect(eventService.notifyJobEdited).toHaveBeenCalledTimes(1)
    })

    test('a lost race: the loop reads again and builds fresh records from the new read', async () => {
      const first = makeDelivery({ tips: 150 })
      const second = makeDelivery({ tips: 200 })
      reads(first, second)
      eventService.writeWithEvents.mockResolvedValueOnce(false)

      await partnerService.update(first.id, partnerId, { tipByCustomer: 300 } as any)

      expect(eventService.writeWithEvents).toHaveBeenCalledTimes(2)
      expect(eventService.notifyJobEdited).toHaveBeenCalledTimes(1)
      expect((records(0)[0]!.event as any).messageParams).toEqual({ oldTip: 150, newTip: 300, currency: 'EUR' })
      expect((records(1)[0]!.event as any).messageParams).toEqual({ oldTip: 200, newTip: 300, currency: 'EUR' })
      expect(records(0)).not.toBe(records(1))
      // The where of the second write is the second read, not the first.
      expect(eventService.writeWithEvents.mock.calls[1][1]).toEqual(expect.objectContaining({ tips: 200 }))
    })
  })
})
