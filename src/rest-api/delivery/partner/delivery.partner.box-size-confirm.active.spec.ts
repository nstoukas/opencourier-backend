import { ConflictException } from '@nestjs/common'
import {
  BoxSize,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
} from '@prisma/types'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { PARTNER_EDIT_SENTENCES } from 'src/domains/delivery/partner-edit'
import { BOX_SIZE_LOCKED_MESSAGE } from 'src/errors'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { translate } from 'src/localization/translate'
import {
  BOX_EVENT_TYPES,
  DeliveryEventService,
  unchangedStatusOutcome,
} from 'src/services/delivery-event/delivery-event.service'
import { EVENT_MESSAGE_CODES } from 'src/shared-types/event-messages'
import { DeliveryPartnerRestApiService } from './delivery.partner.rest-api.service'

/**
 * Spec 0057 (Scope Row 184): Confirming an assumed box size on partner edit.
 *
 * Uses a real DeliveryDomainService wired into DeliveryPartnerRestApiService so
 * boxSizeConfirmFor, boxSizeChangeFor, boxSizeConfirmedEvent and tryPartnerEdit
 * are tested together against the spec's acceptance criteria (AC-1 to AC-8) and row 210.
 */
describe('Spec 0057 (Row 184): Confirming an assumed box size', () => {
  const partnerId = 'partner-nosh'

  let partnerService: DeliveryPartnerRestApiService
  let deliveryDomainService: DeliveryDomainService

  let mockDeliveryRepository: any
  let mockConfigDomainService: any
  let mockDeliveryEventService: any
  let mockLocationDomainService: any
  let mockDeliveryQuoteDomainService: any
  let mockQuoteToDeliveryConversionService: any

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

  // Helper building a DeliveryEntity matching what the repository returns.
  const makeDelivery = (overrides: Partial<DeliveryEntity> = {}): DeliveryEntity =>
    new DeliveryEntity({
      id: 'del-confirm-1',
      partnerId,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      createdAt: new Date(),
      dropoffLocationId: 'loc-shared',
      deliveryQuoteId: 'quote-1',
      tips: 150,
      currencyCode: 'EUR',
      orderReference: 'ORD-184',
      matchedCourierId: null,
      courierId: null,
      boxSize: BoxSize.MEDIUM,
      boxUnits: 50,
      boxSizeAssumed: true,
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

  beforeEach(() => {
    mockDeliveryRepository = {
      findByIdOrThrow: jest.fn(),
      updateIfMatches: jest.fn().mockResolvedValue(true),
      inTransaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work({ txName: 'confirm-tx' })),
      update: jest.fn(),
    }

    mockConfigDomainService = {
      instanceConfig: {
        getRestaurantHistoryDays: jest.fn().mockResolvedValue(30),
        getBoxDefaultSize: jest.fn().mockResolvedValue(BoxSize.MEDIUM),
        getBoxUnitsSmall: jest.fn().mockResolvedValue(30),
        getBoxUnitsMedium: jest.fn().mockResolvedValue(50),
        getBoxUnitsLarge: jest.fn().mockResolvedValue(100),
      },
    }

    mockDeliveryEventService = {
      writeWithEvents: jest.fn().mockResolvedValue(true),
      recordBoxEvent: jest.fn().mockResolvedValue(undefined),
      recordDropoffPointCorrectedEvent: jest.fn().mockResolvedValue(undefined),
      notifyJobEdited: jest.fn().mockResolvedValue(undefined),
      processDeliveryEvent: jest.fn().mockResolvedValue(undefined),
    }

    mockLocationDomainService = {
      getById: jest.fn().mockResolvedValue(sharedLocation),
      getByIds: jest.fn().mockResolvedValue([]),
      create: jest.fn().mockResolvedValue({ id: 'loc-new' }),
      deleteIfUnused: jest.fn().mockResolvedValue(true),
    }

    mockDeliveryQuoteDomainService = {
      getByIdOrThrow: jest.fn().mockResolvedValue({ id: 'quote-1', dropoffLocationId: 'loc-shared' }),
    }

    mockQuoteToDeliveryConversionService = {
      isValidDeliveryLocationDrift: jest.fn().mockResolvedValue(true),
    }

    // Real DeliveryDomainService so boxSizeConfirmFor, boxSizeChangeFor and boxSizeConfirmedEvent run for real.
    deliveryDomainService = new DeliveryDomainService(
      mockDeliveryRepository,
      { emit: jest.fn() } as any,
      {} as any,
      mockDeliveryEventService,
      {} as any,
      {} as any,
      mockConfigDomainService,
      {} as any
    )

    partnerService = new DeliveryPartnerRestApiService(
      mockDeliveryQuoteDomainService,
      deliveryDomainService,
      {} as any,
      mockLocationDomainService,
      {} as any,
      mockQuoteToDeliveryConversionService,
      { findOn: jest.fn().mockResolvedValue(null) } as any,
      mockConfigDomainService,
      mockDeliveryEventService,
      {} as any
    )
  })

  // ============================================================================
  // AC-1 & AC-2: Confirming an assumed box size and recording BOX_SIZE_CONFIRMED
  // ============================================================================
  describe('AC-1 & AC-2: confirming an assumed size clears the flag without moving units and records BOX_SIZE_CONFIRMED', () => {
    it('assumed MEDIUM + edit with boxSize MEDIUM sends boxSizeAssumed: true in where, boxSizeAssumed: false in data (no boxSize or boxUnits), and passes one BOX_SIZE_CONFIRMED record to writeWithEvents', async () => {
      const initial = makeDelivery({
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: true,
      })
      const saved = makeDelivery({ ...initial, boxSizeAssumed: false })

      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(initial).mockResolvedValueOnce(saved)

      const callOrder: string[] = []
      mockDeliveryEventService.writeWithEvents.mockImplementation(async () => {
        callOrder.push('writeWithEvents')
        return true
      })
      mockDeliveryEventService.notifyJobEdited.mockImplementation(async () => {
        callOrder.push('notifyJobEdited')
      })

      const result = await partnerService.update(initial.id, partnerId, {
        boxSize: BoxSize.MEDIUM,
      } as any)

      expect(result.boxSizeAssumed).toBe(false)
      expect(mockDeliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.recordBoxEvent).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.writeWithEvents).toHaveBeenCalledTimes(1)

      const [writtenId, where, data, records] = mockDeliveryEventService.writeWithEvents.mock.calls[0]
      expect(writtenId).toBe(initial.id)
      // Conditional write requires the size and the assumed flag still true.
      expect(where).toMatchObject({
        boxSize: BoxSize.MEDIUM,
        boxSizeAssumed: true,
      })
      // Clears only boxSizeAssumed; never writes boxSize or boxUnits.
      expect(data.boxSizeAssumed).toBe(false)
      expect(data).not.toHaveProperty('boxSize')
      expect(data).not.toHaveProperty('boxUnits')

      // Exactly one BOX_SIZE_CONFIRMED record with stored size and units, actor PARTNER, no courierId, same status.
      expect(records).toEqual([
        {
          event: {
            deliveryId: initial.id,
            type: EnumDeliveryEventType.BOX_SIZE_CONFIRMED,
            actor: EnumEventActor.PARTNER,
            source: EnumDeliveryEventSource.PARTNER_APP,
            message: 'Box size confirmed by the restaurant: Medium (50 units)',
            messageCode: 'BOX_SIZE_CONFIRMED_BY_RESTAURANT',
            messageParams: { size: BoxSize.MEDIUM, units: 50 },
          },
          outcome: unchangedStatusOutcome(EnumDeliveryStatus.ASSIGNING_COURIER),
        },
      ])
      expect(records[0].event).not.toHaveProperty('courierId')

      // Strict ordering: conditional write + event transaction -> rider edit notice.
      expect(callOrder).toEqual(['writeWithEvents', 'notifyJobEdited'])
    })

    it('leaves boxUnits untouched and does not read unit settings even when box unit settings changed since creation', async () => {
      // Order was created when Medium was 50 units; co-op later changed Medium to 75 units.
      const initial = makeDelivery({
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: true,
      })
      const saved = makeDelivery({ ...initial, boxSizeAssumed: false, boxUnits: 50 })

      mockConfigDomainService.instanceConfig.getBoxUnitsSmall.mockResolvedValue(20)
      mockConfigDomainService.instanceConfig.getBoxUnitsMedium.mockResolvedValue(75)
      mockConfigDomainService.instanceConfig.getBoxUnitsLarge.mockResolvedValue(90)
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(initial).mockResolvedValueOnce(saved)

      await partnerService.update(initial.id, partnerId, { boxSize: BoxSize.MEDIUM } as any)

      // Settings are never read for a confirmation.
      expect(mockConfigDomainService.instanceConfig.getBoxUnitsSmall).not.toHaveBeenCalled()
      expect(mockConfigDomainService.instanceConfig.getBoxUnitsMedium).not.toHaveBeenCalled()
      expect(mockConfigDomainService.instanceConfig.getBoxUnitsLarge).not.toHaveBeenCalled()

      // Write never includes boxUnits or boxSize.
      const [, , data, records] = mockDeliveryEventService.writeWithEvents.mock.calls[0]
      expect(data.boxSizeAssumed).toBe(false)
      expect(data).not.toHaveProperty('boxUnits')
      expect(data).not.toHaveProperty('boxSize')

      // Event names the stored 50 units, not the new 75 setting.
      expect(records).toEqual([
        {
          event: expect.objectContaining({
            type: EnumDeliveryEventType.BOX_SIZE_CONFIRMED,
            messageParams: { size: BoxSize.MEDIUM, units: 50 },
            message: 'Box size confirmed by the restaurant: Medium (50 units)',
          }),
          outcome: unchangedStatusOutcome(initial.status),
        },
      ])
    })

    it('decision 210.2: if saving BOX_SIZE_CONFIRMED fails inside the transaction, the edit throws and the rider edit notice does not run', async () => {
      const initial = makeDelivery({
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: 'courier-holding',
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: true,
      })

      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(initial)
      const mockEventRepo = {
        create: jest.fn().mockRejectedValueOnce(new Error('DB event insert failed')),
        existsById: jest.fn().mockResolvedValue(false),
      }
      const realEventService = new DeliveryEventService(
        {} as any,
        {} as any,
        { clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined) } as any,
        mockDeliveryRepository,
        mockEventRepo as any,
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
        {} as any,
        {} as any,
        {} as any
      )
      const notifySpy = jest.spyOn(realEventService, 'notifyJobEdited').mockResolvedValue(undefined)
      const partnerWithRealEvents = new DeliveryPartnerRestApiService(
        mockDeliveryQuoteDomainService,
        deliveryDomainService,
        {} as any,
        mockLocationDomainService,
        {} as any,
        mockQuoteToDeliveryConversionService,
        { findOn: jest.fn().mockResolvedValue(null) } as any,
        mockConfigDomainService,
        realEventService,
        {} as any
      )

      // Decision 210.2: confirmation row failure rolls back and fails the edit, so the rider is never told.
      await expect(
        partnerWithRealEvents.update(initial.id, partnerId, {
          boxSize: BoxSize.MEDIUM,
          pickupNotes: 'Use side gate',
        } as any)
      ).rejects.toThrow('DB event insert failed')

      expect(mockDeliveryRepository.inTransaction).toHaveBeenCalledTimes(1)
      expect(mockEventRepo.create).toHaveBeenCalledTimes(1)
      expect(notifySpy).not.toHaveBeenCalled()
    })

    it('real DeliveryEventService.writeWithEvents persists BOX_SIZE_CONFIRMED on the same tx with oldStatus equal to newStatus and no courierId', async () => {
      const tx = { txName: 'confirm-tx-real' }
      mockDeliveryRepository.inTransaction.mockImplementationOnce(async (work: (t: unknown) => Promise<unknown>) =>
        work(tx)
      )
      const mockEventRepo = {
        create: jest.fn().mockResolvedValue({ id: 'evt-confirm-1' }),
        existsById: jest.fn().mockResolvedValue(false),
      }
      const realDeliveryEventService = new DeliveryEventService(
        {} as any,
        {} as any,
        { clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined) } as any,
        mockDeliveryRepository,
        mockEventRepo as any,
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
        {} as any,
        {} as any,
        {} as any
      )

      const domainWithRealEvents = new DeliveryDomainService(
        mockDeliveryRepository,
        { emit: jest.fn() } as any,
        {} as any,
        realDeliveryEventService,
        {} as any,
        {} as any,
        mockConfigDomainService,
        {} as any
      )

      const held = makeDelivery({
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: 'courier-1',
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: true,
      })

      await realDeliveryEventService.writeWithEvents(
        held.id,
        { status: held.status, boxSize: BoxSize.MEDIUM, boxSizeAssumed: true },
        { boxSizeAssumed: false },
        [{ event: domainWithRealEvents.boxSizeConfirmedEvent(held), outcome: unchangedStatusOutcome(held.status) }]
      )

      expect(mockDeliveryRepository.updateIfMatches).toHaveBeenCalledWith(
        held.id,
        { status: held.status, boxSize: BoxSize.MEDIUM, boxSizeAssumed: true },
        { boxSizeAssumed: false },
        tx
      )
      expect(mockEventRepo.create).toHaveBeenCalledTimes(1)
      const [savedRow, createTx] = mockEventRepo.create.mock.calls[0]
      expect(createTx).toBe(tx)
      expect(savedRow).toMatchObject({
        deliveryId: held.id,
        type: EnumDeliveryEventType.BOX_SIZE_CONFIRMED,
        actor: EnumEventActor.PARTNER,
        eventSource: EnumDeliveryEventSource.PARTNER_APP,
        transitionSuccessful: true,
        oldStatus: EnumDeliveryStatus.ACCEPTED,
        newStatus: EnumDeliveryStatus.ACCEPTED,
        messageCode: 'BOX_SIZE_CONFIRMED_BY_RESTAURANT',
        messageParams: { size: BoxSize.MEDIUM, units: 50 },
      })
      expect(savedRow.courierId).toBeUndefined()
    })
  })

  // ============================================================================
  // AC-3: Confirmation works while offered or held; ended orders still 409
  // ============================================================================
  describe('AC-3: confirms while a rider is offered or holds the order, and still refuses ended orders', () => {
    it('confirms without 409 while a rider has been offered the order (matchedCourierId set)', async () => {
      const offered = makeDelivery({
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: 'courier-offered',
        courierId: null,
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: true,
      })
      const saved = makeDelivery({ ...offered, boxSizeAssumed: false })
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(offered).mockResolvedValueOnce(saved)

      const result = await partnerService.update(offered.id, partnerId, { boxSize: BoxSize.MEDIUM } as any)

      expect(result.boxSizeAssumed).toBe(false)
      expect(mockDeliveryEventService.writeWithEvents).toHaveBeenCalledTimes(1)
      const [, where, data, records] = mockDeliveryEventService.writeWithEvents.mock.calls[0]
      expect(where).toMatchObject({ boxSize: BoxSize.MEDIUM, boxSizeAssumed: true })
      expect(where.matchedCourierId).toBeUndefined()
      expect(data.boxSizeAssumed).toBe(false)
      expect(data).not.toHaveProperty('boxSize')
      expect(data).not.toHaveProperty('boxUnits')

      expect(records).toEqual([
        {
          event: expect.objectContaining({
            type: EnumDeliveryEventType.BOX_SIZE_CONFIRMED,
            actor: EnumEventActor.PARTNER,
          }),
          outcome: unchangedStatusOutcome(EnumDeliveryStatus.ASSIGNING_COURIER),
        },
      ])
    })

    it('confirms without 409 while a rider holds the order (courierId set), applies allowed edits, and notifies the rider', async () => {
      const held = makeDelivery({
        status: EnumDeliveryStatus.ACCEPTED,
        matchedCourierId: null,
        courierId: 'courier-holding',
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: true,
      })
      const saved = makeDelivery({ ...held, boxSizeAssumed: false, pickupNotes: 'Back entrance' })
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(held).mockResolvedValueOnce(saved)

      const result = await partnerService.update(held.id, partnerId, {
        boxSize: BoxSize.MEDIUM,
        pickupNotes: 'Back entrance',
      } as any)

      expect(result.boxSizeAssumed).toBe(false)
      expect(mockDeliveryEventService.writeWithEvents).toHaveBeenCalledTimes(1)
      const [, where, data, records] = mockDeliveryEventService.writeWithEvents.mock.calls[0]
      expect(where).toMatchObject({
        courierId: 'courier-holding',
        boxSize: BoxSize.MEDIUM,
        boxSizeAssumed: true,
      })
      expect(data.boxSizeAssumed).toBe(false)
      expect(data.pickupNotes).toBe('Back entrance')
      expect(data).not.toHaveProperty('boxSize')
      expect(data).not.toHaveProperty('boxUnits')

      expect(records).toHaveLength(1)
      expect(records[0].event.type).toBe(EnumDeliveryEventType.BOX_SIZE_CONFIRMED)
      expect(records[0].event).not.toHaveProperty('courierId')
      expect(records[0].outcome).toEqual(unchangedStatusOutcome(EnumDeliveryStatus.ACCEPTED))
      expect(mockDeliveryEventService.notifyJobEdited).toHaveBeenCalledTimes(1)
    })

    it('refuses a held order when another edit rule fails (e.g. moving dropoff point) and does not confirm', async () => {
      const held = makeDelivery({
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: 'courier-holding',
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: true,
      })
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(held)

      await expect(
        partnerService.update(held.id, partnerId, {
          boxSize: BoxSize.MEDIUM,
          dropoffLatitude: 39.365,
          dropoffLongitude: 22.945,
        } as any)
      ).rejects.toThrow(ConflictException)

      expect(mockDeliveryEventService.writeWithEvents).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.recordBoxEvent).not.toHaveBeenCalled()
    })

    it.each([EnumDeliveryStatus.DROPPED_OFF, EnumDeliveryStatus.CANCELED, EnumDeliveryStatus.FAILED])(
      'refuses an ended assumed order (%s) with the existing 409 and records no confirmation',
      async (endedStatus) => {
        const ended = makeDelivery({
          status: endedStatus,
          boxSize: BoxSize.MEDIUM,
          boxUnits: 50,
          boxSizeAssumed: true,
        })
        mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(ended)

        await expect(
          partnerService.update(ended.id, partnerId, { boxSize: BoxSize.MEDIUM } as any)
        ).rejects.toThrow(new ConflictException(PARTNER_EDIT_SENTENCES.ended))

        expect(mockDeliveryEventService.writeWithEvents).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.recordBoxEvent).not.toHaveBeenCalled()
      }
    )
  })

  // ============================================================================
  // AC-4: Non-assumed delivery or no size sent writes nothing and emits no event
  // ============================================================================
  describe('AC-4: same size on a non-assumed delivery, or no size sent, writes nothing about size and records no event', () => {
    it('same size on a non-assumed delivery writes no size fields in where or data and records no event', async () => {
      const nonAssumed = makeDelivery({
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: false,
      })
      const saved = makeDelivery({ ...nonAssumed, pickupNotes: 'Ring twice' })
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(nonAssumed).mockResolvedValueOnce(saved)

      await partnerService.update(nonAssumed.id, partnerId, {
        boxSize: BoxSize.MEDIUM,
        pickupNotes: 'Ring twice',
      } as any)

      expect(mockDeliveryEventService.writeWithEvents).toHaveBeenCalledTimes(1)
      const [, where, data, records] = mockDeliveryEventService.writeWithEvents.mock.calls[0]
      expect(where).not.toHaveProperty('boxSize')
      expect(where).not.toHaveProperty('boxSizeAssumed')
      expect(data).not.toHaveProperty('boxSize')
      expect(data).not.toHaveProperty('boxUnits')
      expect(data).not.toHaveProperty('boxSizeAssumed')
      expect(records).toEqual([])
    })

    it('omitting boxSize (undefined) on an assumed delivery writes no size fields and records no event', async () => {
      const assumed = makeDelivery({
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: true,
      })
      const saved = makeDelivery({ ...assumed, pickupNotes: 'No size sent' })
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(assumed).mockResolvedValueOnce(saved)

      await partnerService.update(assumed.id, partnerId, { pickupNotes: 'No size sent' } as any)

      expect(mockDeliveryEventService.writeWithEvents).toHaveBeenCalledTimes(1)
      const [, where, data, records] = mockDeliveryEventService.writeWithEvents.mock.calls[0]
      expect(where).not.toHaveProperty('boxSize')
      expect(where).not.toHaveProperty('boxSizeAssumed')
      expect(data).not.toHaveProperty('boxSize')
      expect(data).not.toHaveProperty('boxUnits')
      expect(data).not.toHaveProperty('boxSizeAssumed')
      expect(records).toEqual([])
    })

    it('sending boxSize: null on an assumed delivery writes no size fields and records no event', async () => {
      const assumed = makeDelivery({
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: true,
      })
      const saved = makeDelivery({ ...assumed, pickupNotes: 'Null size' })
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(assumed).mockResolvedValueOnce(saved)

      await partnerService.update(assumed.id, partnerId, { boxSize: null, pickupNotes: 'Null size' } as any)

      expect(mockDeliveryEventService.writeWithEvents).toHaveBeenCalledTimes(1)
      const [, where, data, records] = mockDeliveryEventService.writeWithEvents.mock.calls[0]
      expect(where).not.toHaveProperty('boxSize')
      expect(where).not.toHaveProperty('boxSizeAssumed')
      expect(data).not.toHaveProperty('boxSize')
      expect(data).not.toHaveProperty('boxUnits')
      expect(data).not.toHaveProperty('boxSizeAssumed')
      expect(records).toEqual([])
    })
  })

  // ============================================================================
  // AC-5: A different size follows row 167's path only (never BOX_SIZE_CONFIRMED)
  // ============================================================================
  describe('AC-5: a different size uses row 167 (BOX_SIZE_CHANGED only, still 409 while offered or held)', () => {
    it('changes size on an unoffered assumed delivery and records BOX_SIZE_CHANGED only, never BOX_SIZE_CONFIRMED', async () => {
      const assumed = makeDelivery({
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: true,
        matchedCourierId: null,
        courierId: null,
      })
      const saved = makeDelivery({
        ...assumed,
        boxSize: BoxSize.LARGE,
        boxUnits: 100,
        boxSizeAssumed: false,
      })
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(assumed).mockResolvedValueOnce(saved)

      await partnerService.update(assumed.id, partnerId, { boxSize: BoxSize.LARGE } as any)

      expect(mockDeliveryEventService.writeWithEvents).toHaveBeenCalledTimes(1)
      const [, where, data, records] = mockDeliveryEventService.writeWithEvents.mock.calls[0]
      expect(where).toMatchObject({
        matchedCourierId: null,
        courierId: null,
        boxSize: BoxSize.MEDIUM,
      })
      expect(where).not.toHaveProperty('boxSizeAssumed')
      expect(data).toMatchObject({
        boxSize: BoxSize.LARGE,
        boxUnits: 100,
        boxSizeAssumed: false,
      })

      expect(records).toEqual([
        {
          event: expect.objectContaining({
            type: EnumDeliveryEventType.BOX_SIZE_CHANGED,
            messageCode: 'BOX_SIZE_CHANGED_BY_RESTAURANT',
          }),
          outcome: unchangedStatusOutcome(assumed.status),
        },
      ])
    })

    it('still refuses a different size with 409 BOX_SIZE_LOCKED_MESSAGE while a rider is offered or holds the assumed order', async () => {
      const offered = makeDelivery({
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: true,
        matchedCourierId: 'courier-offered',
        courierId: null,
      })
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(offered)

      await expect(
        partnerService.update(offered.id, partnerId, { boxSize: BoxSize.LARGE } as any)
      ).rejects.toThrow(new ConflictException(BOX_SIZE_LOCKED_MESSAGE))

      const held = makeDelivery({
        status: EnumDeliveryStatus.ACCEPTED,
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: true,
        matchedCourierId: null,
        courierId: 'courier-holding',
      })
      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(held)

      await expect(
        partnerService.update(held.id, partnerId, { boxSize: BoxSize.SMALL } as any)
      ).rejects.toThrow(new ConflictException(BOX_SIZE_LOCKED_MESSAGE))

      expect(mockDeliveryEventService.writeWithEvents).not.toHaveBeenCalled()
      expect(mockDeliveryEventService.recordBoxEvent).not.toHaveBeenCalled()
    })
  })

  // ============================================================================
  // AC-6: Two concurrent confirmations record at most one BOX_SIZE_CONFIRMED
  // ============================================================================
  describe('AC-6: concurrent confirmations record at most one BOX_SIZE_CONFIRMED', () => {
    it('when try 1 loses the conditional write and try 2 reads boxSizeAssumed: false, the retry lands with no size fields and records no BOX_SIZE_CONFIRMED', async () => {
      const try1Delivery = makeDelivery({
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: true,
      })
      // Another confirmation won in between, clearing boxSizeAssumed.
      const try2Delivery = makeDelivery({
        boxSize: BoxSize.MEDIUM,
        boxUnits: 50,
        boxSizeAssumed: false,
      })
      const saved = makeDelivery({ ...try2Delivery, pickupNotes: 'Confirmed' })

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(try1Delivery)
        .mockResolvedValueOnce(try2Delivery)
        .mockResolvedValueOnce(saved)

      // Try 1 loses the conditional write; try 2 lands.
      mockDeliveryEventService.writeWithEvents.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

      const result = await partnerService.update(try1Delivery.id, partnerId, {
        boxSize: BoxSize.MEDIUM,
        pickupNotes: 'Confirmed',
      } as any)

      expect(result).toBe(saved)
      expect(mockDeliveryEventService.writeWithEvents).toHaveBeenCalledTimes(2)

      // Try 1 carried boxSizeAssumed: true in where (the guard that causes the loser to miss).
      const [, try1Where, try1Data] = mockDeliveryEventService.writeWithEvents.mock.calls[0]
      expect(try1Where).toMatchObject({ boxSize: BoxSize.MEDIUM, boxSizeAssumed: true })
      expect(try1Data.boxSizeAssumed).toBe(false)

      // Try 2 saw boxSizeAssumed: false, so it wrote no size fields and no event records at all.
      const [, try2Where, try2Data, try2Records] = mockDeliveryEventService.writeWithEvents.mock.calls[1]
      expect(try2Where).not.toHaveProperty('boxSize')
      expect(try2Where).not.toHaveProperty('boxSizeAssumed')
      expect(try2Data).not.toHaveProperty('boxSize')
      expect(try2Data).not.toHaveProperty('boxUnits')
      expect(try2Data).not.toHaveProperty('boxSizeAssumed')
      expect(try2Records).toEqual([])
    })

    it('when try 1 loses to an unrelated change and try 2 still sees boxSizeAssumed: true and lands, BOX_SIZE_CONFIRMED is recorded once', async () => {
      const try1Delivery = makeDelivery({ tips: 100, boxSize: BoxSize.MEDIUM, boxUnits: 50, boxSizeAssumed: true })
      const try2Delivery = makeDelivery({ tips: 200, boxSize: BoxSize.MEDIUM, boxUnits: 50, boxSizeAssumed: true })
      const saved = makeDelivery({ ...try2Delivery, boxSizeAssumed: false })

      mockDeliveryRepository.findByIdOrThrow
        .mockResolvedValueOnce(try1Delivery)
        .mockResolvedValueOnce(try2Delivery)
        .mockResolvedValueOnce(saved)

      mockDeliveryEventService.writeWithEvents.mockResolvedValueOnce(false).mockResolvedValueOnce(true)

      await partnerService.update(try1Delivery.id, partnerId, { boxSize: BoxSize.MEDIUM } as any)

      expect(mockDeliveryEventService.writeWithEvents).toHaveBeenCalledTimes(2)
      // Landed try 2 carries BOX_SIZE_CONFIRMED once (try 1 did not match, so writeWithEvents creates no row for try 1).
      const [, , , try2Records] = mockDeliveryEventService.writeWithEvents.mock.calls[1]
      expect(try2Records).toEqual([
        {
          event: expect.objectContaining({ type: EnumDeliveryEventType.BOX_SIZE_CONFIRMED }),
          outcome: unchangedStatusOutcome(try2Delivery.status),
        },
      ])
    })
  })

  // ============================================================================
  // AC-7: processDeliveryEvent refuses BOX_SIZE_CONFIRMED
  // ============================================================================
  describe('AC-7: processDeliveryEvent refuses BOX_SIZE_CONFIRMED like the other box events', () => {
    it('BOX_EVENT_TYPES includes BOX_SIZE_CONFIRMED and processDeliveryEvent records a failed row instead of processing it', async () => {
      expect(BOX_EVENT_TYPES).toContain(EnumDeliveryEventType.BOX_SIZE_CONFIRMED)

      const mockEventRepo = { create: jest.fn().mockResolvedValue({ id: 'evt-failed' }) }
      const realDeliveryEventService = new DeliveryEventService(
        {} as any,
        {} as any,
        { clearLocationIfOfflineAndFree: jest.fn().mockResolvedValue(undefined) } as any,
        mockDeliveryRepository,
        mockEventRepo as any,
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
        {} as any,
        {} as any,
        {} as any
      )

      mockDeliveryRepository.findByIdOrThrow.mockResolvedValueOnce(
        makeDelivery({ status: EnumDeliveryStatus.ASSIGNING_COURIER })
      )

      await realDeliveryEventService.processDeliveryEvent({
        deliveryId: 'del-confirm-1',
        type: EnumDeliveryEventType.BOX_SIZE_CONFIRMED,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
      } as any)

      expect(mockEventRepo.create).toHaveBeenCalledTimes(1)
      const failedRow = mockEventRepo.create.mock.calls[0][0]
      expect(failedRow.transitionSuccessful).toBe(false)
      expect(failedRow.type).toBe(EnumDeliveryEventType.BOX_SIZE_CONFIRMED)
      expect(failedRow.message).toContain('BOX_SIZE_CONFIRMED is recorded by the box model only')
      expect(mockDeliveryRepository.updateIfMatches).not.toHaveBeenCalled()
      expect(mockDeliveryRepository.update).not.toHaveBeenCalled()
    })
  })

  // ============================================================================
  // AC-8 (backend localization): BOX_SIZE_CONFIRMED_BY_RESTAURANT in en and el
  // ============================================================================
  describe('AC-8 (backend): BOX_SIZE_CONFIRMED_BY_RESTAURANT message key and templates', () => {
    it('exists in EVENT_MESSAGE_CODES, en and el, with size and units placeholders and expected translations', () => {
      expect(EVENT_MESSAGE_CODES.BOX_SIZE_CONFIRMED_BY_RESTAURANT).toEqual(['size', 'units'])

      expect(en.server.event.BOX_SIZE_CONFIRMED_BY_RESTAURANT).toContain('{{size}}')
      expect(en.server.event.BOX_SIZE_CONFIRMED_BY_RESTAURANT).toContain('{{units}}')

      expect(el.server.event.BOX_SIZE_CONFIRMED_BY_RESTAURANT).toContain('{{size}}')
      expect(el.server.event.BOX_SIZE_CONFIRMED_BY_RESTAURANT).toContain('{{units}}')

      expect(translate('en', 'server.event.BOX_SIZE_CONFIRMED_BY_RESTAURANT', { size: 'MEDIUM', units: 50 })).toBe(
        'Box size confirmed by the restaurant: Medium (50 units)'
      )
      expect(translate('el', 'server.event.BOX_SIZE_CONFIRMED_BY_RESTAURANT', { size: 'MEDIUM', units: 50 })).toBe(
        'Το κατάστημα επιβεβαίωσε το μέγεθος κουτιού: Μεσαίο (50 μονάδες)'
      )
    })
  })
})
