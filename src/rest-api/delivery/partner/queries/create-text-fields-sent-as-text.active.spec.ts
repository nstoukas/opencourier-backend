import { BadRequestException, INestApplication, ValidationPipe } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { EnumCountryCode, EnumDeliverableAction } from '@prisma/types'
import request from 'supertest'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { DeliveryPartnerRestApiController } from '../delivery.partner.rest-api.controller'
import { DeliveryPartnerRestApiService } from '../delivery.partner.rest-api.service'
import { DeliveryAddressInput } from './delivery-address-input'
import { DeliveryCreatePartnerInput } from './delivery-create.partner.input'
import { DeliveryOrderItemInput } from './delivery-order-item.input'
import {
  DeliveryPincodeInput,
  DeliveryVerificationBarcodeInput,
  DeliveryVerificationInput,
} from './delivery-verification.input'

// Scope row 202: every plain @IsString() field on the partner create route and its nested inputs
// must arrive as JSON text (@RefuseIfNotSentAsString), so numbers like phone numbers or zip codes
// never lose their leading + or 0 during implicit conversion.
describe('Row 202: partner delivery create and nested text fields must be sent as text', () => {
  // Same global ValidationPipe options as src/main.ts: enableImplicitConversion would silently turn
  // numbers, booleans and objects into strings before @IsString() runs if the guard were missing.
  const pipe = new ValidationPipe({
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  })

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

  const validOrderItem = {
    name: 'Souvlaki pita',
    quantity: 2,
    size: 'MEDIUM',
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

  const validPartnerBody = {
    quoteId: 'quote-202',
    pickupName: 'Taverna Nosh',
    pickupAddress: validAddress,
    pickupPhoneNumber: '+302421012345',
    pickupBusinessName: 'Taverna Nosh OE',
    pickupLatitude: 39.362,
    pickupLongitude: 22.945,
    pickupNotes: 'Kitchen entrance',
    pickupVerification: validVerification,
    dropoffName: 'Nikos Dimas',
    dropoffAddress: validAddress,
    dropoffPhoneNumber: '+306912345678',
    dropoffBusinessName: 'Dimas Office',
    dropoffLatitude: 39.365,
    dropoffLongitude: 22.948,
    dropoffNotes: 'Ring twice',
    dropoffSellerNotes: 'Leave with reception',
    dropoffFloor: '3',
    dropoffDoorbell: 'Dimas',
    dropoffVerification: validVerification,
    returnVerification: validVerification,
    orderItems: [validOrderItem],
    deliverableAction: EnumDeliverableAction.MEET_AT_DOOR,
    orderReference: 'ORD-202',
    orderTotalValue: 1250,
    tip: 100,
    requiresDropoffSignature: false,
    requiresId: false,
    idempotencyKey: 'idem-202',
    externalStoreId: 'store-01',
    externalId: 'ext-00202',
  }

  // Values that must be refused on every guarded text field (number, boolean, object, array).
  const NON_TEXT_VALUES: readonly [string, unknown][] = [
    ['number', 302421012345],
    ['zero', 0],
    ['boolean true', true],
    ['boolean false', false],
    ['object', { text: 'bad' }],
    ['array', ['bad']],
  ]

  // ---------------------------------------------------------------------------
  // 1. DeliveryCreatePartnerInput (13 fields: 8 required + 5 optional)
  // ---------------------------------------------------------------------------
  describe('DeliveryCreatePartnerInput (13 fields)', () => {
    const REQUIRED_FIELDS = [
      'pickupName',
      'pickupPhoneNumber',
      'dropoffName',
      'dropoffPhoneNumber',
      'pickupBusinessName',
      'dropoffBusinessName',
      'dropoffSellerNotes',
      'quoteId',
    ] as const

    const OPTIONAL_FIELDS = [
      'dropoffFloor',
      'dropoffDoorbell',
      'idempotencyKey',
      'externalStoreId',
      'externalId',
    ] as const

    const ALL_FIELDS = [...REQUIRED_FIELDS, ...OPTIONAL_FIELDS] as const

    const transformPartner = (body: unknown) =>
      pipe.transform(body, {
        type: 'body',
        metatype: DeliveryCreatePartnerInput,
      }) as Promise<DeliveryCreatePartnerInput>

    it('accepts the base partner body as it is (so every refusal below comes from the tested field alone)', async () => {
      await expect(transformPartner(validPartnerBody)).resolves.toBeInstanceOf(DeliveryCreatePartnerInput)
    })

    it.each(ALL_FIELDS)('keeps plain text (including leading + and 0) unchanged for %s', async (field) => {
      const textValue = '+038221'
      const result = await transformPartner({ ...validPartnerBody, [field]: textValue })

      expect(result).toBeInstanceOf(DeliveryCreatePartnerInput)
      expect(result[field]).toBe(textValue)
    })

    it.each(ALL_FIELDS)('keeps empty text "" unchanged for %s', async (field) => {
      const result = await transformPartner({ ...validPartnerBody, [field]: '' })

      expect(result).toBeInstanceOf(DeliveryCreatePartnerInput)
      expect(result[field]).toBe('')
    })

    it.each(ALL_FIELDS)(
      'refuses number, boolean, object and array for %s with 400 naming the field',
      async (field) => {
        for (const [_kind, badValue] of NON_TEXT_VALUES) {
          const messages = await messagesOf(transformPartner({ ...validPartnerBody, [field]: badValue }))
          expect(messages).toContain(`${field} must be sent as text`)
        }
      }
    )

    it.each(REQUIRED_FIELDS)('refuses null for required field %s with 400 naming the field', async (field) => {
      const messages = await messagesOf(transformPartner({ ...validPartnerBody, [field]: null }))
      expect(messages).toContain(`${field} must be sent as text`)
    })

    it.each(REQUIRED_FIELDS)('refuses omitted required field %s with 400 naming the field', async (field) => {
      const body = { ...validPartnerBody }
      delete (body as Record<string, unknown>)[field]

      const messages = await messagesOf(transformPartner(body))
      expect(messages.some((message) => message.includes(field))).toBe(true)
    })

    it.each(OPTIONAL_FIELDS)('still accepts null for optional field %s', async (field) => {
      const result = await transformPartner({ ...validPartnerBody, [field]: null })

      expect(result).toBeInstanceOf(DeliveryCreatePartnerInput)
      expect(result[field]).toBeNull()
    })

    it.each(OPTIONAL_FIELDS)('still accepts omitted optional field %s', async (field) => {
      const body = { ...validPartnerBody }
      delete (body as Record<string, unknown>)[field]

      const result = await transformPartner(body)
      expect(result).toBeInstanceOf(DeliveryCreatePartnerInput)
      expect(result[field]).toBeUndefined()
    })
  })

  // ---------------------------------------------------------------------------
  // 2. DeliveryAddressInput (4 fields: city, state, zipCode, houseNumber; streetAddress unchanged)
  // ---------------------------------------------------------------------------
  describe('DeliveryAddressInput directly (4 guarded fields + streetAddress unchanged)', () => {
    const REQUIRED_ADDRESS_FIELDS = ['city', 'state', 'zipCode'] as const
    const OPTIONAL_ADDRESS_FIELDS = ['houseNumber'] as const
    const ALL_ADDRESS_FIELDS = [...REQUIRED_ADDRESS_FIELDS, ...OPTIONAL_ADDRESS_FIELDS] as const

    const transformAddress = (body: unknown) =>
      pipe.transform(body, {
        type: 'body',
        metatype: DeliveryAddressInput,
      }) as Promise<DeliveryAddressInput>

    it('accepts a valid address unchanged', async () => {
      const result = await transformAddress(validAddress)

      expect(result).toBeInstanceOf(DeliveryAddressInput)
      expect(result.city).toBe('Volos')
      expect(result.state).toBe('Thessaly')
      expect(result.zipCode).toBe('38221')
      expect(result.houseNumber).toBe('10A')
    })

    it.each(ALL_ADDRESS_FIELDS)('keeps plain text (including leading 0) unchanged for %s', async (field) => {
      const result = await transformAddress({ ...validAddress, [field]: '038221' })

      expect(result).toBeInstanceOf(DeliveryAddressInput)
      expect(result[field]).toBe('038221')
    })

    it.each(ALL_ADDRESS_FIELDS)(
      'refuses number, boolean, object and array for %s with 400 naming the field',
      async (field) => {
        for (const [_kind, badValue] of NON_TEXT_VALUES) {
          const messages = await messagesOf(transformAddress({ ...validAddress, [field]: badValue }))
          expect(messages).toContain(`${field} must be sent as text`)
        }
      }
    )

    it.each(REQUIRED_ADDRESS_FIELDS)(
      'refuses null for required address field %s with 400 naming the field',
      async (field) => {
        const messages = await messagesOf(transformAddress({ ...validAddress, [field]: null }))
        expect(messages).toContain(`${field} must be sent as text`)
      }
    )

    it.each(REQUIRED_ADDRESS_FIELDS)(
      'refuses omitted required address field %s with 400 naming the field',
      async (field) => {
        const body = { ...validAddress }
        delete (body as Record<string, unknown>)[field]

        const messages = await messagesOf(transformAddress(body))
        expect(messages.some((message) => message.includes(field))).toBe(true)
      }
    )

    it('still accepts null and omitted for optional address field houseNumber', async () => {
      const withNull = await transformAddress({ ...validAddress, houseNumber: null })
      expect(withNull.houseNumber).toBeNull()

      const { houseNumber: _omitted, ...withoutHouseNumber } = validAddress
      const withOmitted = await transformAddress(withoutHouseNumber)
      expect(withOmitted.houseNumber).toBeUndefined()
    })

    // streetAddress is intentionally left without @RefuseIfNotSentAsString() in row 202.
    it('leaves streetAddress unchanged (no @RefuseIfNotSentAsString guard)', async () => {
      const accepted = await transformAddress({ ...validAddress, streetAddress: 'Iasonos 10' })
      expect(accepted.streetAddress).toBe('Iasonos 10')

      // Because streetAddress has no @RefuseIfNotSentAsString guard, a non-string fails @IsString()
      // rather than throwing "streetAddress must be sent as text".
      const numberMessages = await messagesOf(transformAddress({ ...validAddress, streetAddress: 10 }))
      expect(numberMessages).not.toContain('streetAddress must be sent as text')
      expect(numberMessages).toContain('streetAddress must be a string')

      const listMessages = await messagesOf(transformAddress({ ...validAddress, streetAddress: ['Iasonos 10'] }))
      expect(listMessages).not.toContain('streetAddress must be sent as text')
      expect(listMessages).toContain('streetAddress must be a string')
    })
  })

  // ---------------------------------------------------------------------------
  // 3. DeliveryOrderItemInput (2 fields: name, size)
  // ---------------------------------------------------------------------------
  describe('DeliveryOrderItemInput (2 fields: name and size)', () => {
    const ALL_ITEM_FIELDS = ['name', 'size'] as const

    const transformItem = (body: unknown) =>
      pipe.transform(body, {
        type: 'body',
        metatype: DeliveryOrderItemInput,
      }) as Promise<DeliveryOrderItemInput>

    const transformPartnerWithItem = (item: unknown) =>
      pipe.transform(
        { ...validPartnerBody, orderItems: [item] },
        { type: 'body', metatype: DeliveryCreatePartnerInput }
      ) as Promise<DeliveryCreatePartnerInput>

    it.each(ALL_ITEM_FIELDS)('keeps plain text unchanged for order item %s (directly and nested)', async (field) => {
      const direct = await transformItem({ ...validOrderItem, [field]: '001' })
      expect(direct[field]).toBe('001')

      const nested = await transformPartnerWithItem({ ...validOrderItem, [field]: '001' })
      expect(nested.orderItems[0]?.[field]).toBe('001')
    })

    it.each(ALL_ITEM_FIELDS)(
      'refuses number, boolean, object and array for order item %s with 400 naming the field',
      async (field) => {
        for (const [_kind, badValue] of NON_TEXT_VALUES) {
          const directMessages = await messagesOf(transformItem({ ...validOrderItem, [field]: badValue }))
          expect(directMessages).toContain(`${field} must be sent as text`)

          const nestedMessages = await messagesOf(transformPartnerWithItem({ ...validOrderItem, [field]: badValue }))
          expect(nestedMessages).toContain(`${field} must be sent as text`)
        }
      }
    )

    it('refuses null and omitted for required order item field name', async () => {
      const nullMessages = await messagesOf(transformPartnerWithItem({ ...validOrderItem, name: null }))
      expect(nullMessages).toContain('name must be sent as text')

      const { name: _omitted, ...withoutName } = validOrderItem
      const omittedMessages = await messagesOf(transformPartnerWithItem(withoutName))
      expect(omittedMessages.some((message) => message.includes('name'))).toBe(true)
    })

    it('still accepts null and omitted for optional order item field size', async () => {
      const withNull = await transformPartnerWithItem({ ...validOrderItem, size: null })
      expect(withNull.orderItems[0]?.size).toBeNull()

      const { size: _omitted, ...withoutSize } = validOrderItem
      const withOmitted = await transformPartnerWithItem(withoutSize)
      expect(withOmitted.orderItems[0]?.size).toBeUndefined()
    })
  })

  // ---------------------------------------------------------------------------
  // 4. DeliveryVerificationInput (3 fields: barcode.value, barcode.type, pincode.value)
  // ---------------------------------------------------------------------------
  describe('DeliveryVerificationInput (3 fields: barcode value/type and pincode value)', () => {
    const transformBarcode = (body: unknown) =>
      pipe.transform(body, {
        type: 'body',
        metatype: DeliveryVerificationBarcodeInput,
      }) as Promise<DeliveryVerificationBarcodeInput>

    const transformPincode = (body: unknown) =>
      pipe.transform(body, {
        type: 'body',
        metatype: DeliveryPincodeInput,
      }) as Promise<DeliveryPincodeInput>

    const transformVerification = (body: unknown) =>
      pipe.transform(body, {
        type: 'body',
        metatype: DeliveryVerificationInput,
      }) as Promise<DeliveryVerificationInput>

    const transformPartnerWithVerification = (
      slot: 'pickupVerification' | 'dropoffVerification' | 'returnVerification',
      verification: unknown
    ) =>
      pipe.transform(
        { ...validPartnerBody, [slot]: verification },
        { type: 'body', metatype: DeliveryCreatePartnerInput }
      ) as Promise<DeliveryCreatePartnerInput>

    it.each(['value', 'type'] as const)('keeps plain text unchanged for barcode.%s', async (field) => {
      const direct = await transformBarcode({ value: '00123456', type: 'EAN13', [field]: '0099' })
      expect(direct[field]).toBe('0099')

      const nested = await transformVerification({
        ...validVerification,
        barcodes: [{ value: '00123456', type: 'EAN13', [field]: '0099' }],
      })
      expect(nested.barcodes[0]?.[field]).toBe('0099')
    })

    it.each(['value', 'type'] as const)(
      'refuses number, boolean, object, array and null for barcode.%s with 400 naming the field',
      async (field) => {
        for (const [_kind, badValue] of [...NON_TEXT_VALUES, ['null', null] as const]) {
          const directMessages = await messagesOf(
            transformBarcode({ value: '00123456', type: 'EAN13', [field]: badValue })
          )
          expect(directMessages).toContain(`${field} must be sent as text`)

          const nestedMessages = await messagesOf(
            transformPartnerWithVerification('pickupVerification', {
              ...validVerification,
              barcodes: [{ value: '00123456', type: 'EAN13', [field]: badValue }],
            })
          )
          expect(nestedMessages).toContain(`${field} must be sent as text`)
        }
      }
    )

    it('keeps plain text (including leading 0) unchanged for pincode.value', async () => {
      const direct = await transformPincode({ enabled: true, value: '0429' })
      expect(direct.value).toBe('0429')

      const nested = await transformPartnerWithVerification('dropoffVerification', {
        ...validVerification,
        pincode: { enabled: true, value: '0429' },
      })
      expect(nested.dropoffVerification?.pincode?.value).toBe('0429')
    })

    it('refuses number, boolean, object, array and null for pincode.value with 400 naming value', async () => {
      for (const [_kind, badValue] of [...NON_TEXT_VALUES, ['null', null] as const]) {
        const directMessages = await messagesOf(transformPincode({ enabled: true, value: badValue }))
        expect(directMessages).toContain('value must be sent as text')

        const nestedMessages = await messagesOf(
          transformPartnerWithVerification('returnVerification', {
            ...validVerification,
            pincode: { enabled: true, value: badValue },
          })
        )
        expect(nestedMessages).toContain('value must be sent as text')
      }
    })
  })

  // ---------------------------------------------------------------------------
  // 5. Route-level check: POST /api/partner/v1/deliveries (refused creates nothing)
  // ---------------------------------------------------------------------------
  describe('Route level: POST /api/partner/v1/deliveries', () => {
    let app: INestApplication
    let mockService: { create: jest.Mock }

    beforeAll(async () => {
      mockService = {
        create: jest.fn(),
      }

      // Test.createTestingModule builds a minimal Nest HTTP app with only this controller and mocked services.
      const moduleRef = await Test.createTestingModule({
        controllers: [DeliveryPartnerRestApiController],
        providers: [
          { provide: DeliveryPartnerRestApiService, useValue: mockService },
          { provide: DeliveryEventService, useValue: {} },
          { provide: SplitRequestRepository, useValue: {} },
        ],
      }).compile()

      app = moduleRef.createNestApplication()
      // @CurrentUserPartner() reads req.currentPartner, which AuthMiddleware sets in production.
      app.use((req: any, _res: any, next: () => void) => {
        req.currentPartner = { id: 'partner-202' }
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
        id: 'del-202',
        deliveryQuoteId: 'quote-202',
        createdAt: new Date('2026-12-03T12:00:00.000Z'),
      })
    })

    afterAll(async () => {
      await app?.close()
    })

    it('accepts valid text for all guarded partner and nested fields and passes them unchanged to service.create', async () => {
      const res = await request(app.getHttpServer())
        .post('/api/partner/v1/deliveries')
        .send(validPartnerBody)
        .expect(201)

      expect(res.body.id).toBe('del-202')
      expect(mockService.create).toHaveBeenCalledTimes(1)
      const [partnerId, input] = mockService.create.mock.calls[0]
      expect(partnerId).toBe('partner-202')
      expect(input).toBeInstanceOf(DeliveryCreatePartnerInput)
      expect(input.pickupPhoneNumber).toBe('+302421012345')
      expect(input.dropoffPhoneNumber).toBe('+306912345678')
      expect(input.orderItems[0].name).toBe('Souvlaki pita')
      expect(input.orderItems[0].size).toBe('MEDIUM')
      expect(input.pickupVerification.barcodes[0].value).toBe('00123456')
      expect(input.pickupVerification.barcodes[0].type).toBe('EAN13')
      expect(input.pickupVerification.pincode.value).toBe('0429')
    })

    it('accepts null for all optional text fields over HTTP and calls service.create', async () => {
      await request(app.getHttpServer())
        .post('/api/partner/v1/deliveries')
        .send({
          ...validPartnerBody,
          dropoffFloor: null,
          dropoffDoorbell: null,
          idempotencyKey: null,
          externalStoreId: null,
          externalId: null,
          orderItems: [{ name: 'Souvlaki pita', quantity: 1, size: null }],
        })
        .expect(201)

      expect(mockService.create).toHaveBeenCalledTimes(1)
      const input = mockService.create.mock.calls[0][1] as DeliveryCreatePartnerInput
      expect(input.dropoffFloor).toBeNull()
      expect(input.dropoffDoorbell).toBeNull()
      expect(input.idempotencyKey).toBeNull()
      expect(input.externalStoreId).toBeNull()
      expect(input.externalId).toBeNull()
      expect(input.orderItems[0]?.size).toBeNull()
    })

    const PARTNER_TOP_LEVEL_FIELDS = [
      'pickupName',
      'pickupPhoneNumber',
      'dropoffName',
      'dropoffPhoneNumber',
      'pickupBusinessName',
      'dropoffBusinessName',
      'dropoffSellerNotes',
      'dropoffFloor',
      'dropoffDoorbell',
      'quoteId',
      'idempotencyKey',
      'externalStoreId',
      'externalId',
    ] as const

    it.each(PARTNER_TOP_LEVEL_FIELDS)(
      'answers 400 naming %s and creates nothing when sent as a number, boolean or object',
      async (field) => {
        for (const badValue of [302421012345, true, { bad: 1 }]) {
          mockService.create.mockClear()

          const res = await request(app.getHttpServer())
            .post('/api/partner/v1/deliveries')
            .send({ ...validPartnerBody, [field]: badValue })
            .expect(400)

          const message = Array.isArray(res.body.message) ? res.body.message.join(' ') : String(res.body.message)
          expect(message).toContain(`${field} must be sent as text`)
          expect(mockService.create).not.toHaveBeenCalled()
        }
      }
    )

    const PARTNER_NESTED_CASES: readonly [string, string, (badValue: unknown) => Record<string, unknown>][] = [
      [
        'orderItems[0].name',
        'name',
        (badValue) => ({ ...validPartnerBody, orderItems: [{ ...validOrderItem, name: badValue }] }),
      ],
      [
        'orderItems[0].size',
        'size',
        (badValue) => ({ ...validPartnerBody, orderItems: [{ ...validOrderItem, size: badValue }] }),
      ],
      [
        'pickupVerification.barcodes[0].value',
        'value',
        (badValue) => ({
          ...validPartnerBody,
          pickupVerification: { ...validVerification, barcodes: [{ value: badValue, type: 'EAN13' }] },
        }),
      ],
      [
        'pickupVerification.barcodes[0].type',
        'type',
        (badValue) => ({
          ...validPartnerBody,
          pickupVerification: { ...validVerification, barcodes: [{ value: '00123456', type: badValue }] },
        }),
      ],
      [
        'pickupVerification.pincode.value',
        'value',
        (badValue) => ({
          ...validPartnerBody,
          pickupVerification: { ...validVerification, pincode: { enabled: true, value: badValue } },
        }),
      ],
    ]

    it.each(PARTNER_NESTED_CASES)(
      'answers 400 naming %s and creates nothing when sent as a number, boolean or object',
      async (_label, expectedField, buildBody) => {
        for (const badValue of [429, false, { bad: 1 }]) {
          mockService.create.mockClear()

          const res = await request(app.getHttpServer())
            .post('/api/partner/v1/deliveries')
            .send(buildBody(badValue))
            .expect(400)

          const message = Array.isArray(res.body.message) ? res.body.message.join(' ') : String(res.body.message)
          expect(message).toContain(`${expectedField} must be sent as text`)
          expect(mockService.create).not.toHaveBeenCalled()
        }
      }
    )

    // DeliveryCreatePartnerInput has @ApiProperty() on pickupAddress and dropoffAddress (so TypeScript emits
    // design:type = DeliveryAddressInput and enableImplicitConversion still runs @RefuseIfNotSentAsString()),
    // even though it has no @ValidateNested() (so class-validator checks like @IsString() do not run there).
    it.each([
      ['pickupAddress', 'city'],
      ['pickupAddress', 'state'],
      ['pickupAddress', 'zipCode'],
      ['pickupAddress', 'houseNumber'],
      ['dropoffAddress', 'city'],
      ['dropoffAddress', 'state'],
      ['dropoffAddress', 'zipCode'],
      ['dropoffAddress', 'houseNumber'],
    ] as const)(
      'answers 400 naming %s.%s and creates nothing when sent as a number, boolean or object on partner create',
      async (slot, field) => {
        for (const badValue of [38221, true, { bad: 1 }]) {
          mockService.create.mockClear()

          const res = await request(app.getHttpServer())
            .post('/api/partner/v1/deliveries')
            .send({
              ...validPartnerBody,
              [slot]: { ...validAddress, [field]: badValue },
            })
            .expect(400)

          const message = Array.isArray(res.body.message) ? res.body.message.join(' ') : String(res.body.message)
          expect(message).toContain(`${field} must be sent as text`)
          expect(mockService.create).not.toHaveBeenCalled()
        }
      }
    )

    // Pinned today's behaviour: because DeliveryCreatePartnerInput has no @ValidateNested() on pickupAddress or
    // dropoffAddress, class-validator rules do not run there — request-web's list streetAddress and an omitted
    // address field still pass partner create today.
    it('still accepts request-web list streetAddress and omitted city inside partner create addresses (no @ValidateNested today)', async () => {
      const { city: _omittedCity, ...addressWithoutCity } = validAddress
      await request(app.getHttpServer())
        .post('/api/partner/v1/deliveries')
        .send({
          ...validPartnerBody,
          pickupAddress: { ...validAddress, streetAddress: ['Iasonos 10'] },
          dropoffAddress: addressWithoutCity,
        })
        .expect(201)

      expect(mockService.create).toHaveBeenCalledTimes(1)
    })
  })
})
