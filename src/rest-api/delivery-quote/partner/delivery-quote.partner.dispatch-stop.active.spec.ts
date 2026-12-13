import { ServiceUnavailableException } from '@nestjs/common'
import { EnumDispatchStopReason } from '@prisma/types'
import {
  DeliveryQuoteCreationFailureReason,
  DeliveryQuotePartnerRestApiService,
} from './delivery-quote.partner.rest-api.service'
import { DeliveryQuotePartnerRestApiController } from './delivery-quote.partner.rest-api.controller'
import { dayjs } from 'src/core/utils/time'
import { INSTANCE_TIMEZONE } from 'src/constants'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'

describe('Delivery Quote Partner - Dispatch Stop (Spec 0014, AC-6)', () => {
  let service: DeliveryQuotePartnerRestApiService
  let controller: DeliveryQuotePartnerRestApiController

  let mockDeliveryQuoteDomainService: any
  let mockPartnerDomainService: any
  let mockLocationDomainService: any
  let mockCourierMatcherService: any
  let mockConfigDomainService: any
  let mockDispatchStopRepository: any

  const partnerId = 'partner-1'
  const mockPartner = new PartnerEntity({ id: partnerId } as any)

  const today17Athens = dayjs().tz(INSTANCE_TIMEZONE).hour(17).minute(0).second(0).millisecond(0).toDate()
  const todayStartAthens = dayjs().tz(INSTANCE_TIMEZONE).hour(12).minute(0).second(0).millisecond(0).toDate()

  const activeStop = {
    id: 'stop-heat-1',
    reason: EnumDispatchStopReason.HEAT,
    startsAt: todayStartAthens,
    endsAt: today17Athens,
    endedAt: null,
    cancelledAt: null,
    startedAt: todayStartAthens,
    createdByUserId: 'admin-1',
    createdAt: todayStartAthens,
    endedByUserId: null,
    cancelledByUserId: null,
    endWorkDoneAt: null,
  }

  const baseInput: any = {
    pickupAddress: { street: 'Iasonos 1', city: 'Volos' },
    pickupLatitude: 39.362,
    pickupLongitude: 22.945,
    dropoffAddress: { street: 'Dimitriadis 2', city: 'Volos' },
    dropoffLatitude: 39.365,
    dropoffLongitude: 22.948,
    pickupPhoneNumber: '+302421012345',
    dropoffPhoneNumber: '+306912345678',
  }

  beforeEach(() => {
    mockDeliveryQuoteDomainService = { create: jest.fn(), getByIdOrThrow: jest.fn() }
    mockPartnerDomainService = { getById: jest.fn().mockResolvedValue(mockPartner) }
    mockLocationDomainService = { findOrCreate: jest.fn() }
    mockCourierMatcherService = { findCourierForDelivery: jest.fn() }
    mockConfigDomainService = {
      instanceConfig: {
        getDetails: jest.fn().mockResolvedValue({}),
      },
    }
    mockDispatchStopRepository = {
      findOn: jest.fn().mockResolvedValue(null),
    }

    service = new DeliveryQuotePartnerRestApiService(
      mockDeliveryQuoteDomainService,
      mockPartnerDomainService,
      mockLocationDomainService,
      mockCourierMatcherService,
      mockConfigDomainService,
      mockDispatchStopRepository
    )

    controller = new DeliveryQuotePartnerRestApiController(service)
  })

  describe('Service: quote creation refusal', () => {
    test('returns DISPATCH_STOPPED with restaurant sentence and creates no location when dispatch is stopped', async () => {
      mockDispatchStopRepository.findOn.mockResolvedValue(activeStop)

      const result = await service.create(partnerId, baseInput)

      expect(result).toEqual({
        deliveryQuote: null,
        failureReason: DeliveryQuoteCreationFailureReason.DISPATCH_STOPPED,
        failureMessage: 'Delivery is stopped until 17:00 (heat).',
        failureSentence: {
          code: 'DISPATCH_STOPPED_RESTAURANT',
          params: { reason: EnumDispatchStopReason.HEAT, until: today17Athens.toISOString() },
          message: 'Delivery is stopped until 17:00 (heat).',
        },
      })
      // Locations and courier matcher were not queried
      expect(mockLocationDomainService.findOrCreate).not.toHaveBeenCalled()
      expect(mockCourierMatcherService.findCourierForDelivery).not.toHaveBeenCalled()
    })
  })

  describe('Controller: 503 response', () => {
    test('throws ServiceUnavailableException (503) with the stop sentence when reason is DISPATCH_STOPPED', async () => {
      mockDispatchStopRepository.findOn.mockResolvedValue(activeStop)

      await expect(controller.createDeliveryQuote(baseInput, mockPartner)).rejects.toThrow(
        new ServiceUnavailableException('Delivery is stopped until 17:00 (heat).')
      )
    })
  })

  // Row 263: a restaurant refused during a stop reads the admin's written reason with the sentence.
  describe('A written reason (Row 263)', () => {
    const stopWithText = { ...activeStop, reason: EnumDispatchStopReason.OTHER, reasonText: 'Road closed at the port' }

    test('the quote refusal sentence carries params.reasonText and ends the message with the words', async () => {
      mockDispatchStopRepository.findOn.mockResolvedValue(stopWithText)

      const result = await service.create(partnerId, baseInput)

      expect(result.failureSentence).toEqual({
        code: 'DISPATCH_STOPPED_RESTAURANT',
        params: {
          reason: EnumDispatchStopReason.OTHER,
          until: today17Athens.toISOString(),
          reasonText: 'Road closed at the port',
        },
        message: 'Delivery is stopped until 17:00 (other reasons): Road closed at the port',
      })
      expect(result.failureMessage).toBe('Delivery is stopped until 17:00 (other reasons): Road closed at the port')
    })

    test('the 503 the controller throws carries params.reasonText in its body', async () => {
      mockDispatchStopRepository.findOn.mockResolvedValue(stopWithText)

      const thrown = await controller.createDeliveryQuote(baseInput, mockPartner).catch((error) => error)

      expect(thrown).toBeInstanceOf(ServiceUnavailableException)
      expect(thrown.getResponse()).toEqual({
        statusCode: 503,
        code: 'DISPATCH_STOPPED_RESTAURANT',
        params: {
          reason: EnumDispatchStopReason.OTHER,
          until: today17Athens.toISOString(),
          reasonText: 'Road closed at the port',
        },
        message: 'Delivery is stopped until 17:00 (other reasons): Road closed at the port',
      })
    })
  })
})
