import { EnumCancelledBy, EnumDeliveryStatus, EnumPartnerChargeReason } from '@prisma/types'
import { DECORATORS } from '@nestjs/swagger/dist/constants'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { DeliveryPartnerRestApiController } from './delivery.partner.rest-api.controller'
import { DeliveryPartnerChargeDto, DeliveryPartnerDto } from './dtos/delivery.partner.dto'

// Row 243 (decisions run8.27, run8.47; matching spec 0015 AC-13):
// Every partner answer carrying a delivery says who asked for a cancel, from what status, when,
// and this restaurant's own CANCELLATION charge (or null when none).
describe('Partner delivery cancel fields and cancellation charge (row 243)', () => {
  const signedInPartner = new PartnerEntity({ id: 'partner-volos' } as any)
  const cancelledAt = new Date('2026-12-12T18:30:00.000Z')

  const sampleCharge: DeliveryPartnerChargeDto = {
    amount: 348,
    currencyCode: 'EUR',
    reason: EnumPartnerChargeReason.CANCELLATION,
  }

  // Helper to build a DeliveryEntity with optional cancel fields.
  const makeDelivery = (
    id: string,
    overrides: Partial<{
      partnerId: string
      status: EnumDeliveryStatus
      cancelledBy: EnumCancelledBy | null
      cancelledFromStatus: EnumDeliveryStatus | null
      cancelledAt: Date | null
    }> = {}
  ) =>
    new DeliveryEntity({
      id,
      partnerId: overrides.partnerId ?? 'partner-volos',
      status: overrides.status ?? EnumDeliveryStatus.ACCEPTED,
      deliveryQuoteId: `quote-${id}`,
      pickupLocationId: 'loc-1',
      dropoffLocationId: 'loc-2',
      pickupLocation: { id: 'loc-1' } as any,
      dropoffLocation: { id: 'loc-2' } as any,
      createdAt: new Date('2026-12-12T18:00:00.000Z'),
      updatedAt: new Date('2026-12-12T18:05:00.000Z'),
      ...overrides,
    } as any)

  const makeCancelledDelivery = (
    id: string,
    cancelledBy: EnumCancelledBy = EnumCancelledBy.RESTAURANT,
    cancelledFromStatus: EnumDeliveryStatus = EnumDeliveryStatus.PICKED_UP
  ) =>
    makeDelivery(id, {
      status: EnumDeliveryStatus.CANCELED,
      cancelledBy,
      cancelledFromStatus,
      cancelledAt,
    })

  const withRelations = (entity: DeliveryEntity) => ({
    delivery: entity,
    courierWithSettings: null,
    pickupLocation: { id: 'loc-1' },
    dropoffLocation: { id: 'loc-2' },
  })

  // Row 386: the legs build the same DTO as the single order.
  describe('legs carry the food outcome (row 386)', () => {
    it('answers each leg its own outcome, without the time', async () => {
      const returned = makeCancelledDelivery('del-leg-1')
      returned.foodOutcome = 'RETURNED'
      returned.foodOutcomeAt = new Date('2026-12-12T19:00:00.000Z')
      const controller = new DeliveryPartnerRestApiController({
        getOrderLegsWithRelations: async () => ({
          legs: [withRelations(returned), withRelations(makeDelivery('del-leg-2'))],
          missingLegNumbers: [],
        }),
      } as any)

      const answer = await controller.getOrderLegs('del-leg-1', signedInPartner)

      expect(answer.legs.map((leg) => leg.foodOutcome)).toEqual(['RETURNED', null])
      expect(JSON.stringify(answer)).not.toContain('foodOutcomeAt')
    })
  })

  describe('DeliveryPartnerDto cancel fields (clause 1) and Swagger metadata (clause 5)', () => {
    it.each([EnumCancelledBy.RESTAURANT, EnumCancelledBy.CUSTOMER, EnumCancelledBy.COOP])(
      'copies cancelledBy (%s), cancelledFromStatus and cancelledAt from a cancelled delivery, with partnerCharge defaulting to null',
      (whoAsked) => {
        const dto = new DeliveryPartnerDto(
          makeCancelledDelivery('del-cancelled', whoAsked, EnumDeliveryStatus.ACCEPTED)
        )

        expect(dto.cancelledBy).toBe(whoAsked)
        expect(dto.cancelledFromStatus).toBe(EnumDeliveryStatus.ACCEPTED)
        expect(dto.cancelledAt).toEqual(cancelledAt)
        expect(dto.partnerCharge).toBeNull()
      }
    )

    it('sets all four cancel and charge keys to null (present, never undefined or missing) on an order never cancelled', () => {
      // Simulate an entity where cancel fields are undefined (as on freshly built or uncancelled rows).
      const dto = new DeliveryPartnerDto(makeDelivery('del-active'))

      expect(dto.cancelledBy).toBeNull()
      expect(dto.cancelledFromStatus).toBeNull()
      expect(dto.cancelledAt).toBeNull()
      expect(dto.partnerCharge).toBeNull()

      // Keys must survive JSON serialization as explicit nulls, not be dropped as undefined.
      const serialized = JSON.parse(JSON.stringify(dto))
      expect(Object.prototype.hasOwnProperty.call(serialized, 'cancelledBy')).toBe(true)
      expect(Object.prototype.hasOwnProperty.call(serialized, 'cancelledFromStatus')).toBe(true)
      expect(Object.prototype.hasOwnProperty.call(serialized, 'cancelledAt')).toBe(true)
      expect(Object.prototype.hasOwnProperty.call(serialized, 'partnerCharge')).toBe(true)
      expect(serialized.cancelledBy).toBeNull()
      expect(serialized.cancelledFromStatus).toBeNull()
      expect(serialized.cancelledAt).toBeNull()
      expect(serialized.partnerCharge).toBeNull()
    })

    it('documents DeliveryPartnerChargeDto and DeliveryPartnerDto.partnerCharge with Swagger @ApiProperty metadata', () => {
      // Reflect.getMetadata reads what NestJS's @ApiProperty decorator stores on a class prototype.
      const amountMeta = Reflect.getMetadata(
        DECORATORS.API_MODEL_PROPERTIES,
        DeliveryPartnerChargeDto.prototype,
        'amount'
      )
      const currencyMeta = Reflect.getMetadata(
        DECORATORS.API_MODEL_PROPERTIES,
        DeliveryPartnerChargeDto.prototype,
        'currencyCode'
      )
      const reasonMeta = Reflect.getMetadata(
        DECORATORS.API_MODEL_PROPERTIES,
        DeliveryPartnerChargeDto.prototype,
        'reason'
      )
      const partnerChargeMeta = Reflect.getMetadata(
        DECORATORS.API_MODEL_PROPERTIES,
        DeliveryPartnerDto.prototype,
        'partnerCharge'
      )
      const cancelledByMeta = Reflect.getMetadata(
        DECORATORS.API_MODEL_PROPERTIES,
        DeliveryPartnerDto.prototype,
        'cancelledBy'
      )
      const cancelledFromStatusMeta = Reflect.getMetadata(
        DECORATORS.API_MODEL_PROPERTIES,
        DeliveryPartnerDto.prototype,
        'cancelledFromStatus'
      )
      const cancelledAtMeta = Reflect.getMetadata(
        DECORATORS.API_MODEL_PROPERTIES,
        DeliveryPartnerDto.prototype,
        'cancelledAt'
      )

      expect(amountMeta).toMatchObject({ type: Number })
      expect(amountMeta.description).toMatch(/cents/i)
      expect(currencyMeta).toMatchObject({ type: String })
      expect(reasonMeta).toMatchObject({ enum: Object.values(EnumPartnerChargeReason) })

      expect(partnerChargeMeta).toMatchObject({ nullable: true })
      // `type: () => DeliveryPartnerChargeDto` is stored as a thunk so Swagger resolves the class lazily.
      expect(typeof partnerChargeMeta.type).toBe('function')
      expect(partnerChargeMeta.type()).toBe(DeliveryPartnerChargeDto)

      // Cancel fields match spec 0015 AC-13 (nullable).
      expect(cancelledByMeta).toMatchObject({ nullable: true, enum: Object.values(EnumCancelledBy) })
      expect(cancelledFromStatusMeta).toMatchObject({ nullable: true, enum: Object.values(EnumDeliveryStatus) })
      expect(cancelledAtMeta).toMatchObject({ nullable: true, type: Date })
    })
  })

  describe('DeliveryPartnerRestApiController withCancellationCharges (clauses 2 and 3)', () => {
    function setup(chargesByDeliveryId: Record<string, DeliveryPartnerChargeDto> = {}) {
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
      const partnerChargeRepository = {
        findCancellationChargesForPartner: jest
          .fn()
          .mockResolvedValue(new Map(Object.entries(chargesByDeliveryId))),
      }
      const controller = new DeliveryPartnerRestApiController(
        service as any,
        undefined,
        partnerChargeRepository as any
      )
      return { controller, service, partnerChargeRepository }
    }

    it('GET list: makes ONE repository call with only cancelled order ids and fills charged vs uncharged vs active orders', async () => {
      const { controller, service, partnerChargeRepository } = setup({
        'del-charged': sampleCharge,
      })
      service.getManyByPartnerId.mockResolvedValue({
        data: [
          makeDelivery('del-active'),
          makeCancelledDelivery('del-charged', EnumCancelledBy.RESTAURANT, EnumDeliveryStatus.PICKED_UP),
          makeCancelledDelivery('del-free-cancel', EnumCancelledBy.CUSTOMER, EnumDeliveryStatus.ASSIGNING_COURIER),
        ],
        historyDays: 30,
        pagination: undefined,
      })

      const result = await controller.listDeliveries({ page: 1, perPage: 20 }, signedInPartner)

      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenCalledTimes(1)
      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenCalledWith('partner-volos', [
        'del-charged',
        'del-free-cancel',
      ])

      expect(result.data).toHaveLength(3)
      const [active, charged, freeCancel] = result.data
      expect(active).toMatchObject({
        cancelledBy: null,
        cancelledFromStatus: null,
        cancelledAt: null,
        partnerCharge: null,
      })

      expect(charged).toMatchObject({
        cancelledBy: EnumCancelledBy.RESTAURANT,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledAt,
        partnerCharge: sampleCharge,
      })

      expect(freeCancel).toMatchObject({
        cancelledBy: EnumCancelledBy.CUSTOMER,
        cancelledFromStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
        cancelledAt,
        partnerCharge: null,
      })
    })

    it('GET list with no cancelled orders passes an empty id list and makes zero database queries', async () => {
      // Wire the real repository with a mocked Prisma client to prove end-to-end that zero DB queries run.
      const prisma = { partnerCharge: { findMany: jest.fn().mockResolvedValue([]) } }
      const realRepo = new PartnerChargeRepository(prisma as unknown as PrismaService)
      const spy = jest.spyOn(realRepo, 'findCancellationChargesForPartner')
      const service = {
        getManyByPartnerId: jest.fn().mockResolvedValue({
          data: [makeDelivery('del-active-1'), makeDelivery('del-active-2')],
          historyDays: 30,
          pagination: undefined,
        }),
      }
      const controller = new DeliveryPartnerRestApiController(service as any, undefined, realRepo)

      const result = await controller.listDeliveries({ page: 1, perPage: 20 }, signedInPartner)

      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy).toHaveBeenCalledWith('partner-volos', [])
      expect(prisma.partnerCharge.findMany).not.toHaveBeenCalled()
      expect(result.data.map((d) => d.partnerCharge)).toEqual([null, null])
    })

    it('GET :deliveryId: fills cancel fields and partnerCharge for a cancelled order, and all nulls for an active order', async () => {
      const { controller, service, partnerChargeRepository } = setup({
        'del-charged': sampleCharge,
      })
      service.getByIdWithRelations.mockResolvedValueOnce(
        withRelations(
          makeCancelledDelivery('del-charged', EnumCancelledBy.COOP, EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION)
        )
      )

      const cancelledDto = await controller.getDelivery('del-charged', signedInPartner)

      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenCalledWith('partner-volos', [
        'del-charged',
      ])
      expect(cancelledDto.cancelledBy).toBe(EnumCancelledBy.COOP)
      expect(cancelledDto.cancelledFromStatus).toBe(EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION)
      expect(cancelledDto.cancelledAt).toEqual(cancelledAt)
      expect(cancelledDto.partnerCharge).toEqual(sampleCharge)

      service.getByIdWithRelations.mockResolvedValueOnce(withRelations(makeDelivery('del-active')))
      const activeDto = await controller.getDelivery('del-active', signedInPartner)

      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenLastCalledWith('partner-volos', [])
      expect(activeDto.cancelledBy).toBeNull()
      expect(activeDto.cancelledFromStatus).toBeNull()
      expect(activeDto.cancelledAt).toBeNull()
      expect(activeDto.partnerCharge).toBeNull()
    })

    it('GET :deliveryId/order-legs: makes one call for all legs, giving each cancelled charged leg its own charge and an untouched sibling null', async () => {
      const leg1Charge: DeliveryPartnerChargeDto = {
        amount: 348,
        currencyCode: 'EUR',
        reason: EnumPartnerChargeReason.CANCELLATION,
      }
      const { controller, service, partnerChargeRepository } = setup({
        'leg-1': leg1Charge,
      })
      service.getOrderLegsWithRelations.mockResolvedValue({
        legs: [
          withRelations(makeCancelledDelivery('leg-1', EnumCancelledBy.RESTAURANT, EnumDeliveryStatus.PICKED_UP)),
          withRelations(makeDelivery('leg-2', { status: EnumDeliveryStatus.PICKED_UP })),
          withRelations(makeCancelledDelivery('leg-3', EnumCancelledBy.CUSTOMER, EnumDeliveryStatus.ASSIGNING_COURIER)),
        ],
        missingLegNumbers: [],
      })

      const result = await controller.getOrderLegs('leg-1', signedInPartner)

      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenCalledTimes(1)
      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenCalledWith('partner-volos', [
        'leg-1',
        'leg-3',
      ])
      expect(result.legs).toHaveLength(3)
      expect(result.legs[0]?.partnerCharge).toEqual(leg1Charge)
      expect(result.legs[1]?.partnerCharge).toBeNull()
      expect(result.legs[1]?.cancelledAt).toBeNull()
      expect(result.legs[2]?.partnerCharge).toBeNull()
      expect(result.legs[2]?.cancelledBy).toBe(EnumCancelledBy.CUSTOMER)
    })

    it('POST :deliveryId/cancel: returns the cancel fields and the charge written inside the cancel', async () => {
      const { controller, service, partnerChargeRepository } = setup({
        'del-just-cancelled': sampleCharge,
      })
      service.cancel.mockResolvedValue(
        makeCancelledDelivery('del-just-cancelled', EnumCancelledBy.RESTAURANT, EnumDeliveryStatus.ACCEPTED)
      )

      const dto = await controller.cancelDelivery('del-just-cancelled', signedInPartner, {
        cancelledBy: EnumCancelledBy.RESTAURANT,
      })

      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenCalledTimes(1)
      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenCalledWith('partner-volos', [
        'del-just-cancelled',
      ])
      expect(dto.cancelledBy).toBe(EnumCancelledBy.RESTAURANT)
      expect(dto.cancelledFromStatus).toBe(EnumDeliveryStatus.ACCEPTED)
      expect(dto.cancelledAt).toEqual(cancelledAt)
      expect(dto.partnerCharge).toEqual(sampleCharge)
    })

    it('POST :deliveryId/cancel: returns null partnerCharge when cancelled before any charge applies', async () => {
      const { controller, service, partnerChargeRepository } = setup({})
      service.cancel.mockResolvedValue(
        makeCancelledDelivery('del-free', EnumCancelledBy.RESTAURANT, EnumDeliveryStatus.ASSIGNING_COURIER)
      )

      const dto = await controller.cancelDelivery('del-free', signedInPartner, {})

      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenCalledWith('partner-volos', [
        'del-free',
      ])
      expect(dto.cancelledBy).toBe(EnumCancelledBy.RESTAURANT)
      expect(dto.partnerCharge).toBeNull()
    })

    it('POST :deliveryId/cancel: returns all nulls and asks with [] when the cancel lost a race and returns an uncancelled order', async () => {
      const { controller, service, partnerChargeRepository } = setup({})
      service.cancel.mockResolvedValue(makeDelivery('del-still-open', { status: EnumDeliveryStatus.PICKED_UP }))

      const dto = await controller.cancelDelivery('del-still-open', signedInPartner, {
        cancelledBy: EnumCancelledBy.RESTAURANT,
      })

      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenCalledWith('partner-volos', [])
      expect(dto.cancelledBy).toBeNull()
      expect(dto.cancelledFromStatus).toBeNull()
      expect(dto.cancelledAt).toBeNull()
      expect(dto.partnerCharge).toBeNull()
    })

    it('POST :deliveryId/food-ready: a repeat "Food ready" on a cancelled, charged order answers with its charge, not null', async () => {
      const { controller, service, partnerChargeRepository } = setup({
        'del-cancelled': sampleCharge,
      })
      // markFoodReady returns the order as it is when foodReadyAt was already set, even if later cancelled.
      service.markFoodReady.mockResolvedValue(
        makeCancelledDelivery('del-cancelled', EnumCancelledBy.RESTAURANT, EnumDeliveryStatus.ACCEPTED)
      )

      const dto = await controller.markFoodReady('del-cancelled', signedInPartner)

      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenCalledTimes(1)
      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenCalledWith('partner-volos', [
        'del-cancelled',
      ])
      expect(dto.partnerCharge).toEqual(sampleCharge)
    })

    it('POST create, POST edit (update) and POST ready-delay all run through withCancellationCharges with partner.id', async () => {
      const { controller, service, partnerChargeRepository } = setup({
        'del-created': sampleCharge,
        'del-updated': sampleCharge,
        'del-delayed': sampleCharge,
      })

      service.create.mockResolvedValue(makeCancelledDelivery('del-created'))
      const created = await controller.createDelivery({} as any, signedInPartner)
      expect(created.partnerCharge).toEqual(sampleCharge)
      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenLastCalledWith('partner-volos', [
        'del-created',
      ])

      service.update.mockResolvedValue(makeCancelledDelivery('del-updated'))
      const updated = await controller.updateDelivery('del-updated', {} as any, signedInPartner)
      expect(updated.partnerCharge).toEqual(sampleCharge)
      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenLastCalledWith('partner-volos', [
        'del-updated',
      ])

      service.delayReady.mockResolvedValue(makeCancelledDelivery('del-delayed'))
      const delayed = await controller.delayReady('del-delayed', signedInPartner, {
        minutes: 5,
        expectedReadyAt: null,
      } as any)
      expect(delayed.partnerCharge).toEqual(sampleCharge)
      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenLastCalledWith('partner-volos', [
        'del-delayed',
      ])
    })

    it('always passes the signed-in partner id from @CurrentUserPartner, never a partnerId from the delivery or request', async () => {
      const { controller, service, partnerChargeRepository } = setup({})
      // Even if a delivery row carried a different partnerId or request body held a partnerId, only signedInPartner.id is queried.
      service.getByIdWithRelations.mockResolvedValue(
        withRelations(
          makeDelivery('del-other', {
            partnerId: 'partner-nosh',
            status: EnumDeliveryStatus.CANCELED,
            cancelledBy: EnumCancelledBy.RESTAURANT,
            cancelledFromStatus: EnumDeliveryStatus.ACCEPTED,
            cancelledAt,
          })
        )
      )

      await controller.getDelivery('del-other', signedInPartner)

      expect(partnerChargeRepository.findCancellationChargesForPartner).toHaveBeenCalledWith('partner-volos', [
        'del-other',
      ])
    })

    it('propagates repository errors instead of silently returning partnerCharge: null', async () => {
      const { controller, service, partnerChargeRepository } = setup({})
      service.getByIdWithRelations.mockResolvedValue(withRelations(makeCancelledDelivery('del-err')))
      partnerChargeRepository.findCancellationChargesForPartner.mockRejectedValue(new Error('charge lookup failed'))

      await expect(controller.getDelivery('del-err', signedInPartner)).rejects.toThrow('charge lookup failed')
    })

    it('keeps working when partnerChargeRepository is omitted (hand-built controller compatibility)', async () => {
      const service = {
        getByIdWithRelations: jest
          .fn()
          .mockResolvedValue(withRelations(makeCancelledDelivery('del-no-repo', EnumCancelledBy.RESTAURANT))),
      }
      const controller = new DeliveryPartnerRestApiController(service as any)

      const dto = await controller.getDelivery('del-no-repo', signedInPartner)

      expect(dto.cancelledBy).toBe(EnumCancelledBy.RESTAURANT)
      expect(dto.cancelledAt).toEqual(cancelledAt)
      expect(dto.partnerCharge).toBeNull()
    })
  })
})
