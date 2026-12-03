import { BadRequestException, INestApplication, ValidationPipe } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { EnumCountryCode, EnumDeliverableAction, EnumUndeliverableAction } from '@prisma/types'
import request from 'supertest'
import { ORDER_TOTAL_CENTS_CEILING } from 'src/domains/delivery/partner-edit'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { TestingAdminRestApiController } from '../testing.admin.rest-api.controller'
import { TestingAdminRestApiService } from '../testing.admin.rest-api.service'
import { TestDeliveryCreateAdminInput } from './test-delivery-create.admin.input'

// Row 197: POST admin testing create-test-delivery's orderTotalValue must be whole cents sent as a JSON
// number within [0, ORDER_TOTAL_CENTS_CEILING], matching the partner routes from row 177.
describe('TestDeliveryCreateAdminInput orderTotalValue validation (Row 197)', () => {
  // Same global ValidationPipe options as src/main.ts (enableImplicitConversion would turn "" into 0 without the decorator).
  const pipe = new ValidationPipe({
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  })

  const validAddress = {
    streetAddress: 'Iasonos 10',
    city: 'Volos',
    state: 'Thessaly',
    zipCode: '38221',
    countryCode: EnumCountryCode.GR,
  }

  const validVerification = {
    signature: false,
    signatureRequirement: {
      enabled: false,
      collectSignerName: false,
      collectSignerRelationship: false,
    },
    barcodes: [],
    identification: {
      minAge: 18,
      noSobrietyCheck: true,
    },
    picture: false,
  }

  const validBody = {
    partnerId: 'partner-1',
    pickupName: 'Taverna Nosh',
    pickupAddress: validAddress,
    pickupPhoneNumber: '+302421012345',
    dropoffName: 'Nikos Dimas',
    dropoffAddress: validAddress,
    dropoffPhoneNumber: '+306912345678',
    pickupBusinessName: 'Taverna Nosh OE',
    pickupLatitude: 39.362,
    pickupLongitude: 22.945,
    pickupNotes: 'Kitchen entrance',
    pickupVerification: validVerification,
    dropoffBusinessName: '',
    dropoffLatitude: 39.365,
    dropoffLongitude: 22.948,
    deliverableAction: EnumDeliverableAction.MEET_AT_DOOR,
    undeliverableAction: EnumUndeliverableAction.LEAVE_AT_DOOR,
    orderReference: 'ORD-197',
    orderTotalValue: 1250,
    pickupReadyAt: '2026-12-03T12:00:00.000Z',
    pickupDeadlineAt: '2026-12-03T12:30:00.000Z',
    dropoffReadyAt: '2026-12-03T12:15:00.000Z',
    dropoffDeadlineAt: '2026-12-03T13:00:00.000Z',
  }

  const transform = (body: unknown) =>
    pipe.transform(body, {
      type: 'body',
      metatype: TestDeliveryCreateAdminInput,
    }) as Promise<TestDeliveryCreateAdminInput>

  // Collects every error message from a 400 BadRequestException so we can confirm the refusal is about orderTotalValue.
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

  const expectOnlyOrderTotalValueNamed = (messages: string[]) => {
    expect(messages.length).toBeGreaterThan(0)
    for (const message of messages) {
      expect(message).toMatch(/orderTotalValue/)
    }
  }

  describe('accepted whole-cent JSON numbers', () => {
    it('accepts orderTotalValue of 0 (lower boundary)', async () => {
      const result = await transform({ ...validBody, orderTotalValue: 0 })

      expect(result).toBeInstanceOf(TestDeliveryCreateAdminInput)
      expect(result.orderTotalValue).toBe(0)
    })

    it('accepts a typical whole-cent orderTotalValue of 1250', async () => {
      const result = await transform({ ...validBody, orderTotalValue: 1250 })

      expect(result).toBeInstanceOf(TestDeliveryCreateAdminInput)
      expect(result.orderTotalValue).toBe(1250)
    })

    it('accepts orderTotalValue equal to ORDER_TOTAL_CENTS_CEILING (2147483647)', async () => {
      const result = await transform({ ...validBody, orderTotalValue: ORDER_TOTAL_CENTS_CEILING })

      expect(result).toBeInstanceOf(TestDeliveryCreateAdminInput)
      expect(result.orderTotalValue).toBe(ORDER_TOTAL_CENTS_CEILING)
    })
  })

  describe('refused non-number values (@RefuseIfNotSentAsNumber)', () => {
    it('refuses empty string "" with 400 naming orderTotalValue', async () => {
      const messages = await messagesOf(transform({ ...validBody, orderTotalValue: '' }))
      expectOnlyOrderTotalValueNamed(messages)
    })

    it('refuses whitespace-only string "   " with 400 naming orderTotalValue', async () => {
      const messages = await messagesOf(transform({ ...validBody, orderTotalValue: '   ' }))
      expectOnlyOrderTotalValueNamed(messages)
    })

    it('refuses numeric string "1250" with 400 naming orderTotalValue', async () => {
      const messages = await messagesOf(transform({ ...validBody, orderTotalValue: '1250' }))
      expectOnlyOrderTotalValueNamed(messages)
    })

    it('refuses non-numeric string "abc" with 400 naming orderTotalValue', async () => {
      const messages = await messagesOf(transform({ ...validBody, orderTotalValue: 'abc' }))
      expectOnlyOrderTotalValueNamed(messages)
    })

    it('refuses boolean true with 400 naming orderTotalValue', async () => {
      const messages = await messagesOf(transform({ ...validBody, orderTotalValue: true }))
      expectOnlyOrderTotalValueNamed(messages)
    })

    it('refuses boolean false with 400 naming orderTotalValue', async () => {
      const messages = await messagesOf(transform({ ...validBody, orderTotalValue: false }))
      expectOnlyOrderTotalValueNamed(messages)
    })

    it('refuses an array [] and object {} with 400 naming orderTotalValue', async () => {
      for (const badValue of [[], {}]) {
        const messages = await messagesOf(transform({ ...validBody, orderTotalValue: badValue }))
        expectOnlyOrderTotalValueNamed(messages)
      }
    })
  })

  describe('refused out-of-range and non-integer numbers (@IsInt, @Min, @Max)', () => {
    it('refuses fractional number 12.5 with 400 naming orderTotalValue (@IsInt)', async () => {
      const messages = await messagesOf(transform({ ...validBody, orderTotalValue: 12.5 }))
      expectOnlyOrderTotalValueNamed(messages)
    })

    it('refuses negative number -1 with 400 naming orderTotalValue (@Min(0))', async () => {
      const messages = await messagesOf(transform({ ...validBody, orderTotalValue: -1 }))
      expectOnlyOrderTotalValueNamed(messages)
    })

    it('refuses ORDER_TOTAL_CENTS_CEILING + 1 (2147483648) with 400 naming orderTotalValue (@Max)', async () => {
      const messages = await messagesOf(transform({ ...validBody, orderTotalValue: ORDER_TOTAL_CENTS_CEILING + 1 }))
      expectOnlyOrderTotalValueNamed(messages)
    })
  })

  describe('refused null and omitted orderTotalValue (required field)', () => {
    it('refuses null with 400 naming orderTotalValue', async () => {
      const messages = await messagesOf(transform({ ...validBody, orderTotalValue: null }))
      expectOnlyOrderTotalValueNamed(messages)
    })

    it('refuses omitted orderTotalValue with 400 naming orderTotalValue', async () => {
      const { orderTotalValue, ...withoutOrderTotal } = validBody
      const messages = await messagesOf(transform(withoutOrderTotal))
      expectOnlyOrderTotalValueNamed(messages)
    })
  })

  // Row 199: pickupNotes and orderReference must arrive as JSON text (@RefuseIfNotSentAsString).
  // Without it, the global ValidationPipe turns a JSON number like 5 into "5" before @IsString() runs.
  describe('Row 199: pickupNotes and orderReference must be sent as text', () => {
    const TEXT_FIELDS = ['pickupNotes', 'orderReference'] as const

    it('accepts the base body as it is (so every refusal below comes from the tested field alone)', async () => {
      await expect(transform(validBody)).resolves.toBeInstanceOf(TestDeliveryCreateAdminInput)
    })

    describe('accepted text is unchanged', () => {
      it.each(TEXT_FIELDS)('accepts plain text (including digits as text) for %s unchanged', async (field) => {
        const result = await transform({ ...validBody, [field]: '5' })

        expect(result).toBeInstanceOf(TestDeliveryCreateAdminInput)
        expect(result[field]).toBe('5')
      })

      it.each(TEXT_FIELDS)('accepts empty text "" for %s unchanged', async (field) => {
        const result = await transform({ ...validBody, [field]: '' })

        expect(result).toBeInstanceOf(TestDeliveryCreateAdminInput)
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

  // Route-level check: runs the real controller behind Nest's global ValidationPipe so we prove
  // a refused total answers 400 and never calls the service.
  describe('route level: POST /api/admin/v1/testing/create-test-delivery', () => {
    let app: INestApplication
    let mockService: { createTestQuoteAndDelivery: jest.Mock }

    beforeAll(async () => {
      mockService = {
        createTestQuoteAndDelivery: jest.fn(),
      }

      // Test.createTestingModule builds a tiny Nest app with only this controller and mocked services.
      const moduleRef = await Test.createTestingModule({
        controllers: [TestingAdminRestApiController],
        providers: [
          { provide: TestingAdminRestApiService, useValue: mockService },
          { provide: DeliveryEventService, useValue: {} },
        ],
      }).compile()

      app = moduleRef.createNestApplication()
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
      mockService.createTestQuoteAndDelivery.mockReset()
      mockService.createTestQuoteAndDelivery.mockResolvedValue({ id: 'del-test-1' })
    })

    afterAll(async () => {
      await app.close()
    })

    it.each([0, 1250, ORDER_TOTAL_CENTS_CEILING])(
      'accepts orderTotalValue %d over HTTP and passes it to createTestQuoteAndDelivery',
      async (orderTotalValue) => {
        const res = await request(app.getHttpServer())
          .post('/api/admin/v1/testing/create-test-delivery')
          .send({ ...validBody, orderTotalValue })
          .expect(201)

        expect(res.body.id).toBe('del-test-1')
        expect(mockService.createTestQuoteAndDelivery).toHaveBeenCalledTimes(1)
        const input = mockService.createTestQuoteAndDelivery.mock.calls[0][0] as TestDeliveryCreateAdminInput
        expect(input).toBeInstanceOf(TestDeliveryCreateAdminInput)
        expect(input.orderTotalValue).toBe(orderTotalValue)
      }
    )

    it.each(['', '1250', true, false, 12.5, -1, ORDER_TOTAL_CENTS_CEILING + 1])(
      'answers 400 and never calls createTestQuoteAndDelivery for invalid orderTotalValue %p',
      async (badValue) => {
        const res = await request(app.getHttpServer())
          .post('/api/admin/v1/testing/create-test-delivery')
          .send({ ...validBody, orderTotalValue: badValue })
          .expect(400)

        const message = Array.isArray(res.body.message) ? res.body.message.join(' ') : String(res.body.message)
        expect(message).toMatch(/orderTotalValue/)
        expect(mockService.createTestQuoteAndDelivery).not.toHaveBeenCalled()
      }
    )

    // Row 199 route-level checks: text reaches the service unchanged, non-text answers 400 naming the field and creates nothing.
    it('accepts valid text for pickupNotes and orderReference over HTTP and passes them unchanged to createTestQuoteAndDelivery', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/admin/v1/testing/create-test-delivery')
        .send({
          ...validBody,
          pickupNotes: 'Side door 5',
          orderReference: '5001',
        })
        .expect(201)

      expect(res.body.id).toBe('del-test-1')
      expect(mockService.createTestQuoteAndDelivery).toHaveBeenCalledTimes(1)
      const input = mockService.createTestQuoteAndDelivery.mock.calls[0][0] as TestDeliveryCreateAdminInput
      expect(input).toBeInstanceOf(TestDeliveryCreateAdminInput)
      expect(input.pickupNotes).toBe('Side door 5')
      expect(input.orderReference).toBe('5001')
    })

    it.each(['pickupNotes', 'orderReference'] as const)(
      'answers 400 naming %s and creates nothing (never calls createTestQuoteAndDelivery) when sent as a number, boolean, object, array or null',
      async (field) => {
        for (const badValue of [5, 0, true, false, { text: 'bad' }, ['bad'], null]) {
          mockService.createTestQuoteAndDelivery.mockClear()

          const res = await request(app.getHttpServer())
            .post('/api/admin/v1/testing/create-test-delivery')
            .send({ ...validBody, [field]: badValue })
            .expect(400)

          const message = Array.isArray(res.body.message) ? res.body.message.join(' ') : String(res.body.message)
          expect(message).toContain(`${field} must be sent as text`)
          expect(mockService.createTestQuoteAndDelivery).not.toHaveBeenCalled()
        }
      }
    )
  })
})
