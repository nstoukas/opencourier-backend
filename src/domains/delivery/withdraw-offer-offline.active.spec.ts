import { BadRequestException, ConflictException, ValidationPipe } from '@nestjs/common'
import {
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
} from '@prisma/types'
import { RIDER_HAS_JOB_SENTENCE } from 'src/domains/courier/account-upkeep'
import { DeliveryNotFoundException, OFFER_NOT_OPEN_SENTENCE } from 'src/errors'
import { DeliveryAdminRestApiController } from 'src/rest-api/delivery/admin/delivery.admin.rest-api.controller'
import { DeliveryWithdrawOfferAdminDto } from 'src/rest-api/delivery/admin/dtos/delivery.admin.dto'
import { DeliveryWithdrawOfferAdminInput } from 'src/rest-api/delivery/admin/queries/delivery-withdraw-offer.admin.input'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { DeliveryDomainService } from './delivery.domain.service'

// Spec 0069 (row 220), AC-4:
// - Withdraw with setRiderOffline runs in strict order:
//   1. delivery exists (404) and open-offer pre-check (409 OFFER_NOT_OPEN)
//   2. riderHasJob(courierId, deliveryId) check -> 409 RIDER_HAS_JOB, nothing written
//   3. withdraw conditional write + OFFER_WITHDRAWN event (and releaseStackPartners if paired)
//   4. admin Offline path (changeStatus OFFLINE/ADMIN, statusNotice, handleCourierStatusChanged) BEFORE sendOfferEndedToRider
//   5. rider's phone notice (sendOfferEndedToRider) and matching (offerOrWait)
// - Withdraw 409 never sets the rider Offline.
// - Offline failure after withdraw still succeeds with riderSetOffline: false and runs matching.
// - Already Offline rider still runs changeStatus (no second record -> changed: false), afterChange(..., false),
//   and handleCourierStatusChanged (so stack partner offers end and stored position is cleared), answering riderSetOffline: true.
// - Input validation refuses non-boolean setRiderOffline; controller & DTO carry riderSetOffline and offeredRiderHasJob.
describe('Spec 0069 AC-4: Withdraw offer with setRiderOffline', () => {
  const deliveryId = 'del-withdraw-offline-1'
  const courierId = 'rider-dead-phone'
  const offeredAt = new Date('2026-12-12T10:00:00.000Z')
  const admin = { id: 'admin-1', email: 'nikos@coop.gr', username: 'nikos' }

  // Wires a real DeliveryDomainService.withdrawOffer to a real DeliveryEventService.withdrawOfferAsAdmin
  // with lightweight repository/side-effect doubles so we prove exact execution order and DeliveryEvent emission.
  const buildWiredServices = (opts?: {
    delivery?: Record<string, unknown> | null
    riderHasJob?: boolean
    writeSucceeds?: boolean
    courier?: { id: string; status: EnumCourierStatus } | null
    changeStatusResult?: boolean
    changeStatusThrows?: Error
  }) => {
    const callOrder: string[] = []
    const savedEvents: Record<string, unknown>[] = []

    const deliveryRow =
      opts && 'delivery' in opts && opts.delivery === null
        ? null
        : {
            id: deliveryId,
            status: EnumDeliveryStatus.ASSIGNING_COURIER,
            courierId: null,
            matchedCourierId: courierId,
            offeredAt,
            offerExpiresAt: null,
            offerGroupId: null,
            ...opts?.delivery,
          }

    const courierRow =
      opts && 'courier' in opts ? opts.courier : { id: courierId, status: EnumCourierStatus.ONLINE }

    const courierRepository = {
      riderHasJob: jest.fn().mockImplementation(async () => {
        callOrder.push('riderHasJob')
        return opts?.riderHasJob ?? false
      }),
      findById: jest.fn().mockResolvedValue(courierRow),
      changeStatus: jest.fn().mockImplementation(async () => {
        callOrder.push('changeStatus')
        if (opts?.changeStatusThrows) throw opts.changeStatusThrows
        return opts?.changeStatusResult ?? true
      }),
    }

    const courierStatusNoticeService = {
      afterChange: jest.fn().mockImplementation(async () => {
        callOrder.push('statusNotice')
      }),
    }

    const deliveryRepository = {
      findById: jest.fn().mockResolvedValue(deliveryRow),
      findByIdOrThrow: jest.fn().mockResolvedValue(
        deliveryRow
          ? {
              ...deliveryRow,
              matchedCourierId: null,
              offeredAt: null,
            }
          : null
      ),
    }

    const eventService = Object.create(DeliveryEventService.prototype)
    eventService.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
    eventService.deliveryRepository = deliveryRepository
    eventService.courierRepository = courierRepository
    eventService.endOneOffer = jest
      .fn()
      .mockImplementation(async (_id, _cid, _reason, _where, event: Record<string, unknown>) => {
        callOrder.push('withdrawWrite')
        if (opts?.writeSucceeds === false) return false
        savedEvents.push(event)
        return true
      })
    eventService.releaseStackPartners = jest.fn().mockImplementation(async () => {
      callOrder.push('releaseStackPartners')
    })
    eventService.sendOfferEndedToRider = jest.fn().mockImplementation(async () => {
      callOrder.push('sendOfferEndedToRider')
    })
    eventService.handleCourierStatusChanged = jest.fn().mockImplementation(async () => {
      callOrder.push('handleCourierStatusChanged')
    })
    eventService.offerOrWait = jest.fn().mockImplementation(async () => {
      callOrder.push('offerOrWait')
    })
    eventService.ensureBackstopIfStillWaiting = jest.fn().mockResolvedValue(undefined)

    const domainService = Object.create(DeliveryDomainService.prototype)
    domainService.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }
    domainService.courierRepository = courierRepository
    domainService.courierStatusNoticeService = courierStatusNoticeService
    domainService.deliveryEventService = eventService
    domainService.getByIdOrThrow = jest.fn().mockResolvedValue(
      deliveryRow
        ? {
            ...deliveryRow,
            matchedCourierId: null,
            offeredAt: null,
          }
        : null
    )

    return {
      domainService: domainService as DeliveryDomainService,
      eventService,
      courierRepository,
      courierStatusNoticeService,
      callOrder,
      savedEvents,
    }
  }

  describe('call order, DeliveryEvent emission, and Offline outcomes', () => {
    it('runs job check -> withdraw write (OFFER_WITHDRAWN) -> Offline (ADMIN) -> notice -> handleStatusChanged -> sendOfferEndedToRider -> matching, and answers riderSetOffline: true', async () => {
      const { domainService, courierRepository, courierStatusNoticeService, eventService, callOrder, savedEvents } =
        buildWiredServices()

      const result = await domainService.withdrawOffer(
        deliveryId,
        { courierId, offeredAt, reason: 'Phone silent for 20 min', setRiderOffline: true },
        admin
      )

      expect(result.riderSetOffline).toBe(true)
      expect(result.delivery.id).toBe(deliveryId)

      // Exact order required by AC-4: check before write, Offline right after the write BEFORE sendOfferEndedToRider
      // (so the dead phone is never free and Online while network I/O runs), then matching.
      expect(callOrder).toEqual([
        'riderHasJob',
        'withdrawWrite',
        'changeStatus',
        'statusNotice',
        'handleCourierStatusChanged',
        'sendOfferEndedToRider',
        'offerOrWait',
      ])

      // Held job check passes deliveryId so the withdrawn delivery itself never counts.
      expect(courierRepository.riderHasJob).toHaveBeenCalledWith(courierId, deliveryId)

      // Binding value 1: OFFER_WITHDRAWN DeliveryEvent was emitted for the audit trail.
      expect(savedEvents).toHaveLength(1)
      expect(savedEvents[0]).toMatchObject({
        deliveryId,
        type: EnumDeliveryEventType.OFFER_WITHDRAWN,
        actor: EnumEventActor.ADMIN,
        source: EnumDeliveryEventSource.OPENCOURIER,
        courierId,
      })

      // Admin's existing Offline path (spec 0055): cause ADMIN, admin.id, rider notified, partner offers ended.
      expect(courierRepository.changeStatus).toHaveBeenCalledWith(
        courierId,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        admin.id
      )
      expect(courierStatusNoticeService.afterChange).toHaveBeenCalledWith(
        courierId,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        true
      )
      expect(eventService.handleCourierStatusChanged).toHaveBeenCalledWith(courierId, EnumCourierStatus.OFFLINE)
      expect(eventService.offerOrWait).toHaveBeenCalledWith(deliveryId)
    })

    // Row 268 (review ruling): the stored OFFER_WITHDRAWN text names the admin "Name (login)" when they set a name.
    it('row 268: the OFFER_WITHDRAWN event names the admin "Name (login)"', async () => {
      const { domainService, savedEvents } = buildWiredServices()

      await domainService.withdrawOffer(
        deliveryId,
        { courierId, offeredAt, reason: 'Phone silent', setRiderOffline: false },
        { ...admin, displayName: 'Nikos' }
      )

      expect(savedEvents).toHaveLength(1)
      expect((savedEvents[0] as { messageParams?: { admin?: string } }).messageParams?.admin).toBe(
        'Nikos (nikos@coop.gr)'
      )
      expect(String(savedEvents[0]!.message)).toContain('Nikos (nikos@coop.gr)')
    })

    it('refuses with 409 RIDER_HAS_JOB BEFORE writing anything when the rider holds another job', async () => {
      const { domainService, courierRepository, eventService, callOrder, savedEvents } = buildWiredServices({
        riderHasJob: true,
      })

      await expect(
        domainService.withdrawOffer(deliveryId, { courierId, offeredAt, setRiderOffline: true }, admin)
      ).rejects.toThrow(new ConflictException(RIDER_HAS_JOB_SENTENCE))

      expect(callOrder).toEqual(['riderHasJob'])
      expect(eventService.endOneOffer).not.toHaveBeenCalled()
      expect(savedEvents).toHaveLength(0)
      expect(courierRepository.changeStatus).not.toHaveBeenCalled()
      expect(eventService.offerOrWait).not.toHaveBeenCalled()
    })

    it('answers 404 on a missing delivery with setRiderOffline: true, even when the rider holds another job', async () => {
      const { domainService, courierRepository, eventService, callOrder, savedEvents } = buildWiredServices({
        delivery: null,
        riderHasJob: true,
      })

      let caught: unknown
      try {
        await domainService.withdrawOffer(deliveryId, { courierId, offeredAt, setRiderOffline: true }, admin)
      } catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(DeliveryNotFoundException)
      expect((caught as DeliveryNotFoundException).getStatus()).toBe(404)
      expect(callOrder).toEqual([])
      expect(courierRepository.riderHasJob).not.toHaveBeenCalled()
      expect(eventService.endOneOffer).not.toHaveBeenCalled()
      expect(savedEvents).toHaveLength(0)
      expect(courierRepository.changeStatus).not.toHaveBeenCalled()
      expect(eventService.offerOrWait).not.toHaveBeenCalled()
    })

    it('answers 409 OFFER_NOT_OPEN (not RIDER_HAS_JOB) when the offer is already gone, even when the rider holds another job', async () => {
      // Delivery already moved on to another rider while the originally offered rider now holds a different job.
      const movedOn = buildWiredServices({
        delivery: { matchedCourierId: 'other-rider', status: EnumDeliveryStatus.ASSIGNING_COURIER },
        riderHasJob: true,
      })

      await expect(
        movedOn.domainService.withdrawOffer(deliveryId, { courierId, offeredAt, setRiderOffline: true }, admin)
      ).rejects.toThrow(new ConflictException(OFFER_NOT_OPEN_SENTENCE))
      expect(movedOn.callOrder).toEqual([])
      expect(movedOn.courierRepository.riderHasJob).not.toHaveBeenCalled()
      expect(movedOn.eventService.endOneOffer).not.toHaveBeenCalled()
      expect(movedOn.courierRepository.changeStatus).not.toHaveBeenCalled()
      expect(movedOn.eventService.offerOrWait).not.toHaveBeenCalled()

      // Delivery was already accepted while the rider also holds another job.
      const accepted = buildWiredServices({
        delivery: { courierId, status: EnumDeliveryStatus.ACCEPTED },
        riderHasJob: true,
      })

      await expect(
        accepted.domainService.withdrawOffer(deliveryId, { courierId, offeredAt, setRiderOffline: true }, admin)
      ).rejects.toThrow(new ConflictException(OFFER_NOT_OPEN_SENTENCE))
      expect(accepted.callOrder).toEqual([])
      expect(accepted.courierRepository.riderHasJob).not.toHaveBeenCalled()
      expect(accepted.eventService.endOneOffer).not.toHaveBeenCalled()
      expect(accepted.courierRepository.changeStatus).not.toHaveBeenCalled()
    })

    it('never sets the rider Offline when the withdraw fails with 409 OFFER_NOT_OPEN (offer already gone or race lost)', async () => {
      // Pre-check 409: delivery was already taken by the rider (no other job, so riderHasJob(courier, deliveryId) is false).
      const taken = buildWiredServices({
        riderHasJob: false,
        delivery: { courierId, status: EnumDeliveryStatus.ACCEPTED },
      })
      await expect(
        taken.domainService.withdrawOffer(deliveryId, { courierId, offeredAt, setRiderOffline: true }, admin)
      ).rejects.toThrow(new ConflictException(OFFER_NOT_OPEN_SENTENCE))
      expect(taken.courierRepository.changeStatus).not.toHaveBeenCalled()
      expect(taken.eventService.endOneOffer).not.toHaveBeenCalled()

      // Race lost at the conditional write: endOneOffer returns false.
      const raced = buildWiredServices({ writeSucceeds: false })
      await expect(
        raced.domainService.withdrawOffer(deliveryId, { courierId, offeredAt, setRiderOffline: true }, admin)
      ).rejects.toThrow(new ConflictException(OFFER_NOT_OPEN_SENTENCE))
      expect(raced.callOrder).toEqual(['riderHasJob', 'withdrawWrite'])
      expect(raced.courierRepository.changeStatus).not.toHaveBeenCalled()
      expect(raced.eventService.offerOrWait).not.toHaveBeenCalled()
    })

    it('still succeeds with riderSetOffline: false and still runs matching if changeStatus throws after the withdraw landed', async () => {
      const { domainService, eventService, callOrder, savedEvents } = buildWiredServices({
        changeStatusThrows: new Error('DB timeout on status update'),
      })

      const result = await domainService.withdrawOffer(
        deliveryId,
        { courierId, offeredAt, setRiderOffline: true },
        admin
      )

      expect(result.riderSetOffline).toBe(false)
      expect(result.delivery.id).toBe(deliveryId)
      expect(savedEvents).toHaveLength(1)
      expect(callOrder).toEqual(['riderHasJob', 'withdrawWrite', 'changeStatus', 'sendOfferEndedToRider', 'offerOrWait'])
      expect(eventService.offerOrWait).toHaveBeenCalledWith(deliveryId)
    })

    it('answers riderSetOffline: false when the courier record cannot be found during Offline step', async () => {
      const { domainService, courierRepository, eventService } = buildWiredServices({ courier: null })

      const result = await domainService.withdrawOffer(
        deliveryId,
        { courierId, offeredAt, setRiderOffline: true },
        admin
      )

      expect(result.riderSetOffline).toBe(false)
      expect(courierRepository.changeStatus).not.toHaveBeenCalled()
      expect(eventService.offerOrWait).toHaveBeenCalledWith(deliveryId)
    })

    it('for an already Offline rider, still runs changeStatus (no second record -> changed: false), afterChange(false), and handleCourierStatusChanged, answering riderSetOffline: true', async () => {
      // CourierRepository.changeStatus returns false when the rider is already OFFLINE (no second CourierStatusChange row,
      // while still clearing stored location if free), and handleCourierStatusChanged ends any remaining stack partner offer.
      const { domainService, courierRepository, courierStatusNoticeService, eventService, callOrder } =
        buildWiredServices({
          delivery: { offerGroupId: 'stack-group-1' },
          courier: { id: courierId, status: EnumCourierStatus.OFFLINE },
          changeStatusResult: false,
        })

      const result = await domainService.withdrawOffer(
        deliveryId,
        { courierId, offeredAt, setRiderOffline: true },
        admin
      )

      expect(result.riderSetOffline).toBe(true)
      expect(courierRepository.changeStatus).toHaveBeenCalledWith(
        courierId,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        admin.id
      )
      expect(courierStatusNoticeService.afterChange).toHaveBeenCalledWith(
        courierId,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        false
      )
      expect(eventService.handleCourierStatusChanged).toHaveBeenCalledWith(courierId, EnumCourierStatus.OFFLINE)
      expect(eventService.offerOrWait).toHaveBeenCalledWith(deliveryId)
      expect(callOrder).toEqual([
        'riderHasJob',
        'withdrawWrite',
        'releaseStackPartners',
        'changeStatus',
        'statusNotice',
        'handleCourierStatusChanged',
        'sendOfferEndedToRider',
        'offerOrWait',
      ])
    })

    it('does not check riderHasJob or set Offline when setRiderOffline is false or omitted', async () => {
      const { domainService, courierRepository, callOrder } = buildWiredServices({ riderHasJob: true })

      const result = await domainService.withdrawOffer(deliveryId, { courierId, offeredAt }, admin)

      expect(result.riderSetOffline).toBe(false)
      expect(courierRepository.riderHasJob).not.toHaveBeenCalled()
      expect(courierRepository.changeStatus).not.toHaveBeenCalled()
      expect(callOrder).toEqual(['withdrawWrite', 'sendOfferEndedToRider', 'offerOrWait'])
    })
  })

  describe('offeredRiderHasJob helper on DeliveryDomainService', () => {
    it('returns null when nobody is offered the delivery or a rider already holds it', async () => {
      const courierRepository = { riderHasJob: jest.fn() }
      const domainService = Object.create(DeliveryDomainService.prototype)
      domainService.courierRepository = courierRepository

      await expect(domainService.offeredRiderHasJob({ matchedCourierId: null, courierId: null })).resolves.toBeNull()
      await expect(
        domainService.offeredRiderHasJob({ matchedCourierId: 'rider-1', courierId: 'rider-1' })
      ).resolves.toBeNull()
      expect(courierRepository.riderHasJob).not.toHaveBeenCalled()
    })

    it('delegates to courierRepository.riderHasJob(matchedCourierId) for an open offer', async () => {
      const courierRepository = { riderHasJob: jest.fn().mockResolvedValue(true) }
      const domainService = Object.create(DeliveryDomainService.prototype)
      domainService.courierRepository = courierRepository

      await expect(
        domainService.offeredRiderHasJob({ matchedCourierId: 'rider-1', courierId: null })
      ).resolves.toBe(true)
      expect(courierRepository.riderHasJob).toHaveBeenCalledWith('rider-1')
    })
  })

  describe('DeliveryWithdrawOfferAdminInput.setRiderOffline through ValidationPipe', () => {
    // Mirrors Nest's global ValidationPipe (enableImplicitConversion turns "true"/"false" into booleans without the guard).
    const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } })
    const transform = (body: unknown) => pipe.transform(body, { type: 'body', metatype: DeliveryWithdrawOfferAdminInput })
    const base = { courierId, offeredAt: '2026-12-12T10:00:00.000Z' }

    it('accepts true, false, and omitted setRiderOffline', async () => {
      const withTrue = (await transform({ ...base, setRiderOffline: true })) as DeliveryWithdrawOfferAdminInput
      const withFalse = (await transform({ ...base, setRiderOffline: false })) as DeliveryWithdrawOfferAdminInput
      const omitted = (await transform(base)) as DeliveryWithdrawOfferAdminInput

      expect(withTrue.setRiderOffline).toBe(true)
      expect(withFalse.setRiderOffline).toBe(false)
      expect(omitted.setRiderOffline).toBeUndefined()
    })

    it.each(['true', 'false', 1, 0, null, ['true']])(
      'refuses non-boolean setRiderOffline %j with 400 (@RefuseIfNotSentAsBoolean)',
      async (bad) => {
        await expect(transform({ ...base, setRiderOffline: bad })).rejects.toBeInstanceOf(BadRequestException)
      }
    )
  })

  describe('DeliveryAdminRestApiController forwards setRiderOffline and exposes offeredRiderHasJob', () => {
    it('forwards setRiderOffline: true and returns DeliveryWithdrawOfferAdminDto with riderSetOffline', async () => {
      const withdrawOffer = jest.fn().mockResolvedValue({
        delivery: { id: deliveryId, status: EnumDeliveryStatus.ASSIGNING_COURIER },
        riderSetOffline: true,
      })
      const controller = new DeliveryAdminRestApiController(
        { withdrawOffer } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any
      )

      const dto = await controller.withdrawOffer(
        deliveryId,
        { courierId, offeredAt: '2026-12-12T10:00:00.000Z', setRiderOffline: true },
        admin as any
      )

      expect(dto).toBeInstanceOf(DeliveryWithdrawOfferAdminDto)
      expect(dto.riderSetOffline).toBe(true)
      expect(withdrawOffer).toHaveBeenCalledWith(
        deliveryId,
        expect.objectContaining({ setRiderOffline: true }),
        admin
      )
    })

    it('populates offeredRiderHasJob on getDelivery from deliveryDomainService.offeredRiderHasJob', async () => {
      const delivery = {
        id: deliveryId,
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
        matchedCourierId: courierId,
        courierId: null,
      }
      const offeredRiderHasJob = jest.fn().mockResolvedValue(true)
      const controller = new DeliveryAdminRestApiController(
        {
          getByIdOrThrowWithQuote: jest.fn().mockResolvedValue({ delivery, quote: null }),
          getOfferViews: jest.fn().mockResolvedValue(new Map()),
          getPartnerCharge: jest.fn().mockResolvedValue(null),
          getWaitCharges: jest.fn().mockResolvedValue([]),
          getOfferReasons: jest.fn().mockResolvedValue([]),
          getOrderLegs: jest.fn().mockResolvedValue({ legs: [], missingLegNumbers: [] }),
          offeredRiderHasJob,
        } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any
      )

      const dto = await controller.getDelivery(deliveryId, { id: 'admin-1', role: 'ADMIN' } as any)

      expect(offeredRiderHasJob).toHaveBeenCalledWith(delivery)
      expect(dto.offeredRiderHasJob).toBe(true)
    })
  })
})
