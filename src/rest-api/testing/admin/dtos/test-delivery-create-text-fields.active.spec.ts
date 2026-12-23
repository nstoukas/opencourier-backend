import { BadRequestException, INestApplication, ValidationPipe } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { EnumCountryCode, EnumDeliverableAction, EnumUndeliverableAction } from '@prisma/types'
import request from 'supertest'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { TestingAdminRestApiController } from '../testing.admin.rest-api.controller'
import { TestingAdminRestApiService } from '../testing.admin.rest-api.service'
import { TestDeliveryCreateAdminInput } from './test-delivery-create.admin.input'

// Scope row 202: every plain @IsString() field on the admin test delivery create input and its
// nested address and verification inputs must arrive as JSON text (@RefuseIfNotSentAsString).
describe('Row 202: TestDeliveryCreateAdminInput text fields must be sent as text', () => {
  // Same global ValidationPipe options as src/main.ts (enableImplicitConversion would turn numbers
  // and booleans into strings before @IsString() runs if the guard were missing).
  const pipe = new ValidationPipe({
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  })

  const transformAdmin = (body: unknown) =>
    pipe.transform(body, {
      type: 'body',
      metatype: TestDeliveryCreateAdminInput,
    }) as Promise<TestDeliveryCreateAdminInput>

  // Collects every error message from a 400 BadRequestException so tests can assert the exact field sentence.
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

  const validAddress = {
    streetAddress: 'Iasonos 10',
    city: 'Volos',
    state: 'Thessaly',
    zipCode: '38221',
    countryCode: EnumCountryCode.GR,
    houseNumber: '10A',
  }

  const validVerification = {
    signature: false,
    signatureRequirement: {
      enabled: false,
      collectSignerName: false,
      collectSignerRelationship: false,
    },
    barcodes: [{ value: '00123456', type: 'EAN13' }],
    identification: {
      minAge: 18,
      noSobrietyCheck: true,
    },
    picture: false,
    pincode: {
      enabled: true,
      value: '0429',
    },
  }

  const validAdminBody = {
    courierToMatchTo: 'courier-1',
    quoteId: 'quote-202',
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
    dropoffBusinessName: 'Dimas Office',
    dropoffLatitude: 39.365,
    dropoffLongitude: 22.948,
    deliverableAction: EnumDeliverableAction.MEET_AT_DOOR,
    undeliverableAction: EnumUndeliverableAction.LEAVE_AT_DOOR,
    orderReference: 'ORD-202',
    orderTotalValue: 1250,
    pickupReadyAt: '2026-12-03T12:00:00.000Z',
    pickupDeadlineAt: '2026-12-03T12:30:00.000Z',
    dropoffReadyAt: '2026-12-03T12:15:00.000Z',
    dropoffDeadlineAt: '2026-12-03T13:00:00.000Z',
    externalId: 'ext-202',
  }

  const NON_TEXT_VALUES: readonly [string, unknown][] = [
    ['number', 302421012345],
    ['zero', 0],
    ['boolean true', true],
    ['boolean false', false],
    ['object', { text: 'bad' }],
    ['array', ['bad']],
  ]

  // ---------------------------------------------------------------------------
  // 1. Top-level TestDeliveryCreateAdminInput (10 fields: 7 required + 3 optional)
  // ---------------------------------------------------------------------------
  describe('TestDeliveryCreateAdminInput top-level fields (10 fields)', () => {
    const REQUIRED_FIELDS = [
      'partnerId',
      'pickupName',
      'pickupPhoneNumber',
      'dropoffName',
      'dropoffPhoneNumber',
      'pickupBusinessName',
      'dropoffBusinessName',
    ] as const

    const OPTIONAL_FIELDS = ['courierToMatchTo', 'quoteId', 'externalId'] as const
    const ALL_FIELDS = [...REQUIRED_FIELDS, ...OPTIONAL_FIELDS] as const

    it('accepts the base admin body as it is (so every refusal below comes from the tested field alone)', async () => {
      await expect(transformAdmin(validAdminBody)).resolves.toBeInstanceOf(TestDeliveryCreateAdminInput)
    })

    it.each(ALL_FIELDS)('keeps plain text (including leading + and 0) unchanged for %s', async (field) => {
      const textValue = '+038221'
      const result = await transformAdmin({ ...validAdminBody, [field]: textValue })

      expect(result).toBeInstanceOf(TestDeliveryCreateAdminInput)
      expect(result[field]).toBe(textValue)
    })

    it.each(ALL_FIELDS)('keeps empty text "" unchanged for %s', async (field) => {
      const result = await transformAdmin({ ...validAdminBody, [field]: '' })

      expect(result).toBeInstanceOf(TestDeliveryCreateAdminInput)
      expect(result[field]).toBe('')
    })

    it.each(ALL_FIELDS)(
      'refuses number, boolean, object and array for %s with 400 naming the field',
      async (field) => {
        for (const [_kind, badValue] of NON_TEXT_VALUES) {
          const messages = await messagesOf(transformAdmin({ ...validAdminBody, [field]: badValue }))
          expect(messages).toContain(`${field} must be sent as text`)
        }
      }
    )

    it.each(REQUIRED_FIELDS)('refuses null for required field %s with 400 naming the field', async (field) => {
      const messages = await messagesOf(transformAdmin({ ...validAdminBody, [field]: null }))
      expect(messages).toContain(`${field} must be sent as text`)
    })

    it.each(REQUIRED_FIELDS)('refuses omitted required field %s with 400 naming the field', async (field) => {
      const body = { ...validAdminBody }
      delete (body as Record<string, unknown>)[field]

      const messages = await messagesOf(transformAdmin(body))
      expect(messages.some((message) => message.includes(field))).toBe(true)
    })

    it.each(OPTIONAL_FIELDS)('still accepts null for optional field %s', async (field) => {
      const result = await transformAdmin({ ...validAdminBody, [field]: null })

      expect(result).toBeInstanceOf(TestDeliveryCreateAdminInput)
      expect(result[field]).toBeNull()
    })

    it.each(OPTIONAL_FIELDS)('still accepts omitted optional field %s', async (field) => {
      const body = { ...validAdminBody }
      delete (body as Record<string, unknown>)[field]

      const result = await transformAdmin(body)
      expect(result).toBeInstanceOf(TestDeliveryCreateAdminInput)
      expect(result[field]).toBeUndefined()
    })
  })

  // ---------------------------------------------------------------------------
  // 2. Nested pickupAddress and dropoffAddress validated on TestDeliveryCreateAdminInput
  // ---------------------------------------------------------------------------
  describe('Nested pickupAddress and dropoffAddress fields (city, state, zipCode, houseNumber)', () => {
    const ADDRESS_SLOTS = ['pickupAddress', 'dropoffAddress'] as const
    const REQUIRED_ADDRESS_FIELDS = ['city', 'state', 'zipCode'] as const
    const ALL_ADDRESS_FIELDS = ['city', 'state', 'zipCode', 'houseNumber'] as const

    const SLOT_AND_FIELD = ADDRESS_SLOTS.flatMap((slot) =>
      ALL_ADDRESS_FIELDS.map((field) => [slot, field] as const)
    )

    it.each(SLOT_AND_FIELD)('keeps plain text unchanged for %s.%s', async (slot, field) => {
      const result = await transformAdmin({
        ...validAdminBody,
        [slot]: { ...validAddress, [field]: '038221' },
      })

      expect(result[slot][field]).toBe('038221')
    })

    it.each(SLOT_AND_FIELD)(
      'refuses number, boolean, object and array for %s.%s with 400 naming the field',
      async (slot, field) => {
        for (const [_kind, badValue] of NON_TEXT_VALUES) {
          const messages = await messagesOf(
            transformAdmin({
              ...validAdminBody,
              [slot]: { ...validAddress, [field]: badValue },
            })
          )
          expect(messages).toContain(`${field} must be sent as text`)
        }
      }
    )

    const SLOT_AND_REQUIRED = ADDRESS_SLOTS.flatMap((slot) =>
      REQUIRED_ADDRESS_FIELDS.map((field) => [slot, field] as const)
    )

    // DeliveryAddressInput uses @RefuseIfNotSentAsString({ allowNull: true }) so partner create
    // (which has no @ValidateNested()) keeps accepting null; here @ValidateNested() runs @IsString(),
    // which still refuses null with 400 naming the field.
    it.each(SLOT_AND_REQUIRED)(
      'refuses null for required %s.%s with 400 naming the field (via @IsString)',
      async (slot, field) => {
        const messages = await messagesOf(
          transformAdmin({
            ...validAdminBody,
            [slot]: { ...validAddress, [field]: null },
          })
        )
        expect(messages).toContain(`${slot}.${field} must be a string`)
      }
    )

    it.each(ADDRESS_SLOTS)('still accepts null and omitted for optional %s.houseNumber', async (slot) => {
      const withNull = await transformAdmin({
        ...validAdminBody,
        [slot]: { ...validAddress, houseNumber: null },
      })
      expect(withNull[slot].houseNumber).toBeNull()

      const { houseNumber: _omitted, ...withoutHouseNumber } = validAddress
      const withOmitted = await transformAdmin({
        ...validAdminBody,
        [slot]: withoutHouseNumber,
      })
      expect(withOmitted[slot].houseNumber).toBeUndefined()
    })

    // Row 332: streetAddress uses @StreetAsList() and refuses non-text values with its own plain sentence.
    it('refuses a number for streetAddress on nested address via @StreetAsList()', async () => {
      const messages = await messagesOf(
        transformAdmin({
          ...validAdminBody,
          pickupAddress: { ...validAddress, streetAddress: 10 },
        })
      )
      expect(messages).toEqual(['streetAddress must be sent as text, or as a list of texts'])
    })
  })

  // ---------------------------------------------------------------------------
  // 3. Nested pickupVerification fields on TestDeliveryCreateAdminInput
  // ---------------------------------------------------------------------------
  describe('Nested pickupVerification fields (barcode value/type and pincode value)', () => {
    it.each(['value', 'type'] as const)(
      'refuses number, boolean, object, array and null for pickupVerification.barcodes[0].%s',
      async (field) => {
        for (const [_kind, badValue] of [...NON_TEXT_VALUES, ['null', null] as const]) {
          const messages = await messagesOf(
            transformAdmin({
              ...validAdminBody,
              pickupVerification: {
                ...validVerification,
                barcodes: [{ value: '00123456', type: 'EAN13', [field]: badValue }],
              },
            })
          )
          expect(messages).toContain(`${field} must be sent as text`)
        }
      }
    )

    it('refuses number, boolean, object, array and null for pickupVerification.pincode.value', async () => {
      for (const [_kind, badValue] of [...NON_TEXT_VALUES, ['null', null] as const]) {
        const messages = await messagesOf(
          transformAdmin({
            ...validAdminBody,
            pickupVerification: {
              ...validVerification,
              pincode: { enabled: true, value: badValue },
            },
          })
        )
        expect(messages).toContain('value must be sent as text')
      }
    })
  })

  // ---------------------------------------------------------------------------
  // 4. Route-level check: POST /api/admin/v1/testing/create-test-delivery (creates nothing on 400)
  // ---------------------------------------------------------------------------
  describe('Route level: POST /api/admin/v1/testing/create-test-delivery', () => {
    let app: INestApplication
    let mockService: { createTestQuoteAndDelivery: jest.Mock }

    beforeAll(async () => {
      mockService = {
        createTestQuoteAndDelivery: jest.fn(),
      }

      // Test.createTestingModule builds a minimal Nest HTTP app with only this controller and mocked services.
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
      mockService.createTestQuoteAndDelivery.mockResolvedValue({ id: 'del-test-202' })
    })

    afterAll(async () => {
      await app?.close()
    })

    it('accepts valid text for all guarded admin, address and verification fields over HTTP unchanged', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/admin/v1/testing/create-test-delivery')
        .send(validAdminBody)
        .expect(201)

      expect(res.body.id).toBe('del-test-202')
      expect(mockService.createTestQuoteAndDelivery).toHaveBeenCalledTimes(1)
      const input = mockService.createTestQuoteAndDelivery.mock.calls[0][0] as TestDeliveryCreateAdminInput
      expect(input).toBeInstanceOf(TestDeliveryCreateAdminInput)
      expect(input.partnerId).toBe('partner-1')
      expect(input.pickupPhoneNumber).toBe('+302421012345')
      expect(input.pickupAddress.zipCode).toBe('38221')
      expect(input.dropoffAddress.houseNumber).toBe('10A')
      expect(input.pickupVerification.barcodes[0]?.value).toBe('00123456')
      expect(input.pickupVerification.pincode?.value).toBe('0429')
    })

    it('accepts null for all optional text fields over HTTP and calls createTestQuoteAndDelivery', async () => {
      await request(app.getHttpServer())
        .post('/api/admin/v1/testing/create-test-delivery')
        .send({
          ...validAdminBody,
          courierToMatchTo: null,
          quoteId: null,
          externalId: null,
          pickupAddress: { ...validAddress, houseNumber: null },
          dropoffAddress: { ...validAddress, houseNumber: null },
        })
        .expect(201)

      expect(mockService.createTestQuoteAndDelivery).toHaveBeenCalledTimes(1)
      const input = mockService.createTestQuoteAndDelivery.mock.calls[0][0] as TestDeliveryCreateAdminInput
      expect(input.courierToMatchTo).toBeNull()
      expect(input.quoteId).toBeNull()
      expect(input.externalId).toBeNull()
      expect(input.pickupAddress.houseNumber).toBeNull()
      expect(input.dropoffAddress.houseNumber).toBeNull()
    })

    const ADMIN_TOP_LEVEL_FIELDS = [
      'courierToMatchTo',
      'quoteId',
      'partnerId',
      'pickupName',
      'pickupPhoneNumber',
      'dropoffName',
      'dropoffPhoneNumber',
      'pickupBusinessName',
      'dropoffBusinessName',
      'externalId',
    ] as const

    it.each(ADMIN_TOP_LEVEL_FIELDS)(
      'answers 400 naming %s and creates nothing when sent as a number, boolean or object',
      async (field) => {
        for (const badValue of [302421012345, true, { bad: 1 }]) {
          mockService.createTestQuoteAndDelivery.mockClear()

          const res = await request(app.getHttpServer())
            .post('/api/admin/v1/testing/create-test-delivery')
            .send({ ...validAdminBody, [field]: badValue })
            .expect(400)

          const message = Array.isArray(res.body.message) ? res.body.message.join(' ') : String(res.body.message)
          expect(message).toContain(`${field} must be sent as text`)
          expect(mockService.createTestQuoteAndDelivery).not.toHaveBeenCalled()
        }
      }
    )

    const ADMIN_NESTED_CASES: readonly [string, string, (badValue: unknown) => Record<string, unknown>][] = [
      [
        'pickupAddress.city',
        'city',
        (badValue) => ({ ...validAdminBody, pickupAddress: { ...validAddress, city: badValue } }),
      ],
      [
        'pickupAddress.state',
        'state',
        (badValue) => ({ ...validAdminBody, pickupAddress: { ...validAddress, state: badValue } }),
      ],
      [
        'pickupAddress.zipCode',
        'zipCode',
        (badValue) => ({ ...validAdminBody, pickupAddress: { ...validAddress, zipCode: badValue } }),
      ],
      [
        'pickupAddress.houseNumber',
        'houseNumber',
        (badValue) => ({ ...validAdminBody, pickupAddress: { ...validAddress, houseNumber: badValue } }),
      ],
      [
        'dropoffAddress.city',
        'city',
        (badValue) => ({ ...validAdminBody, dropoffAddress: { ...validAddress, city: badValue } }),
      ],
      [
        'dropoffAddress.state',
        'state',
        (badValue) => ({ ...validAdminBody, dropoffAddress: { ...validAddress, state: badValue } }),
      ],
      [
        'dropoffAddress.zipCode',
        'zipCode',
        (badValue) => ({ ...validAdminBody, dropoffAddress: { ...validAddress, zipCode: badValue } }),
      ],
      [
        'dropoffAddress.houseNumber',
        'houseNumber',
        (badValue) => ({ ...validAdminBody, dropoffAddress: { ...validAddress, houseNumber: badValue } }),
      ],
      [
        'pickupVerification.barcodes[0].value',
        'value',
        (badValue) => ({
          ...validAdminBody,
          pickupVerification: { ...validVerification, barcodes: [{ value: badValue, type: 'EAN13' }] },
        }),
      ],
      [
        'pickupVerification.barcodes[0].type',
        'type',
        (badValue) => ({
          ...validAdminBody,
          pickupVerification: { ...validVerification, barcodes: [{ value: '00123456', type: badValue }] },
        }),
      ],
      [
        'pickupVerification.pincode.value',
        'value',
        (badValue) => ({
          ...validAdminBody,
          pickupVerification: { ...validVerification, pincode: { enabled: true, value: badValue } },
        }),
      ],
    ]

    it.each(ADMIN_NESTED_CASES)(
      'answers 400 naming %s and creates nothing when sent as a number, boolean or object',
      async (_label, expectedField, buildBody) => {
        for (const badValue of [38221, false, { bad: 1 }]) {
          mockService.createTestQuoteAndDelivery.mockClear()

          const res = await request(app.getHttpServer())
            .post('/api/admin/v1/testing/create-test-delivery')
            .send(buildBody(badValue))
            .expect(400)

          const message = Array.isArray(res.body.message) ? res.body.message.join(' ') : String(res.body.message)
          expect(message).toContain(`${expectedField} must be sent as text`)
          expect(mockService.createTestQuoteAndDelivery).not.toHaveBeenCalled()
        }
      }
    )
  })
})
