import { EnumCourierDeliverySetting, EnumCourierStatus, EnumDeliveryStatus } from '@prisma/types'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { CourierAdminRestApiController } from 'src/rest-api/courier/admin/courier.admin.rest-api.controller'
import { CourierAdminDto, CourierOpenOfferAdminDto } from 'src/rest-api/courier/admin/dtos/courier.admin.dto'
import { DELIVERY_ONGOING_STATUSES } from 'src/shared-types/stateMachine'
import { CourierRepository } from './courier.repository'

// Spec 0069 (row 220), AC-4 & AC-5:
// - CourierRepository.riderHasJob checks ongoing statuses + just-taken (courierId set while ASSIGNING_COURIER),
//   ignores open offers (courierId null), and leaves out exceptDeliveryId when withdrawing.
// - CourierRepository.findOpenOffersFor returns open offers (ASSIGNING_COURIER, matchedCourierId, courierId null), oldest first.
// - CourierOpenOfferAdminDto omits offeredAt when offerExpiresAt is set (value 5 ruling) and maps restaurantName/inStack.
// - CourierAdminRestApiController.getCourierById populates openOffers and hasJob on CourierAdminDto.
describe('Spec 0069 AC-4 & AC-5: riderHasJob, findOpenOffersFor, and rider admin page DTO', () => {
  describe('CourierRepository.riderHasJob (AC-4)', () => {
    it('counts deliveries held by courierId in DELIVERY_ONGOING_STATUSES or just-taken ASSIGNING_COURIER', async () => {
      const count = jest.fn().mockResolvedValueOnce(1).mockResolvedValueOnce(0)
      const repo = new CourierRepository({ delivery: { count } } as any)

      await expect(repo.riderHasJob('rider-1')).resolves.toBe(true)
      expect(count).toHaveBeenNthCalledWith(1, {
        where: {
          courierId: 'rider-1',
          status: { in: [...DELIVERY_ONGOING_STATUSES, EnumDeliveryStatus.ASSIGNING_COURIER] },
        },
      })

      // Returns false when count is 0 (e.g. rider has only open offers where courierId is null).
      await expect(repo.riderHasJob('rider-free')).resolves.toBe(false)
    })

    it('excludes exceptDeliveryId so a delivery being withdrawn never counts as a held job (review ruling)', async () => {
      const count = jest.fn().mockResolvedValueOnce(0)
      const repo = new CourierRepository({ delivery: { count } } as any)

      await expect(repo.riderHasJob('rider-1', 'del-being-withdrawn')).resolves.toBe(false)

      expect(count).toHaveBeenCalledWith({
        where: {
          courierId: 'rider-1',
          status: { in: [...DELIVERY_ONGOING_STATUSES, EnumDeliveryStatus.ASSIGNING_COURIER] },
          id: { not: 'del-being-withdrawn' },
        },
      })
    })
  })

  describe('CourierRepository.findOpenOffersFor (AC-5)', () => {
    it('queries open offers (ASSIGNING_COURIER, matchedCourierId = rider, courierId = null), oldest first', async () => {
      const expectedRows = [
        {
          id: 'del-old',
          orderReference: 'ORD-OLD',
          pickupBusinessName: 'Gyro Palace',
          pickupName: 'Nikos',
          offeredAt: new Date('2026-12-04T10:00:00.000Z'),
          offerExpiresAt: null,
          offerGroupId: null,
        },
      ]
      const findMany = jest.fn().mockResolvedValue(expectedRows)
      const repo = new CourierRepository({ delivery: { findMany } } as any)

      const rows = await repo.findOpenOffersFor('rider-1')

      expect(rows).toEqual(expectedRows)
      expect(findMany).toHaveBeenCalledWith({
        where: {
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: 'rider-1',
          courierId: null,
        },
        select: {
          id: true,
          orderReference: true,
          pickupBusinessName: true,
          pickupName: true,
          offeredAt: true,
          offerExpiresAt: true,
          offerGroupId: true,
        },
        orderBy: [{ offeredAt: 'asc' }, { id: 'asc' }],
      })
    })
  })

  describe('CourierOpenOfferAdminDto (AC-5 & value 5 ruling)', () => {
    const eightDaysAgo = new Date('2026-12-04T10:00:00.000Z')
    const deadline = new Date('2026-12-12T12:05:00.000Z')

    it('includes offeredAt when offerExpiresAt is null (no deadline), prefers pickupBusinessName, and sets inStack', () => {
      const dto = new CourierOpenOfferAdminDto({
        id: 'del-untimed',
        orderReference: 'ORD-8D',
        pickupBusinessName: 'Taverna Volos',
        pickupName: 'Fallback Name',
        offeredAt: eightDaysAgo,
        offerExpiresAt: null,
        offerGroupId: 'grp-pair-1',
      })

      expect(dto).toEqual({
        deliveryId: 'del-untimed',
        orderReference: 'ORD-8D',
        restaurantName: 'Taverna Volos',
        offeredAt: eightDaysAgo,
        inStack: true,
      })
    })

    it('sets offeredAt to null when offerExpiresAt is set so a deadline offer never sends response time (value 5 ruling)', () => {
      const dto = new CourierOpenOfferAdminDto({
        id: 'del-timed',
        orderReference: 'ORD-TIMED',
        pickupBusinessName: null,
        pickupName: 'Corner Cafe',
        offeredAt: new Date('2026-12-12T12:00:00.000Z'),
        offerExpiresAt: deadline,
        offerGroupId: null,
      })

      expect(dto.deliveryId).toBe('del-timed')
      expect(dto.restaurantName).toBe('Corner Cafe')
      expect(dto.offeredAt).toBeNull()
      expect(dto.inStack).toBe(false)
    })
  })

  describe('CourierAdminRestApiController.getCourierById (AC-5)', () => {
    it('populates openOffers (mapped via CourierOpenOfferAdminDto) and hasJob on CourierAdminDto', async () => {
      const untimedAt = new Date('2026-12-04T10:00:00.000Z')
      const courierEntity = {
        id: 'rider-1',
        node_uri: 'local',
        firstName: 'Kostas',
        lastName: 'Papadopoulos',
        phoneNumber: '+306900000001',
        status: EnumCourierStatus.ONLINE,
        deliverySetting: EnumCourierDeliverySetting.NONE,
        deactivatedAt: null,
      }
      const openOfferRows = [
        {
          id: 'del-old',
          orderReference: 'ORD-OLD',
          pickupBusinessName: 'Souvlaki',
          pickupName: 'Shop',
          offeredAt: untimedAt,
          offerExpiresAt: null,
          offerGroupId: null,
        },
        {
          id: 'del-timed',
          orderReference: 'ORD-TIMED',
          pickupBusinessName: null,
          pickupName: 'Bakery',
          offeredAt: new Date('2026-12-12T11:59:00.000Z'),
          offerExpiresAt: new Date('2026-12-12T12:01:00.000Z'),
          offerGroupId: 'grp-1',
        },
      ]

      const courierDomainService = {
        getByIdOrThrow: jest.fn().mockResolvedValue(courierEntity),
        openOffersFor: jest.fn().mockResolvedValue(openOfferRows),
        hasJob: jest.fn().mockResolvedValue(false),
      } as unknown as CourierDomainService

      const controller = new CourierAdminRestApiController(
        courierDomainService,
        {} as any,
        {} as any,
        {} as any,
        {} as any
      )

      const dto = await controller.getCourierById('rider-1')

      expect(dto).toBeInstanceOf(CourierAdminDto)
      expect(dto.hasJob).toBe(false)
      expect(dto.openOffers).toHaveLength(2)
      expect(dto.openOffers![0]).toBeInstanceOf(CourierOpenOfferAdminDto)
      expect(dto.openOffers![0]).toEqual({
        deliveryId: 'del-old',
        orderReference: 'ORD-OLD',
        restaurantName: 'Souvlaki',
        offeredAt: untimedAt,
        inStack: false,
      })
      // Second offer has a deadline running -> offeredAt must be null.
      expect(dto.openOffers![1]).toEqual({
        deliveryId: 'del-timed',
        orderReference: 'ORD-TIMED',
        restaurantName: 'Bakery',
        offeredAt: null,
        inStack: true,
      })
    })
  })
})
