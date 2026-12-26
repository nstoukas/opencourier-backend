import { BadRequestException, INestApplication, ValidationPipe } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import request from 'supertest'
import { DeliveryCreatePartnerInput } from './delivery-create.partner.input'
import { DeliveryPartnerRestApiController } from '../delivery.partner.rest-api.controller'
import { DeliveryPartnerRestApiService } from '../delivery.partner.rest-api.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { EnumDeliverableAction } from '@prisma/types'
import { ORDER_TOTAL_CENTS_CEILING, TIP_CENTS_CEILING } from 'src/domains/delivery/partner-edit'

describe('DeliveryCreatePartnerInput and partner create (Spec 0016 AC-2)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  })

  const validAddress = {
    street: 'Iasonos 10',
    city: 'Volos',
    state: 'Thessaly',
    country: 'GR',
    zipCode: '38221',
  }

  const validBody = {
    quoteId: 'quote-1',
    pickupName: 'Taverna Nosh',
    pickupBusinessName: 'Taverna Nosh OE',
    pickupPhoneNumber: '+302421012345',
    pickupNotes: 'Kitchen entrance',
    pickupLatitude: 39.362,
    pickupLongitude: 22.945,
    pickupAddress: validAddress,
    dropoffName: 'Nikos Dimas',
    dropoffBusinessName: '',
    dropoffPhoneNumber: '+306912345678',
    dropoffLatitude: 39.365,
    dropoffLongitude: 22.948,
    dropoffAddress: validAddress,
    dropoffNotes: 'Floor: 3 · Doorbell: Dimas · Ring twice',
    dropoffSellerNotes: 'Ring twice',
    dropoffFloor: '3',
    dropoffDoorbell: 'Dimas',
    orderItems: [],
    deliverableAction: EnumDeliverableAction.MEET_AT_DOOR,
    orderReference: 'ORD-123',
    orderTotalValue: 1200,
    tip: 0,
    requiresDropoffSignature: false,
    requiresId: false,
  }

  describe('DeliveryCreatePartnerInput class-validator validation', () => {
    it('accepts valid dropoffFloor (<= 20 chars) and dropoffDoorbell (<= 60 chars)', async () => {
      const result = (await pipe.transform(
        {
          ...validBody,
          dropoffFloor: 'A'.repeat(20),
          dropoffDoorbell: 'B'.repeat(60),
        },
        { type: 'body', metatype: DeliveryCreatePartnerInput }
      )) as DeliveryCreatePartnerInput

      expect(result.dropoffFloor).toBe('A'.repeat(20))
      expect(result.dropoffDoorbell).toBe('B'.repeat(60))
    })

    // A restaurant tip is added to rider pay, so it can never be negative: 0 and positive accepted.
    it.each([0, 250])('accepts tip of %d (0 or positive)', async (tip) => {
      const result = (await pipe.transform(
        { ...validBody, tip },
        { type: 'body', metatype: DeliveryCreatePartnerInput }
      )) as DeliveryCreatePartnerInput

      expect(result.tip).toBe(tip)
    })

    // Refuses negative values (-1 and -1000) with 400 BadRequestException.
    it.each([-1, -1000])('refuses negative tip of %d with 400 BadRequestException', async (tip) => {
      await expect(
        pipe.transform({ ...validBody, tip }, { type: 'body', metatype: DeliveryCreatePartnerInput })
      ).rejects.toThrow(BadRequestException)
    })

    // Row 171: the create route's tip is whole cents sent as a number, with ceiling (decision 171.1)
    describe('Row 171: tip whole cents sent as a number and ceiling', () => {
      it('accepts tip of 0', async () => {
        const result = (await pipe.transform(
          { ...validBody, tip: 0 },
          { type: 'body', metatype: DeliveryCreatePartnerInput }
        )) as DeliveryCreatePartnerInput
        expect(result.tip).toBe(0)
      })

      it('accepts tip of 250', async () => {
        const result = (await pipe.transform(
          { ...validBody, tip: 250 },
          { type: 'body', metatype: DeliveryCreatePartnerInput }
        )) as DeliveryCreatePartnerInput
        expect(result.tip).toBe(250)
      })

      it('accepts tip equal to TIP_CENTS_CEILING (2147483647)', async () => {
        const result = (await pipe.transform(
          { ...validBody, tip: TIP_CENTS_CEILING },
          { type: 'body', metatype: DeliveryCreatePartnerInput }
        )) as DeliveryCreatePartnerInput
        expect(result.tip).toBe(TIP_CENTS_CEILING)
      })

      it('refuses empty string "" for tip with 400 BadRequestException (@RefuseIfNotSentAsNumber)', async () => {
        await expect(
          pipe.transform({ ...validBody, tip: '' }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses boolean false for tip with 400 BadRequestException (@RefuseIfNotSentAsNumber)', async () => {
        await expect(
          pipe.transform({ ...validBody, tip: false }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses boolean true for tip with 400 BadRequestException (@RefuseIfNotSentAsNumber)', async () => {
        await expect(
          pipe.transform({ ...validBody, tip: true }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses numeric string "250" for tip with 400 BadRequestException (@RefuseIfNotSentAsNumber)', async () => {
        await expect(
          pipe.transform({ ...validBody, tip: '250' }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses fractional number 2.5 for tip with 400 BadRequestException (@IsInt)', async () => {
        await expect(
          pipe.transform({ ...validBody, tip: 2.5 }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses negative tip -1 with 400 BadRequestException (@Min)', async () => {
        await expect(
          pipe.transform({ ...validBody, tip: -1 }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses tip above TIP_CENTS_CEILING (2147483648) with 400 BadRequestException (@Max)', async () => {
        await expect(
          pipe.transform({ ...validBody, tip: 2147483648 }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses tip: null with 400 BadRequestException', async () => {
        await expect(
          pipe.transform({ ...validBody, tip: null }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses body with tip key omitted with 400 BadRequestException', async () => {
        const { tip, ...withoutTip } = validBody
        await expect(
          pipe.transform(withoutTip, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })
    })

    // Row 177: the create route's order total is whole cents sent as a number, with ceiling (decisions 177.1, 177.2, 177.3)
    describe('Row 177: orderTotalValue whole cents sent as a number and ceiling', () => {
      it('accepts orderTotalValue of 0', async () => {
        const result = (await pipe.transform(
          { ...validBody, orderTotalValue: 0 },
          { type: 'body', metatype: DeliveryCreatePartnerInput }
        )) as DeliveryCreatePartnerInput
        expect(result.orderTotalValue).toBe(0)
      })

      it('accepts orderTotalValue of 1250', async () => {
        const result = (await pipe.transform(
          { ...validBody, orderTotalValue: 1250 },
          { type: 'body', metatype: DeliveryCreatePartnerInput }
        )) as DeliveryCreatePartnerInput
        expect(result.orderTotalValue).toBe(1250)
      })

      it('accepts orderTotalValue equal to ORDER_TOTAL_CENTS_CEILING (2147483647)', async () => {
        const result = (await pipe.transform(
          { ...validBody, orderTotalValue: ORDER_TOTAL_CENTS_CEILING },
          { type: 'body', metatype: DeliveryCreatePartnerInput }
        )) as DeliveryCreatePartnerInput
        expect(result.orderTotalValue).toBe(ORDER_TOTAL_CENTS_CEILING)
      })

      it('refuses empty string "" for orderTotalValue with 400 BadRequestException (@RefuseIfNotSentAsNumber)', async () => {
        await expect(
          pipe.transform({ ...validBody, orderTotalValue: '' }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses boolean false for orderTotalValue with 400 BadRequestException (@RefuseIfNotSentAsNumber)', async () => {
        await expect(
          pipe.transform({ ...validBody, orderTotalValue: false }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses boolean true for orderTotalValue with 400 BadRequestException (@RefuseIfNotSentAsNumber)', async () => {
        await expect(
          pipe.transform({ ...validBody, orderTotalValue: true }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses numeric string "1250" for orderTotalValue with 400 BadRequestException (@RefuseIfNotSentAsNumber)', async () => {
        await expect(
          pipe.transform({ ...validBody, orderTotalValue: '1250' }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses fractional number 12.5 for orderTotalValue with 400 BadRequestException (@IsInt)', async () => {
        await expect(
          pipe.transform({ ...validBody, orderTotalValue: 12.5 }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses negative orderTotalValue -1 with 400 BadRequestException (@Min)', async () => {
        await expect(
          pipe.transform({ ...validBody, orderTotalValue: -1 }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses orderTotalValue above ORDER_TOTAL_CENTS_CEILING (2147483648) with 400 BadRequestException (@Max)', async () => {
        await expect(
          pipe.transform({ ...validBody, orderTotalValue: 2147483648 }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses orderTotalValue: null with 400 BadRequestException', async () => {
        await expect(
          pipe.transform({ ...validBody, orderTotalValue: null }, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('refuses body with orderTotalValue key omitted with 400 BadRequestException', async () => {
        const { orderTotalValue, ...withoutOrderTotal } = validBody
        await expect(
          pipe.transform(withoutOrderTotal, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })

      it('with nothing written: a refused total never becomes a DTO (pipe rejects with BadRequestException)', async () => {
        const invalidBody = { ...validBody, orderTotalValue: '1250' }
        await expect(
          pipe.transform(invalidBody, { type: 'body', metatype: DeliveryCreatePartnerInput })
        ).rejects.toThrow(BadRequestException)
      })
    })

    it('accepts omitted, undefined or null dropoffFloor and dropoffDoorbell', async () => {
      const { dropoffFloor, dropoffDoorbell, ...withoutFields } = validBody
      const omittedResult = (await pipe.transform(withoutFields, {
        type: 'body',
        metatype: DeliveryCreatePartnerInput,
      })) as DeliveryCreatePartnerInput
      expect(omittedResult.dropoffFloor).toBeUndefined()
      expect(omittedResult.dropoffDoorbell).toBeUndefined()

      const nullResult = (await pipe.transform(
        { ...validBody, dropoffFloor: null, dropoffDoorbell: null },
        { type: 'body', metatype: DeliveryCreatePartnerInput }
      )) as DeliveryCreatePartnerInput
      expect(nullResult.dropoffFloor).toBeNull()
      expect(nullResult.dropoffDoorbell).toBeNull()
    })

    it('refuses dropoffFloor longer than 20 characters with 400 BadRequestException', async () => {
      await expect(
        pipe.transform(
          { ...validBody, dropoffFloor: '123456789012345678901' }, // 21 chars
          { type: 'body', metatype: DeliveryCreatePartnerInput }
        )
      ).rejects.toThrow(BadRequestException)
    })

    it('refuses dropoffDoorbell longer than 60 characters with 400 BadRequestException', async () => {
      await expect(
        pipe.transform(
          { ...validBody, dropoffDoorbell: 'A'.repeat(61) }, // 61 chars
          { type: 'body', metatype: DeliveryCreatePartnerInput }
        )
      ).rejects.toThrow(BadRequestException)
    })

    it('refuses non-string dropoffFloor or dropoffDoorbell with 400 BadRequestException', async () => {
      await expect(
        pipe.transform({ ...validBody, dropoffFloor: 123 }, { type: 'body', metatype: DeliveryCreatePartnerInput })
      ).rejects.toThrow(BadRequestException)

      await expect(
        pipe.transform(
          { ...validBody, dropoffDoorbell: { name: 'Papadopoulou' } },
          { type: 'body', metatype: DeliveryCreatePartnerInput }
        )
      ).rejects.toThrow(BadRequestException)
    })

    // Row 199: pickupNotes, dropoffNotes and orderReference must arrive as JSON text (@RefuseIfNotSentAsString).
    // Without it, the global ValidationPipe turns a JSON number like 5 into "5" before @IsString() runs.
    describe('Row 199: pickupNotes, dropoffNotes and orderReference must be sent as text', () => {
      const TEXT_FIELDS = ['pickupNotes', 'dropoffNotes', 'orderReference'] as const

      // Runs the body through the same global ValidationPipe settings main.ts uses.
      const transform = (body: unknown) =>
        pipe.transform(body, {
          type: 'body',
          metatype: DeliveryCreatePartnerInput,
        }) as Promise<DeliveryCreatePartnerInput>

      // Collects every error message from a 400 BadRequestException so we can assert it names the field.
      const messagesOf = async (promise: Promise<unknown>): Promise<string[]> => {
        try {
          await promise
        } catch (error) {
          expect(error).toBeInstanceOf(BadRequestException)
          const response = (error as BadRequestException).getResponse() as { message?: string | string[] } | string
          const message = typeof response === 'string' ? response : response.message
          return Array.isArray(message) ? message : [String(message)]
        }
        throw new Error('expected a 400, but the body was accepted')
      }

      it('accepts the base body as it is (so every refusal below comes from the tested field alone)', async () => {
        await expect(transform(validBody)).resolves.toBeInstanceOf(DeliveryCreatePartnerInput)
      })

      describe('accepted text is unchanged', () => {
        it.each(TEXT_FIELDS)('accepts plain text (including digits as text) for %s unchanged', async (field) => {
          const result = await transform({ ...validBody, [field]: '5' })

          expect(result).toBeInstanceOf(DeliveryCreatePartnerInput)
          expect(result[field]).toBe('5')
        })

        it.each(TEXT_FIELDS)('accepts empty text "" for %s unchanged', async (field) => {
          const result = await transform({ ...validBody, [field]: '' })

          expect(result).toBeInstanceOf(DeliveryCreatePartnerInput)
          expect(result[field]).toBe('')
        })
      })

      describe('refused non-text values answer 400 naming the field', () => {
        it.each(TEXT_FIELDS)('refuses a JSON number (5 and 0) for %s with 400 naming the field', async (field) => {
          for (const badValue of [5, 0]) {
            const messages = await messagesOf(transform({ ...validBody, [field]: badValue }))
            expect(messages).toContain(`${field} must be sent as text`)
          }
        })

        it.each(TEXT_FIELDS)(
          'refuses a JSON boolean (true and false) for %s with 400 naming the field',
          async (field) => {
            for (const badValue of [true, false]) {
              const messages = await messagesOf(transform({ ...validBody, [field]: badValue }))
              expect(messages).toContain(`${field} must be sent as text`)
            }
          }
        )

        it.each(TEXT_FIELDS)('refuses a JSON object or array for %s with 400 naming the field', async (field) => {
          for (const badValue of [{ note: 'ring twice' }, ['ring twice']]) {
            const messages = await messagesOf(transform({ ...validBody, [field]: badValue }))
            expect(messages).toContain(`${field} must be sent as text`)
          }
        })

        it.each(TEXT_FIELDS)('refuses null for %s with 400 naming the field', async (field) => {
          const messages = await messagesOf(transform({ ...validBody, [field]: null }))
          expect(messages).toContain(`${field} must be sent as text`)
        })

        it.each(TEXT_FIELDS)('refuses omitted %s with 400 naming the field', async (field) => {
          const body = { ...validBody }
          delete (body as Record<string, unknown>)[field]

          const messages = await messagesOf(transform(body))
          expect(messages.some((message) => message.includes(field))).toBe(true)
        })
      })
    })
  })

  describe('DeliveryPartnerRestApiService.create trimming and null storage', () => {
    let service: DeliveryPartnerRestApiService
    let mockDeliveryDomainService: any
    let mockDeliveryQuoteDomainService: any
    let mockLocationDomainService: any
    let mockPartnerDomainService: any
    let mockCourierDomainService: any
    let mockQuoteToDeliveryConversionService: any
    let mockDispatchStopRepository: any

    const partnerId = 'partner-1'
    const quotePickupLocation = { id: 'loc-pickup-1', latitude: 39.362, longitude: 22.945 }
    const quoteDropoffLocation = { id: 'loc-dropoff-1', latitude: 39.365, longitude: 22.948 }

    beforeEach(() => {
      // Row 173: compute quote expiry relative to each test's clock so a slow suite run cannot expire it.
      const futureDate = new Date(Date.now() + 60000)
      mockPartnerDomainService = {
        getById: jest.fn().mockResolvedValue(new PartnerEntity({ id: partnerId } as any)),
      }
      mockDispatchStopRepository = {
        findOn: jest.fn().mockResolvedValue(null),
      }
      mockDeliveryQuoteDomainService = {
        getByIdOrThrow: jest.fn().mockResolvedValue({
          id: 'quote-1',
          expiresAt: futureDate,
          pickupLocationId: quotePickupLocation.id,
          dropoffLocationId: quoteDropoffLocation.id,
          currency: 'EUR',
          quote: 500,
          dropoffEta: futureDate,
        }),
      }
      mockDeliveryDomainService = {
        getByDeliveryQuoteId: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'del-new' }),
      }
      mockLocationDomainService = {
        getByIds: jest.fn().mockResolvedValue([quotePickupLocation, quoteDropoffLocation]),
        findOrCreate: jest.fn().mockImplementation(async (loc) => ({ id: `loc-${loc.latitude}`, ...loc })),
      }
      mockQuoteToDeliveryConversionService = {
        isValidDeliveryLocationDrift: jest.fn().mockResolvedValue(true),
      }
      mockCourierDomainService = {}

      service = new DeliveryPartnerRestApiService(
        mockDeliveryQuoteDomainService,
        mockDeliveryDomainService,
        mockPartnerDomainService,
        mockLocationDomainService,
        mockCourierDomainService as any,
        mockQuoteToDeliveryConversionService,
        mockDispatchStopRepository,
        // Spec 0017: the history period (30 days), added by hand so the suite compiles.
        { instanceConfig: { getRestaurantHistoryDays: async () => 30 } } as any,
        {} as any,
        {} as any
      )
    })

    it('trims dropoffFloor and dropoffDoorbell, and passes them to delivery create', async () => {
      const input: any = {
        ...validBody,
        dropoffFloor: '  3rd floor  ',
        dropoffDoorbell: '  Papadopoulou  ',
      }

      await service.create(partnerId, input)

      expect(mockDeliveryDomainService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          dropoffFloor: '3rd floor',
          dropoffDoorbell: 'Papadopoulou',
        })
      )
    })

    it('stores empty or whitespace-only dropoffFloor and dropoffDoorbell as null', async () => {
      const input: any = {
        ...validBody,
        dropoffFloor: '   ',
        dropoffDoorbell: '',
      }

      await service.create(partnerId, input)

      expect(mockDeliveryDomainService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          dropoffFloor: null,
          dropoffDoorbell: null,
        })
      )
    })

    it('stores undefined or null dropoffFloor and dropoffDoorbell as null', async () => {
      const input: any = {
        ...validBody,
        dropoffFloor: undefined,
        dropoffDoorbell: null,
      }

      await service.create(partnerId, input)

      expect(mockDeliveryDomainService.create).toHaveBeenCalledWith(
        expect.objectContaining({
          dropoffFloor: null,
          dropoffDoorbell: null,
        })
      )
    })

    // Row 177: Nest runs the pipe before the handler, so a body the pipe refuses never becomes
    // an input and the handler has nothing to pass on. This checks the pipe's half of that.
    it('the pipe refuses an empty order total before any DTO exists, so the handler has nothing to pass on', async () => {
      await expect(
        pipe.transform({ ...validBody, orderTotalValue: '' }, { type: 'body', metatype: DeliveryCreatePartnerInput })
      ).rejects.toBeInstanceOf(BadRequestException)
    })
  })

  // Row 199 route-level check: runs the real controller behind Nest's global ValidationPipe so we prove
  // a refused body answers 400 naming the field and never calls the service (creates nothing).
  describe('Row 199 route level: POST /api/partner/v1/deliveries', () => {
    const TEXT_FIELDS = ['pickupNotes', 'dropoffNotes', 'orderReference'] as const

    let app: INestApplication
    let mockService: { create: jest.Mock }

    beforeAll(async () => {
      mockService = {
        create: jest.fn(),
      }

      // Test.createTestingModule builds a tiny Nest app with only this controller and mocked services.
      const moduleRef = await Test.createTestingModule({
        controllers: [DeliveryPartnerRestApiController],
        providers: [
          { provide: DeliveryPartnerRestApiService, useValue: mockService },
          { provide: DeliveryEventService, useValue: {} },
          { provide: SplitRequestRepository, useValue: {} },
          { provide: DeliveryEventRepository, useValue: { findPickedUpIds: async () => new Set() } },
          { provide: DeliveryQuoteRepository, useValue: { findWeatherFeesForRestaurant: async () => new Map() } },
          {
            provide: PartnerChargeRepository,
            useValue: { findCancellationChargesForPartner: jest.fn().mockResolvedValue(new Map()) },
          },
        ],
      }).compile()

      app = moduleRef.createNestApplication()
      // @CurrentUserPartner() reads req.currentPartner, which auth middleware sets in production.
      app.use((req: any, _res: any, next: () => void) => {
        req.currentPartner = { id: 'partner-1' }
        next()
      })
      // Same global ValidationPipe options as src/main.ts.
      app.useGlobalPipes(
        new ValidationPipe({
          transform: true,
          transformOptions: { enableImplicitConversion: true },
        })
      )
      await app.init()
    })

    beforeEach(() => {
      mockService.create.mockReset()
      mockService.create.mockResolvedValue({
        id: 'del-199',
        deliveryQuoteId: 'quote-1',
        createdAt: new Date('2026-12-03T10:00:00.000Z'),
      })
    })

    afterAll(async () => {
      await app?.close()
    })

    it('accepts valid text for pickupNotes, dropoffNotes and orderReference and passes them unchanged to service.create', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/partner/v1/deliveries')
        .send({
          ...validBody,
          pickupNotes: 'Side door 5',
          dropoffNotes: 'Ring twice',
          orderReference: '5001',
        })
        .expect(201)

      expect(res.body.id).toBe('del-199')
      expect(mockService.create).toHaveBeenCalledTimes(1)
      const [partnerId, input] = mockService.create.mock.calls[0]
      expect(partnerId).toBe('partner-1')
      expect(input).toBeInstanceOf(DeliveryCreatePartnerInput)
      expect(input.pickupNotes).toBe('Side door 5')
      expect(input.dropoffNotes).toBe('Ring twice')
      expect(input.orderReference).toBe('5001')
    })

    it.each(TEXT_FIELDS)(
      'answers 400 naming %s and creates nothing (never calls service.create) when sent as a number, boolean, object, array or null',
      async (field) => {
        for (const badValue of [5, 0, true, false, { text: 'bad' }, ['bad'], null]) {
          mockService.create.mockClear()

          const res = await request(app.getHttpServer())
            .post('/api/partner/v1/deliveries')
            .send({ ...validBody, [field]: badValue })
            .expect(400)

          const message = Array.isArray(res.body.message) ? res.body.message.join(' ') : String(res.body.message)
          expect(message).toContain(`${field} must be sent as text`)
          expect(mockService.create).not.toHaveBeenCalled()
        }
      }
    )
  })
})
