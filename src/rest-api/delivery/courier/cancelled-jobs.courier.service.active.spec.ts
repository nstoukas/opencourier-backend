import { BadRequestException, ConflictException, ValidationPipe } from '@nestjs/common'
import {
  EnumCancelledBy,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumFoodOutcome,
} from '@prisma/types'
import { CancelledJobsCourierService } from './cancelled-jobs.courier.service'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { DeliveryNotFoundException } from 'src/errors'
import { CancelledJobCourierDto } from './dtos/cancelled-job.courier.dto'
import { FoodOutcomeCourierInput } from './queries/food-outcome.courier.input'
import { DELIVERY_ONGOING_STATUSES } from 'src/shared-types'

describe('CancelledJobsCourierService (Spec 0015 AC-7, AC-8, AC-11, AC-12)', () => {
  let service: CancelledJobsCourierService
  let mockDeliveryRepository: jest.Mocked<DeliveryRepository>
  let mockDeliveryEventService: jest.Mocked<DeliveryEventService>

  const courierId = 'courier-test-1'
  const deliveryId = 'del-cancel-100'

  const sampleCancelledRow = {
    id: deliveryId,
    orderReference: 'REF-100',
    pickupName: 'Taverna Volos',
    pickupBusinessName: 'Taverna Volos SA',
    pickupPhoneNumber: '+302421011111',
    currencyCode: 'EUR',
    cancelledBy: EnumCancelledBy.RESTAURANT,
    cancelledAt: new Date('2026-11-01T10:00:00.000Z'),
    cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
    status: EnumDeliveryStatus.CANCELED,
    courierId,
    foodOutcome: null,
    pickupLocation: {
      formattedAddress: 'Argonafton 10, Volos',
      street: 'Argonafton 10',
      city: 'Volos',
      state: 'Thessaly',
      id: 'loc-pickup-1',
      latitude: 39.3622,
      longitude: 22.9425,
    },
    courierCompensations: [{ amount: 450, reason: 'CANCELLATION', splitWaitOf: null }],
    splitRequests: [],
    removalRequests: [],
    delivery: { weatherFee: 0 },
    deliveryEvent: [],
  }

  beforeEach(() => {
    mockDeliveryRepository = {
      findById: jest.fn(),
      findCancelledJobsForCourier: jest.fn(),
    } as unknown as jest.Mocked<DeliveryRepository>

    mockDeliveryEventService = {
      writeWithEvent: jest.fn().mockResolvedValue(true),
      settleReturnTrip: jest.fn().mockResolvedValue(undefined),
      // No CANCELED event on record unless a test says so.
      cancellationOccurredAt: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<DeliveryEventService>

    // Spec 0070: the taken away list's two repositories, not what this file tests.
    service = new CancelledJobsCourierService(mockDeliveryRepository, mockDeliveryEventService, {} as any, {} as any)
  })

  describe('getMyCancelledJobs (AC-7, AC-11, AC-12)', () => {
    it('queries findCancelledJobsForCourier with courierId, 24-hour lookback and DELIVERY_ONGOING_STATUSES', async () => {
      const fixedNow = new Date('2026-11-01T12:00:00.000Z')
      const expectedSince = new Date(fixedNow.getTime() - 24 * 60 * 60 * 1000)

      mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([sampleCancelledRow as any])

      const result = await service.getMyCancelledJobs(courierId, fixedNow)

      expect(mockDeliveryRepository.findCancelledJobsForCourier).toHaveBeenCalledWith(
        courierId,
        expectedSince,
        DELIVERY_ONGOING_STATUSES
      )
      expect(result).toHaveLength(1)
      const dto = result[0]!
      expect(dto).toBeInstanceOf(CancelledJobCourierDto)
      expect(dto.id).toBe(deliveryId)
      expect(dto.payAmount).toBe(450)
      expect(dto.pickedUp).toBe(true)
    })

    // Spec 0110 (AC-17): after an admin corrects who cancelled, the rider's cancelled job card reflects the corrected
    // cancelledBy while keeping the exact same payAmount.
    it('AC-17: reflects corrected cancelledBy and preserves the same payAmount', async () => {
      const correctedRow = {
        ...sampleCancelledRow,
        cancelledBy: EnumCancelledBy.CUSTOMER,
        courierCompensations: [{ amount: 450, reason: 'CANCELLATION', splitWaitOf: null }],
      }
      mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([correctedRow as any])

      const result = await service.getMyCancelledJobs(courierId, new Date('2026-11-01T12:00:00.000Z'))

      expect(result).toHaveLength(1)
      expect(result[0]!.cancelledBy).toBe(EnumCancelledBy.CUSTOMER)
      expect(result[0]!.payAmount).toBe(450)
    })

    it('DTO contains EXACTLY its allow list keys and NEVER exposes customer data (AC-11)', async () => {
      // Create raw row with customer fields present on DB model
      const rowWithCustomerData = {
        ...sampleCancelledRow,
        dropoffName: 'Sensitive Customer Name',
        dropoffPhoneNumber: '+306999999999',
        dropoffAddress: 'Secret Home 12, Volos',
        customerNote: 'Door code 1234',
        dropoffLocation: { street: 'Secret Home 12', city: 'Volos' },
      }

      mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([rowWithCustomerData as any])

      const result = await service.getMyCancelledJobs(courierId)
      const dto = result[0]!

      const expectedAllowListKeys = [
        'id',
        'orderReference',
        'pickupName',
        'pickupBusinessName',
        'pickupAddress',
        'pickupPoint',
        'pickupPhoneNumber',
        'cancelledBy',
        'cancelledAt',
        'pickedUp',
        'payAmount',
        'currencyCode',
        'foodOutcome',
        'leftSplit',
        'splitWaitPayAmount',
        'payWithoutWeather',
      ].sort()

      expect(Object.keys(dto).sort()).toEqual(expectedAllowListKeys)

      // Explicitly guard against customer leaks
      const json = JSON.stringify(dto)
      expect(json).not.toContain('Sensitive Customer Name')
      expect(json).not.toContain('+306999999999')
      expect(json).not.toContain('Secret Home')
      expect(json).not.toContain('Door code')
    })

    describe('pickupAddress fallback (decision 32.15)', () => {
      it('uses location.formattedAddress when non-empty', async () => {
        mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
          {
            ...sampleCancelledRow,
            pickupLocation: {
              formattedAddress: 'Main St 1, Volos',
              street: 'Main St 1',
              city: 'Volos',
              state: 'Magnesia',
            },
          } as any,
        ])

        const jobs = await service.getMyCancelledJobs(courierId)
        expect(jobs[0]!.pickupAddress).toBe('Main St 1, Volos')
      })

      it('falls back to street, city, state when formattedAddress is empty string ""', async () => {
        mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
          {
            ...sampleCancelledRow,
            pickupLocation: {
              formattedAddress: '',
              street: 'Iasonos 45',
              city: 'Volos',
              state: 'Thessaly',
            },
          } as any,
        ])

        const jobs = await service.getMyCancelledJobs(courierId)
        expect(jobs[0]!.pickupAddress).toBe('Iasonos 45, Volos, Thessaly')
      })

      it('falls back to street, city, state when formattedAddress is null', async () => {
        mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
          {
            ...sampleCancelledRow,
            pickupLocation: {
              formattedAddress: null,
              street: 'Dimitriadis 12',
              city: 'Volos',
              state: null,
            },
          } as any,
        ])

        const jobs = await service.getMyCancelledJobs(courierId)
        expect(jobs[0]!.pickupAddress).toBe('Dimitriadis 12, Volos')
      })

      // Row 279: the house number may come in its own field.
      const pickupAddressOf = async (pickupLocation: Record<string, unknown> | null) => {
        mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
          { ...sampleCancelledRow, pickupLocation } as any,
        ])
        return (await service.getMyCancelledJobs(courierId))[0]!.pickupAddress
      }
      const numberApart = { street: 'Iasonos', houseNumber: '45', city: 'Volos', state: 'Thessaly' }

      it.each([null, ''])(
        'carries a house number sent in its own field when formattedAddress is %p (Row 279)',
        async (formattedAddress) => {
          expect(await pickupAddressOf({ ...numberApart, formattedAddress })).toBe('Iasonos 45, Volos, Thessaly')
          // A street that already holds its number keeps both: twice is better than missing.
          expect(await pickupAddressOf({ ...numberApart, street: 'Parodos 45', formattedAddress })).toBe(
            'Parodos 45 45, Volos, Thessaly'
          )
        }
      )

      it('a stored formattedAddress still wins over the street and its number (Row 279)', async () => {
        const formattedAddress = 'Iasonos 45, 2nd door, Volos'
        expect(await pickupAddressOf({ ...numberApart, formattedAddress })).toBe(formattedAddress)
      })

      it('answers the job with an empty address when its pickup location is missing (Row 279)', async () => {
        expect(await pickupAddressOf(null)).toBe('')
      })
    })

    // Spec 0094: where the food goes back.
    describe('pickupPoint (spec 0094, AC-1, AC-2)', () => {
      // A drop off with its own point, so that answering it by mistake shows.
      const dropoffLocation = { id: 'loc-dropoff-1', latitude: 39.3999, longitude: 22.9999 }
      const jobOf = async (changes: Record<string, unknown>) => {
        mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
          { ...sampleCancelledRow, dropoffLocation, ...changes } as any,
        ])
        return (await service.getMyCancelledJobs(courierId))[0]!
      }

      it.each([
        EnumDeliveryStatus.PICKED_UP,
        EnumDeliveryStatus.ON_THE_WAY,
        EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
      ])("after the pickup (%s) it is the pickup location's own point", async (cancelledFromStatus) => {
        const job = await jobOf({ cancelledFromStatus })
        // toStrictEqual: latitude and longitude only, so no location id or street comes along (AC-2).
        expect(job.pickupPoint).toStrictEqual({ latitude: 39.3622, longitude: 22.9425 })
      })

      it.each([
        EnumDeliveryStatus.ACCEPTED,
        EnumDeliveryStatus.DISPATCHED,
        EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        null,
      ])(
        'is null when cancelled before the pickup (%s), though the location has a point',
        async (cancelledFromStatus) => {
          expect((await jobOf({ cancelledFromStatus })).pickupPoint).toBeNull()
        }
      )

      it('is null when the delivery has no pickup location', async () => {
        expect((await jobOf({ pickupLocation: null })).pickupPoint).toBeNull()
      })

      it('keeps a point of 0, 0', async () => {
        const pickupLocation = { ...sampleCancelledRow.pickupLocation, latitude: 0, longitude: 0 }
        expect((await jobOf({ pickupLocation })).pickupPoint).toStrictEqual({ latitude: 0, longitude: 0 })
      })
    })

    describe('pickedUp and payAmount mapping', () => {
      it('sets pickedUp = true for PICKED_UP, ON_THE_WAY, and COURIER_ARRIVED_AT_DROPOFF_LOCATION', async () => {
        for (const status of [
          EnumDeliveryStatus.PICKED_UP,
          EnumDeliveryStatus.ON_THE_WAY,
          EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
        ]) {
          mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
            { ...sampleCancelledRow, cancelledFromStatus: status } as any,
          ])

          const jobs = await service.getMyCancelledJobs(courierId)
          expect(jobs[0]!.pickedUp).toBe(true)
        }
      })

      it('sets pickedUp = false for ACCEPTED, DISPATCHED, and COURIER_ARRIVED_AT_PICKUP_LOCATION', async () => {
        for (const status of [
          EnumDeliveryStatus.ACCEPTED,
          EnumDeliveryStatus.DISPATCHED,
          EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
        ]) {
          mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
            { ...sampleCancelledRow, cancelledFromStatus: status } as any,
          ])

          const jobs = await service.getMyCancelledJobs(courierId)
          expect(jobs[0]!.pickedUp).toBe(false)
        }
      })

      it('returns payAmount = null when courierCompensations is empty (pay is still being recorded)', async () => {
        mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
          { ...sampleCancelledRow, courierCompensations: [] } as any,
        ])

        const jobs = await service.getMyCancelledJobs(courierId)
        expect(jobs[0]!.payAmount).toBeNull()
      })

      it('answers payAmount = 0 for an approved after-pickup unpaid removal job when courierCompensations is empty (decision 24.5, 24.42)', async () => {
        mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
          { ...sampleCancelledRow, courierCompensations: [], removalRequests: [{ id: 'req-unpaid-1' }] } as any,
        ])

        const jobs = await service.getMyCancelledJobs(courierId)
        expect(jobs[0]!.payAmount).toBe(0)
      })

      it('answers the award amount when an award row exists and removalRequests is empty', async () => {
        mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
          {
            ...sampleCancelledRow,
            courierCompensations: [{ amount: 450, reason: 'CANCELLATION', splitWaitOf: null }],
            removalRequests: [],
          } as any,
        ])

        const jobs = await service.getMyCancelledJobs(courierId)
        expect(jobs[0]!.payAmount).toBe(450)
      })

      it('answers the award amount when both an award row and an approved unpaid removal request exist', async () => {
        mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
          {
            ...sampleCancelledRow,
            courierCompensations: [{ amount: 450, reason: 'CANCELLATION', splitWaitOf: null }],
            removalRequests: [{ id: 'req-unpaid-1' }],
          } as any,
        ])

        const jobs = await service.getMyCancelledJobs(courierId)
        expect(jobs[0]!.payAmount).toBe(450)
      })

      it('answers payAmount = null when neither award nor approved unpaid removal exists', async () => {
        mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
          { ...sampleCancelledRow, courierCompensations: [], removalRequests: [] } as any,
        ])

        const jobs = await service.getMyCancelledJobs(courierId)
        expect(jobs[0]!.payAmount).toBeNull()
      })
    })
  })

  describe('a rider who left an unanswered split (row 377)', () => {
    const award = { amount: 450, reason: 'CANCELLATION', splitWaitOf: null }
    const wait = { amount: 120, reason: 'WAITING', splitWaitOf: 'split-1' }
    const answer = async (row: Record<string, unknown>) => {
      mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
        { ...sampleCancelledRow, ...row } as any,
      ])
      return (await service.getMyCancelledJobs(courierId))[0]!
    }

    it.each([
      ['the cancellation first', [award, wait]],
      ['the wait first', [wait, award]],
    ])('answers both amounts, each from its own row, with %s', async (_, courierCompensations) => {
      const dto = await answer({ courierCompensations, splitRequests: [{ id: 'split-1', waitOwedAt: null }] })

      expect(dto).toMatchObject({ leftSplit: true, payAmount: 450, splitWaitPayAmount: 120 })
    })

    it('keeps payAmount null while only the wait is written', async () => {
      const dto = await answer({ courierCompensations: [wait], splitRequests: [{ id: 'split-1', waitOwedAt: null }] })

      expect(dto).toMatchObject({ leftSplit: true, payAmount: null, splitWaitPayAmount: 120 })
    })

    it('answers 0 for the wait when none is owed and none was paid', async () => {
      const dto = await answer({ courierCompensations: [award], splitRequests: [{ id: 'split-1', waitOwedAt: null }] })

      expect(dto).toMatchObject({ leftSplit: true, payAmount: 450, splitWaitPayAmount: 0 })
    })

    it('answers null for the wait while its pay is still owed', async () => {
      const dto = await answer({
        courierCompensations: [award],
        splitRequests: [{ id: 'split-1', waitOwedAt: new Date('2026-11-01T10:00:00Z') }],
      })

      expect(dto).toMatchObject({ leftSplit: true, payAmount: 450, splitWaitPayAmount: null })
    })

    it('answers the written wait though its stamp is not cleared yet', async () => {
      const dto = await answer({
        courierCompensations: [award, wait],
        splitRequests: [{ id: 'split-1', waitOwedAt: new Date('2026-11-01T10:00:00Z') }],
      })

      expect(dto.splitWaitPayAmount).toBe(120)
    })

    it('says an ordinary cancel is not a left split, and counts no wait', async () => {
      const dto = await answer({ courierCompensations: [award], splitRequests: [] })

      expect(dto).toMatchObject({ leftSplit: false, payAmount: 450, splitWaitPayAmount: 0 })
    })
  })

  describe('payWithoutWeather (row 419, spec 0112 AC-16)', () => {
    const answer = async (row: Record<string, unknown>) => {
      mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
        { ...sampleCancelledRow, ...row } as any,
      ])
      return (await service.getMyCancelledJobs(courierId))[0]!
    }

    it.each([EnumCancelledBy.CUSTOMER, EnumCancelledBy.COOP])(
      'is true for a %s cancel of an order with the supplement paid without it, keeping the pay amount unchanged',
      async (cancelledBy) => {
        const dto = await answer({
          cancelledBy,
          delivery: { weatherFee: 100 },
          courierCompensations: [{ amount: 500, reason: 'CANCELLATION', splitWaitOf: null }],
          deliveryEvent: [{ messageParams: { amount: 500, weatherCents: 0 } }],
        })

        expect(dto.payWithoutWeather).toBe(true)
        expect(dto.payAmount).toBe(500)
      }
    )

    it('is false for a restaurant cancel paid with the supplement, keeping the pay amount unchanged', async () => {
      const dto = await answer({
        cancelledBy: EnumCancelledBy.RESTAURANT,
        delivery: { weatherFee: 100 },
        courierCompensations: [{ amount: 600, reason: 'CANCELLATION', splitWaitOf: null }],
        deliveryEvent: [{ messageParams: { amount: 600, weatherCents: 100 } }],
      })

      expect(dto.payWithoutWeather).toBe(false)
      expect(dto.payAmount).toBe(600)
    })

    it('is false while pay is still being recorded (payAmount null), even if the order had the supplement', async () => {
      const dto = await answer({
        cancelledBy: EnumCancelledBy.CUSTOMER,
        delivery: { weatherFee: 100 },
        courierCompensations: [],
        removalRequests: [],
        deliveryEvent: [{ messageParams: { amount: 500, weatherCents: 0 } }],
      })

      expect(dto.payAmount).toBeNull()
      expect(dto.payWithoutWeather).toBe(false)
    })

    it('is false while the pay record is missing (deliveryEvent empty), even when payAmount is written', async () => {
      const dto = await answer({
        cancelledBy: EnumCancelledBy.CUSTOMER,
        delivery: { weatherFee: 100 },
        courierCompensations: [{ amount: 500, reason: 'CANCELLATION', splitWaitOf: null }],
        deliveryEvent: [],
      })

      expect(dto.payAmount).toBe(500)
      expect(dto.payWithoutWeather).toBe(false)
    })

    it('is false for an unpaid removal (payAmount 0), even when the order had the supplement', async () => {
      const dto = await answer({
        cancelledBy: EnumCancelledBy.COOP,
        delivery: { weatherFee: 100 },
        courierCompensations: [],
        removalRequests: [{ id: 'req-unpaid-1' }],
        deliveryEvent: [{ messageParams: { amount: 0, weatherCents: 0 } }],
      })

      expect(dto.payAmount).toBe(0)
      expect(dto.payWithoutWeather).toBe(false)
    })

    it('is false for an order without the supplement (weatherFee 0)', async () => {
      const dto = await answer({
        cancelledBy: EnumCancelledBy.CUSTOMER,
        delivery: { weatherFee: 0 },
        courierCompensations: [{ amount: 500, reason: 'CANCELLATION', splitWaitOf: null }],
        deliveryEvent: [{ messageParams: { amount: 500, weatherCents: 0 } }],
      })

      expect(dto.payAmount).toBe(500)
      expect(dto.payWithoutWeather).toBe(false)
    })

    it('is true for a job the rider left after a split whose cancellation pay left out the supplement, keeping both amounts unchanged', async () => {
      const dto = await answer({
        cancelledBy: EnumCancelledBy.COOP,
        delivery: { weatherFee: 100 },
        splitRequests: [{ id: 'split-1', waitOwedAt: null }],
        courierCompensations: [
          { amount: 500, reason: 'CANCELLATION', splitWaitOf: null },
          { amount: 120, reason: 'WAITING', splitWaitOf: 'split-1' },
        ],
        deliveryEvent: [{ messageParams: { amount: 500, weatherCents: 0 } }],
      })

      expect(dto).toMatchObject({
        leftSplit: true,
        payAmount: 500,
        splitWaitPayAmount: 120,
        payWithoutWeather: true,
      })
    })

    it('is false for a left split while only the split wait is written (cancellation payAmount still null)', async () => {
      const dto = await answer({
        cancelledBy: EnumCancelledBy.COOP,
        delivery: { weatherFee: 100 },
        splitRequests: [{ id: 'split-1', waitOwedAt: null }],
        courierCompensations: [{ amount: 120, reason: 'WAITING', splitWaitOf: 'split-1' }],
        deliveryEvent: [{ messageParams: { amount: 500, weatherCents: 0 } }],
      })

      expect(dto).toMatchObject({
        leftSplit: true,
        payAmount: null,
        splitWaitPayAmount: 120,
        payWithoutWeather: false,
      })
    })
  })

  describe('recordFoodOutcome (AC-8, AC-9, decision 32.7, 32.11)', () => {
    beforeEach(() => {
      mockDeliveryRepository.findById.mockResolvedValue({
        id: deliveryId,
        courierId,
        status: EnumDeliveryStatus.CANCELED,
        cancelledAt: new Date('2026-11-01T10:00:00Z'),
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
      } as any)
      mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValue([
        {
          ...sampleCancelledRow,
          foodOutcome: EnumFoodOutcome.RETURNED,
        } as any,
      ])
    })

    it('calls settleReturnTrip only when outcome is RETURNED, never on NOT_RETURNED (Spec 0035 AC-16)', async () => {
      await service.recordFoodOutcome(deliveryId, courierId, {
        outcome: EnumFoodOutcome.RETURNED,
      })
      expect(mockDeliveryEventService.settleReturnTrip).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventService.settleReturnTrip).toHaveBeenCalledWith(deliveryId)

      mockDeliveryEventService.settleReturnTrip.mockClear()

      mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([
        {
          ...sampleCancelledRow,
          foodOutcome: EnumFoodOutcome.NOT_RETURNED,
        } as any,
      ])

      await service.recordFoodOutcome(deliveryId, courierId, {
        outcome: EnumFoodOutcome.NOT_RETURNED,
        note: 'Customer took food',
      })
      expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()
    })

    // Spec 0106: one call saves the answer and its event together.
    const unchanged = (status: EnumDeliveryStatus) => ({
      transitionSuccessful: true,
      oldStatus: status,
      newStatus: status,
    })
    const baseEvent = {
      deliveryId,
      actor: EnumEventActor.COURIER,
      source: EnumDeliveryEventSource.OPENCOURIER,
      courierId,
    }
    const savedEvent = () => mockDeliveryEventService.writeWithEvent.mock.calls[0]![3]

    it('saves RETURNED and its FOOD_RETURNED event in one call, with the plain sentence without a note (AC-1, AC-6)', async () => {
      const result = await service.recordFoodOutcome(deliveryId, courierId, {
        outcome: EnumFoodOutcome.RETURNED,
      })

      expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledTimes(1)
      expect(mockDeliveryEventService.writeWithEvent).toHaveBeenCalledWith(
        deliveryId,
        { courierId, foodOutcome: null },
        { foodOutcome: EnumFoodOutcome.RETURNED, foodOutcomeAt: expect.any(Date) },
        {
          ...baseEvent,
          type: EnumDeliveryEventType.FOOD_RETURNED,
          message: 'Food returned to the restaurant',
          messageCode: 'FOOD_RETURNED',
          messageParams: {},
        },
        unchanged(EnumDeliveryStatus.CANCELED)
      )

      expect(result.id).toBe(deliveryId)
      expect(result.foodOutcome).toBe(EnumFoodOutcome.RETURNED)
      // Spec 0094 (AC-1): the answer of the POST carries the point too.
      expect(result.pickupPoint).toStrictEqual({ latitude: 39.3622, longitude: 22.9425 })
    })

    it.each([EnumFoodOutcome.RETURNED, EnumFoodOutcome.NOT_RETURNED])(
      "keeps the rider's own words as RIDER_NOTE for %s (AC-6)",
      async (outcome) => {
        await service.recordFoodOutcome(deliveryId, courierId, { outcome, note: '  Restaurant was closed  ' })

        expect(savedEvent()).toEqual({
          ...baseEvent,
          type: `FOOD_${outcome}`,
          message: 'Restaurant was closed',
          messageCode: 'RIDER_NOTE',
          messageParams: { note: 'Restaurant was closed' },
          // Spec 0106 (AC-7): only Not returned carries a time, here the delivery's own cancelledAt.
          ...(outcome === EnumFoodOutcome.NOT_RETURNED ? { occurredAt: new Date('2026-11-01T10:00:00Z') } : {}),
        })
      }
    )

    it('leaves the status as it is, also for a cancelled delivery that has FAILED since (AC-6)', async () => {
      mockDeliveryRepository.findById.mockResolvedValue({
        id: deliveryId,
        courierId,
        status: EnumDeliveryStatus.FAILED,
        cancelledAt: new Date('2026-11-01T10:00:00Z'),
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
      } as any)

      await service.recordFoodOutcome(deliveryId, courierId, { outcome: EnumFoodOutcome.RETURNED })

      expect(mockDeliveryEventService.writeWithEvent.mock.calls[0]![4]).toEqual(unchanged(EnumDeliveryStatus.FAILED))
    })

    it('stamps the answer at the moment of the tap and takes no time from the phone (AC-7)', async () => {
      const tap = new Date('2026-11-01T11:15:00Z')
      jest.useFakeTimers().setSystemTime(tap)
      const longAgo = '2026-11-01T10:05:00Z'
      try {
        await service.recordFoodOutcome(deliveryId, courierId, {
          outcome: EnumFoodOutcome.RETURNED,
          happenedAt: longAgo,
          occurredAt: longAgo,
        } as any)
      } finally {
        jest.useRealTimers()
      }

      expect(mockDeliveryEventService.writeWithEvent.mock.calls[0]![2]).toEqual({
        foodOutcome: EnumFoodOutcome.RETURNED,
        foodOutcomeAt: tap,
      })
      // No time on the event itself: the row is stamped when it is saved, which is the tap.
      expect(savedEvent()).not.toHaveProperty('occurredAt')
    })

    // Spec 0106 (AC-7, decision 329.1): answered the next morning.
    describe('when the job ends (AC-7)', () => {
      const tap = new Date('2026-11-02T08:30:00Z')
      // The CANCELED event's time, set apart from the delivery's cancelledAt (10:00:00) so the two can't be mistaken.
      const canceledEventAt = new Date('2026-11-01T09:59:30Z')

      beforeEach(() => {
        jest.useFakeTimers().setSystemTime(tap)
      })

      afterEach(() => {
        jest.useRealTimers()
      })

      const notReturned = () =>
        service.recordFoodOutcome(deliveryId, courierId, {
          outcome: EnumFoodOutcome.NOT_RETURNED,
          note: 'Customer took food',
        })

      it("stamps a Not returned event with the CANCELED event's time, and foodOutcomeAt with the tap", async () => {
        mockDeliveryEventService.cancellationOccurredAt.mockResolvedValue(canceledEventAt)

        await notReturned()

        expect(mockDeliveryEventService.cancellationOccurredAt).toHaveBeenCalledWith(deliveryId)
        expect(savedEvent().occurredAt).toEqual(canceledEventAt)
        expect(mockDeliveryEventService.writeWithEvent.mock.calls[0]![2]).toEqual({
          foodOutcome: EnumFoodOutcome.NOT_RETURNED,
          foodOutcomeAt: tap,
        })
      })

      it('falls back to cancelledAt when the CANCELED event was never saved', async () => {
        await notReturned()

        expect(savedEvent().occurredAt).toEqual(new Date('2026-11-01T10:00:00Z'))
        expect(mockDeliveryEventService.writeWithEvent.mock.calls[0]![2]).toEqual({
          foodOutcome: EnumFoodOutcome.NOT_RETURNED,
          foodOutcomeAt: tap,
        })
      })

      it('gives a Returned event no earlier time, though the cancellation has one', async () => {
        mockDeliveryEventService.cancellationOccurredAt.mockResolvedValue(canceledEventAt)

        await service.recordFoodOutcome(deliveryId, courierId, { outcome: EnumFoodOutcome.RETURNED })

        expect(savedEvent()).not.toHaveProperty('occurredAt')
        expect(mockDeliveryEventService.writeWithEvent.mock.calls[0]![2]).toEqual({
          foodOutcome: EnumFoodOutcome.RETURNED,
          foodOutcomeAt: tap,
        })
      })

      it("writes nothing when the cancellation's time can't be read, rather than stamping a guess", async () => {
        mockDeliveryEventService.cancellationOccurredAt.mockRejectedValueOnce(new Error('read failed'))

        await expect(notReturned()).rejects.toThrow('read failed')

        expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
        expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()
      })
    })

    it('leaves a NUL and half an emoji out of the saved note (AC-9)', async () => {
      // '\uD83D' is the first half of an emoji cut at the length limit.
      await service.recordFoodOutcome(deliveryId, courierId, {
        outcome: EnumFoodOutcome.NOT_RETURNED,
        note: 'Gate\u0000 locked \uD83D',
      })

      expect(savedEvent()).toMatchObject({
        message: 'Gate locked',
        messageParams: { note: 'Gate locked' },
      })
    })

    it('treats a Not returned note with only unstorable characters as empty: 400, nothing saved (AC-9)', async () => {
      await expect(
        service.recordFoodOutcome(deliveryId, courierId, {
          outcome: EnumFoodOutcome.NOT_RETURNED,
          note: '\u0000 \uD83D',
        })
      ).rejects.toThrow(new BadRequestException('Say what happened to the food when it was not returned.'))

      expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
    })

    it('answers an error and pays nothing when the save fails; a second tap works (AC-2)', async () => {
      mockDeliveryEventService.writeWithEvent.mockRejectedValueOnce(new Error('database down'))
      const answer = () => service.recordFoodOutcome(deliveryId, courierId, { outcome: EnumFoodOutcome.RETURNED })

      await expect(answer()).rejects.toThrow('database down')
      expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()

      await expect(answer()).resolves.toMatchObject({ foodOutcome: EnumFoodOutcome.RETURNED })
      expect(mockDeliveryEventService.settleReturnTrip).toHaveBeenCalledTimes(1)
    })

    it('pays the return trip only after the answer is saved (AC-5)', async () => {
      const order: string[] = []
      mockDeliveryEventService.writeWithEvent.mockImplementation(async () => {
        await Promise.resolve()
        order.push('saved')
        return true
      })
      mockDeliveryEventService.settleReturnTrip.mockImplementation(async () => {
        order.push('paid')
      })

      await service.recordFoodOutcome(deliveryId, courierId, { outcome: EnumFoodOutcome.RETURNED })

      expect(order).toEqual(['saved', 'paid'])
    })

    it('refuses NOT_RETURNED without note (or whitespace only note) with BadRequestException (400)', async () => {
      await expect(
        service.recordFoodOutcome(deliveryId, courierId, {
          outcome: EnumFoodOutcome.NOT_RETURNED,
        })
      ).rejects.toThrow(new BadRequestException('Say what happened to the food when it was not returned.'))

      await expect(
        service.recordFoodOutcome(deliveryId, courierId, {
          outcome: EnumFoodOutcome.NOT_RETURNED,
          note: '    ',
        })
      ).rejects.toThrow(new BadRequestException('Say what happened to the food when it was not returned.'))

      expect(mockDeliveryEventService.writeWithEvent).not.toHaveBeenCalled()
    })

    it('refuses with 409 ConflictException when outcome is already recorded (conditional write returns false)', async () => {
      mockDeliveryEventService.writeWithEvent.mockResolvedValueOnce(false)

      await expect(
        service.recordFoodOutcome(deliveryId, courierId, {
          outcome: EnumFoodOutcome.RETURNED,
        })
      ).rejects.toThrow(new ConflictException('The food outcome is already recorded.'))

      // The loser of the race pays nothing.
      expect(mockDeliveryEventService.settleReturnTrip).not.toHaveBeenCalled()
    })

    it('refuses with 404 DeliveryNotFoundException when delivery does not exist or belongs to another rider', async () => {
      mockDeliveryRepository.findById.mockResolvedValueOnce(null)
      await expect(
        service.recordFoodOutcome('del-nonexistent', courierId, { outcome: EnumFoodOutcome.RETURNED })
      ).rejects.toThrow(new DeliveryNotFoundException('Delivery not found'))

      mockDeliveryRepository.findById.mockResolvedValueOnce({
        id: deliveryId,
        courierId: 'other-rider',
      } as any)
      await expect(
        service.recordFoodOutcome(deliveryId, courierId, { outcome: EnumFoodOutcome.RETURNED })
      ).rejects.toThrow(DeliveryNotFoundException)
    })

    it('refuses with 409 ConflictException when delivery is not cancelled', async () => {
      mockDeliveryRepository.findById.mockResolvedValueOnce({
        id: deliveryId,
        courierId,
        cancelledAt: null,
      } as any)

      await expect(
        service.recordFoodOutcome(deliveryId, courierId, { outcome: EnumFoodOutcome.RETURNED })
      ).rejects.toThrow(new ConflictException('This job is not cancelled.'))
    })

    it('refuses with 409 ConflictException when delivery was cancelled before pickup', async () => {
      mockDeliveryRepository.findById.mockResolvedValueOnce({
        id: deliveryId,
        courierId,
        cancelledAt: new Date(),
        cancelledFromStatus: EnumDeliveryStatus.ACCEPTED,
      } as any)

      await expect(
        service.recordFoodOutcome(deliveryId, courierId, { outcome: EnumFoodOutcome.RETURNED })
      ).rejects.toThrow(new ConflictException('Nothing to return: this job was cancelled before pickup.'))
    })

    it('answers the job row (built with toDto) rather than 404 for a job cancelled more than 24 h ago (row 32 review)', async () => {
      const cancelled30HoursAgo = new Date(Date.now() - 30 * 3600 * 1000)
      const oldDelivery = {
        id: 'del-old-cancelled',
        courierId,
        status: EnumDeliveryStatus.CANCELED,
        cancelledAt: cancelled30HoursAgo,
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
        cancelledBy: EnumCancelledBy.CUSTOMER,
        foodOutcome: null,
      }
      mockDeliveryRepository.findById.mockResolvedValueOnce(oldDelivery as any)
      const oldCancelledRow = {
        ...sampleCancelledRow,
        id: 'del-old-cancelled',
        cancelledAt: cancelled30HoursAgo,
        foodOutcome: EnumFoodOutcome.RETURNED,
      }
      mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([oldCancelledRow as any])

      const result = await service.recordFoodOutcome('del-old-cancelled', courierId, {
        outcome: EnumFoodOutcome.RETURNED,
      })

      // Verified findCancelledJobsForCourier was queried with new Date(0) (not 24h window) and deliveryId (spec 0015, agy review)
      expect(mockDeliveryRepository.findCancelledJobsForCourier).toHaveBeenCalledWith(
        courierId,
        new Date(0),
        DELIVERY_ONGOING_STATUSES,
        'del-old-cancelled'
      )
      expect(result.id).toBe('del-old-cancelled')
      expect(result.foodOutcome).toBe(EnumFoodOutcome.RETURNED)
    })

    it("still answers 404 DeliveryNotFoundException when delivery row is not this rider's in findCancelledJobsForCourier", async () => {
      mockDeliveryRepository.findById.mockResolvedValueOnce({
        id: deliveryId,
        courierId,
        cancelledAt: new Date(Date.now() - 30 * 3600 * 1000),
        cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
      } as any)
      mockDeliveryRepository.findCancelledJobsForCourier.mockResolvedValueOnce([]) // not found for this courier

      await expect(
        service.recordFoodOutcome(deliveryId, courierId, { outcome: EnumFoodOutcome.RETURNED })
      ).rejects.toThrow(DeliveryNotFoundException)

      expect(mockDeliveryRepository.findCancelledJobsForCourier).toHaveBeenCalledWith(
        courierId,
        new Date(0),
        DELIVERY_ONGOING_STATUSES,
        deliveryId
      )
    })
  })

  describe('FoodOutcomeCourierInput ValidationPipe checks', () => {
    const pipe = new ValidationPipe({
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    })

    it('validates valid RETURNED without note', async () => {
      const result = (await pipe.transform(
        { outcome: 'RETURNED' },
        { type: 'body', metatype: FoodOutcomeCourierInput }
      )) as FoodOutcomeCourierInput

      expect(result.outcome).toBe(EnumFoodOutcome.RETURNED)
      expect(result.note).toBeUndefined()
    })

    it('validates valid NOT_RETURNED with string note up to 500 characters', async () => {
      const validNote = 'A'.repeat(500)
      const result = (await pipe.transform(
        { outcome: 'NOT_RETURNED', note: validNote },
        { type: 'body', metatype: FoodOutcomeCourierInput }
      )) as FoodOutcomeCourierInput

      expect(result.outcome).toBe(EnumFoodOutcome.NOT_RETURNED)
      expect(result.note).toBe(validNote)
    })

    it('refuses note exceeding 500 characters with 400 BadRequestException', async () => {
      const tooLongNote = 'A'.repeat(501)
      await expect(
        pipe.transform(
          { outcome: 'NOT_RETURNED', note: tooLongNote },
          { type: 'body', metatype: FoodOutcomeCourierInput }
        )
      ).rejects.toThrow(BadRequestException)
    })

    it('refuses non-string note (@RefuseIfNotSentAsString) with 400 BadRequestException', async () => {
      for (const nonString of [123, true, [], {}]) {
        await expect(
          pipe.transform(
            { outcome: 'NOT_RETURNED', note: nonString },
            { type: 'body', metatype: FoodOutcomeCourierInput }
          )
        ).rejects.toThrow(BadRequestException)
      }
    })

    it('refuses invalid outcome with 400 BadRequestException', async () => {
      await expect(
        pipe.transform({ outcome: 'INVALID_OUTCOME' }, { type: 'body', metatype: FoodOutcomeCourierInput })
      ).rejects.toThrow(BadRequestException)
    })
  })
})
