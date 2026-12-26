import { HttpService } from '@nestjs/axios'
import { ClassSerializerInterceptor, INestApplication, Logger } from '@nestjs/common'
import { HttpAdapterHost, Reflector } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { EnumDeliveryEventType, EnumDeliveryStatus, PartnerWebhookMessage, Prisma } from '@prisma/types'
import { Exclude } from 'class-transformer'
import request from 'supertest'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { LocationDomainService } from 'src/domains/location/location.domain.service'
import { ERASED_COURIER_VALUES, NO_EMERGENCY_CONTACT } from 'src/domains/privacy/former-people'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { LocationRepository } from 'src/persistence/repositories/location.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { PartnerRepository } from 'src/persistence/repositories/partner.repository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { DeliveryCourierPartnerDto } from 'src/rest-api/delivery/partner/dtos/delivery-courier.partner.dto'
import { DeliveryPartnerRestApiController } from 'src/rest-api/delivery/partner/delivery.partner.rest-api.controller'
import { DeliveryPartnerRestApiService } from 'src/rest-api/delivery/partner/delivery.partner.rest-api.service'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { FakeOutbox, PostCall, secretService } from './partner-webhook-fixtures.spec'
import { PartnerWebhookPayloadService } from './partner-webhook-payload.service'
import { PartnerWebhookSenderService } from './partner-webhook-sender.service'

// Row 288: a restaurant's own system gets only what the restaurant may see. The webhook and GET /deliveries/:id both run
// here for real, over the same database rows; only Prisma and the POST are replaced. Since spec 0079 the message is
// posted by the sender, from a waiting row (also planted), and carries messageId, sequence and occurredAt besides. The rows carry every column the
// Prisma schema has, each with its own planted value, so a column added later is planted too.

const DAY_MS = 24 * 60 * 60 * 1000
const PARTNER_ID = 'partner-own'
const RIDER_A = 'rider-a'
const RIDER_B = 'rider-b'

type Row = Record<string, any>

const models = new Map(Prisma.dmmf.datamodel.models.map((model) => [model.name, model]))
const enums = new Map(Prisma.dmmf.datamodel.enums.map((item) => [item.name, item.values[0]!.name]))

// Each planted number and date is used once, so finding it in the message names the column it came from.
let planted = 0
function plantedRow(model: string, owner: string, overrides: Row = {}): Row {
  const row: Row = {}
  for (const field of models.get(model)!.fields) {
    if (field.kind === 'object' || field.kind === 'unsupported') continue
    planted += 1
    const text = `PLANT-${owner}-${field.name}`
    const value: Record<string, unknown> = {
      String: text,
      Int: 70_000_000 + planted,
      Float: 70_000_000 + planted + 0.5,
      Boolean: true,
      // Today, so no order is past the history period, and a different millisecond for each column.
      DateTime: new Date(Date.now() - 60 * 60_000 + planted * 7),
      Json: { [`key-${text}`]: text },
      Bytes: Buffer.from(text),
    }
    const single = field.kind === 'enum' ? enums.get(field.type) : value[field.type]
    if (single === undefined) throw new Error(`No planted value for ${model}.${field.name} (${field.type})`)
    row[field.name] = field.isList ? [single] : single
  }
  return { ...row, ...overrides }
}

// The columns the partner API shows its restaurant, by row. Everything else on these rows is the co-op's own.
const SHOWN_DELIVERY = [
  'id', 'deliveryQuoteId', 'pickupName', 'pickupPhoneNumber', 'pickupBusinessName', 'pickupNotes', 'pickupTypes',
  'pickupLocationId', 'pickupReadyAt', 'pickupDeadlineAt', 'dropoffName', 'dropoffPhoneNumber', 'dropoffBusinessName',
  'dropoffNotes', 'dropoffSellerNotes', 'dropoffFloor', 'dropoffDoorbell', 'dropoffLocationId', 'dropoffReadyAt',
  'dropoffEta', 'dropoffDeadlineAt', 'readyAt', 'foodReadyAt', 'boxSize', 'legNumber', 'legCount', 'cancelledBy',
  'cancelledFromStatus', 'cancelledAt', 'deliverableAction', 'undeliverableAction', 'undeliverableReason', 'requiresId',
  'orderReference', 'orderTotalValue', 'orderItems', 'status', 'customerNotes', 'currencyCode', 'totalCost', 'fee',
  'tips', 'totalCompensation', 'idempotencyKey', 'externalStoreId', 'externalUserInfo', 'externalId',
  'customerErasedAt', 'createdAt', 'partnerId', 'courierId',
  // Row 386: what happened to picked up food. Never when it was recorded (foodOutcomeAt).
  'foodOutcome',
] // prettier-ignore
const SHOWN_LOCATION = [
  'id', 'addressLine1', 'addressLine2', 'city', 'state', 'street', 'zipCode', 'countryCode', 'stateCode', 'houseNumber',
  'longitude', 'latitude', 'formattedAddress',
] // prettier-ignore
const SHOWN_COURIER = ['id', 'firstName', 'lastName', 'phoneNumber']
const SHOWN_CHARGE = ['amount', 'currencyCode', 'reason']

// Every field the message may have, at every depth. A new one anywhere fails the guard below: add it here only when the
// restaurant may really read it, and the partner API shows it too.
const COURIER_FIELDS = ['id', 'firstName', 'lastName', 'phoneNumber', 'vehicleType']
const ADDRESS_FIELDS = SHOWN_LOCATION
const DELIVERY_FIELDS = [
  ...SHOWN_DELIVERY.filter(
    (name) => !['partnerId', 'courierId', 'pickupLocationId', 'dropoffLocationId', 'pickupTypes'].includes(name)
  ).filter((name) => !/^(pickup|dropoff)(Name|PhoneNumber|BusinessName|Notes|SellerNotes|Floor|Doorbell)$/.test(name)),
  'quoteId',
  'splitOutcome',
  // Row 348: whether a rider already picked the food up.
  'foodLeftShop',
  // Row 387: whether a rider ever took the order (the complaint button's rule).
  'hadRider',
  ...SHOWN_CHARGE.map((name) => `partnerCharge.${name}`),
  // Spec 0110: a charge the co-op took back (its amount and currency). Null here: this order's charge counts.
  'waivedCharge',
  'weatherFee',
  ...COURIER_FIELDS.map((name) => `courier.${name}`),
  ...ADDRESS_FIELDS.map((name) => `pickup.${name}`),
  ...['pickupName', 'pickupPhoneNumber', 'pickupBusinessName', 'pickupNotes', 'pickupTypes'].map((n) => `pickup.${n}`),
  ...ADDRESS_FIELDS.map((name) => `dropoff.${name}`),
  ...['Name', 'PhoneNumber', 'BusinessName', 'Notes', 'SellerNotes', 'Floor', 'Doorbell'].map(
    (name) => `dropoff.dropoff${name}`
  ),
]
const TOP_FIELDS = [
  'eventType', 'event', 'partnerId', 'deliveryId', 'oldStatus', 'newStatus',
  // Spec 0079 (AC-4): so a restaurant's system can sort the messages and drop a duplicate.
  'messageId', 'sequence', 'occurredAt',
] // prettier-ignore
// The waiting row's columns a message shows: the rest are the co-op's own (tries, answers, who sent it again).
const SHOWN_MESSAGE = ['id', 'deliveryId', 'partnerId', 'sequence', 'eventType', 'oldStatus', 'newStatus', 'occurredAt']
const ALL_FIELDS = [
  ...TOP_FIELDS,
  ...COURIER_FIELDS.map((name) => `courier.${name}`),
  ...DELIVERY_FIELDS.map((name) => `delivery.${name}`),
].sort()

// What the restaurant or its own system wrote as free form data: the message repeats it, and its keys are its own.
const FREE_FORM = ['delivery.orderItems', 'delivery.externalUserInfo']

// The path of every field, down to the single values. A list counts as one field, but an object inside it is opened.
function fieldPaths(value: unknown, at = ''): string[] {
  if (FREE_FORM.includes(at) || value === null || typeof value !== 'object') return [at]
  if (Array.isArray(value)) {
    return [at, ...value.filter((item) => typeof item === 'object').flatMap((item) => fieldPaths(item, `${at}[]`))]
  }
  return Object.entries(value).flatMap(([name, inner]) => fieldPaths(inner, at ? `${at}.${name}` : name))
}

describe('Row 288: the webhook carries exactly what the partner API shows', () => {
  let app: INestApplication
  let sender: PartnerWebhookSenderService
  let outbox: FakeOutbox
  // The waiting row the latest message was sent from.
  let waitingRow: Row
  const post = jest.fn()
  let historyDays = 30

  // The database: one list of rows per table, searched by the same `where` the repositories write.
  let tables: Record<string, Row[]>

  const meets = (row: Row, where: Row = {}) =>
    Object.entries(where).every(([field, wanted]) => {
      if (wanted === undefined) return true
      if (wanted && typeof wanted === 'object' && 'in' in wanted) return wanted.in.includes(row[field])
      return row[field] === wanted
    })
  const table = (name: string) => {
    const findMany = async (args: Row = {}) =>
      tables[name]!
        .filter((row) => meets(row, args.where))
        .map((row) =>
          args.select ? Object.fromEntries(Object.keys(args.select).map((field) => [field, row[field]])) : { ...row }
        )
    const findUnique = async (args: Row) => (await findMany(args))[0] ?? null
    return {
      findMany,
      findUnique,
      findFirst: findUnique,
      findUniqueOrThrow: async (args: Row) => {
        const row = await findUnique(args)
        if (!row) throw new Prisma.NotFoundError(`No ${name} found`, '5')
        return row
      },
    }
  }
  const prisma = {
    delivery: table('delivery'),
    courier: table('courier'),
    location: table('location'),
    partner: table('partner'),
    partnerCharge: table('partnerCharge'),
    splitRequest: table('splitRequest'),
    deliveryEvent: table('deliveryEvent'),
    deliveryQuote: table('deliveryQuote'),
  } as unknown as PrismaService

  const rider = (id: string) =>
    plantedRow('Courier', id, {
      id,
      // Not in Prisma's own field list (a PostGIS column), and the entity can carry it.
      currentLocation: { longitude: 71_000_001.25, latitude: 71_000_002.25 },
      settings: plantedRow('CourierSetting', `${id}-settings`, { courierId: id, vehicleType: 'MOTORCYCLE' }),
    })

  // An order nothing unusual happened to: not cancelled, its customer not erased.
  const order = (overrides: Row = {}) =>
    plantedRow('Delivery', 'delivery', {
      id: 'del-1',
      partnerId: PARTNER_ID,
      courierId: RIDER_A,
      matchedCourierId: null,
      pickupLocationId: 'loc-pickup',
      dropoffLocationId: 'loc-dropoff',
      deliveryQuoteId: 'quote-1',
      status: EnumDeliveryStatus.ACCEPTED,
      cancelledBy: null,
      cancelledFromStatus: null,
      cancelledAt: null,
      customerErasedAt: null,
      ...overrides,
    })

  beforeAll(async () => {
    const deliveries = new DeliveryRepository(prisma)
    const couriers = new CourierDomainService(new CourierRepository(prisma))
    const locations = new LocationDomainService(new LocationRepository(prisma))
    const splits = new SplitRequestRepository(prisma)
    const charges = new PartnerChargeRepository(prisma)
    const events = new DeliveryEventRepository(prisma)
    const config = { instanceConfig: { getRestaurantHistoryDays: async () => historyDays } } as any as ConfigDomainService

    // The outbox is read through this getter: each test has its own.
    const messages = new Proxy({}, { get: (_t, name) => (outbox.repository() as any)[name] }) as any
    sender = new PartnerWebhookSenderService(
      messages,
      new PartnerRepository(prisma),
      deliveries,
      new PartnerWebhookPayloadService(locations, couriers, config, splits, charges, events),
      // No key: the restaurant below has no secret, so its messages go unsigned.
      secretService(undefined),
      { axiosRef: { post } } as any as HttpService
    )

    const restApiService = new DeliveryPartnerRestApiService(
      {} as any,
      { getById: (id: string) => deliveries.findById(id) } as any,
      {} as any,
      locations,
      couriers,
      {} as any,
      {} as any,
      config,
      {} as any,
      {} as any
    )
    const moduleRef = await Test.createTestingModule({
      controllers: [DeliveryPartnerRestApiController],
      providers: [
        { provide: DeliveryPartnerRestApiService, useValue: restApiService },
        { provide: SplitRequestRepository, useValue: splits },
        { provide: PartnerChargeRepository, useValue: charges },
        { provide: DeliveryEventRepository, useValue: events },
        { provide: DeliveryQuoteRepository, useValue: { findWeatherFeesForRestaurant: async () => new Map() } },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    // @CurrentUserPartner() reads req.currentPartner, which AuthMiddleware sets in production.
    app.use((req: any, _res: any, next: () => void) => {
      req.currentPartner = { id: PARTNER_ID }
      next()
    })
    // The last step of every answer in main.ts: it drops what a DTO hides with @Exclude().
    app.useGlobalInterceptors(new ClassSerializerInterceptor(app.get(Reflector)))
    app.useGlobalFilters(new HttpExceptionFilter(app.get(HttpAdapterHost).httpAdapter))
    await app.init()
  })

  afterAll(async () => {
    await app?.close()
  })

  beforeEach(() => {
    historyDays = 30
    post.mockReset().mockResolvedValue({ status: 200 })
    jest.spyOn(console, 'log').mockImplementation(() => {})
    for (const level of ['log', 'warn', 'error'] as const) jest.spyOn(Logger.prototype, level).mockImplementation(() => {})
    outbox = new FakeOutbox()
    tables = {
      delivery: [order()],
      courier: [rider(RIDER_A), rider(RIDER_B)],
      location: [
        plantedRow('Location', 'pickup-point', { id: 'loc-pickup' }),
        plantedRow('Location', 'dropoff-point', { id: 'loc-dropoff' }),
      ],
      partner: [
        plantedRow('Partner', 'partner', {
          id: PARTNER_ID,
          webhookUrl: 'https://own.example/hook',
          personalErasedAt: null,
          // Spec 0079: no signing secret (its two dates stay planted, and must not leave either).
          webhookSecretEncrypted: null,
          webhookPreviousSecretEncrypted: null,
        }),
      ],
      partnerCharge: [],
      splitRequest: [],
      deliveryEvent: [],
      deliveryQuote: [plantedRow('DeliveryQuote', 'quote', { id: 'quote-1', partnerId: PARTNER_ID, source: 'PARTNER' })],
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // The message as the restaurant's system reads it: the exact JSON text posted, from a waiting row written when the
  // rider accepted.
  async function sentMessage(): Promise<Row> {
    post.mockClear()
    waitingRow = plantedRow('PartnerWebhookMessage', 'message', {
      id: `PLANT-message-id-${outbox.rows.length + 1}`,
      deliveryId: 'del-1',
      partnerId: PARTNER_ID,
      sequence: outbox.rows.length + 1,
      eventType: EnumDeliveryEventType.ACCEPTED,
      oldStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
      newStatus: tables.delivery![0]!.status,
      status: 'WAITING',
      nextTryAt: new Date(Date.now() - 1000),
      deliveredAt: null,
      givenUpAt: null,
    })
    outbox.add(waitingRow as any)
    await sender.run()
    expect(post).toHaveBeenCalledTimes(1)
    const [url, body, config] = post.mock.calls[0] as PostCall
    expect(url).toBe('https://own.example/hook')
    // Beside the address and the body only the headers and how to post: no query or other header carries more.
    // responseType 'stream' (row 291 review): the answer's body is never read, only its status.
    expect(Object.keys(config).sort()).toEqual(['headers', 'maxRedirects', 'responseType', 'signal', 'validateStatus'])
    expect(config.responseType).toBe('stream')
    expect(config.headers).toEqual({
      'Content-Type': 'application/json',
      'User-Agent': 'OpenCourier-Webhooks/1',
      'X-OpenCourier-Message-Id': waitingRow.id,
    })
    return JSON.parse(body)
  }

  const partnerApi = () => request(app.getHttpServer()).get('/api/partner/v1/deliveries/del-1')

  // Every planted value of a row but the columns the restaurant sees, as it would look inside JSON.
  function hiddenValues(row: Row, shown: string[]): string[] {
    return Object.entries(row)
      .filter(([field]) => !shown.includes(field))
      .flatMap(([, value]) => {
        if (value instanceof Date) return [value.toISOString()]
        if (Buffer.isBuffer(value)) return [value.toString(), value.toString('base64'), JSON.stringify(value)]
        if (Array.isArray(value)) return value.map(String)
        if (value && typeof value === 'object') return JSON.stringify(value).match(/PLANT-[\w-]+|7\d{7}(\.\d+)?/g) ?? []
        return typeof value === 'number' || String(value).startsWith('PLANT-') ? [String(value)] : []
      })
  }

  function expectNothingHidden(message: Row, ridersShown: string[]) {
    const json = JSON.stringify(message)
    const hidden = [
      ...hiddenValues(waitingRow, SHOWN_MESSAGE),
      ...tables.delivery!.flatMap((row) => hiddenValues(row, SHOWN_DELIVERY)),
      ...tables.location!.flatMap((row) => hiddenValues(row, SHOWN_LOCATION)),
      ...tables.courier!.flatMap((row) => hiddenValues(row, ridersShown.includes(row.id) ? SHOWN_COURIER : [])),
      ...tables.partner!.flatMap((row) => hiddenValues(row, ['id'])),
      ...tables.partnerCharge!.flatMap((row) => hiddenValues(row, SHOWN_CHARGE)),
      ...tables.deliveryQuote!.flatMap((row) => hiddenValues(row, ['id', 'partnerId'])),
    ]
    expect(hidden.length).toBeGreaterThan(100)
    expect(hidden.filter((value) => json.includes(value))).toEqual([])
  }

  async function expectSameAsPartnerApi(message: Row) {
    const answer = await partnerApi()
    expect(answer.status).toBe(200)
    expect(message.delivery).toEqual(answer.body)
    expect(message.courier).toEqual(answer.body.courier)
  }

  test('the planted rows hold what must never leave (so the checks below look for something)', () => {
    const hiddenRider = hiddenValues(tables.courier![0]!, SHOWN_COURIER)
    expect(hiddenRider).toEqual(
      expect.arrayContaining([
        'PLANT-rider-a-emergencyContactPhone',
        'PLANT-rider-a-stripeAccountId',
        'PLANT-rider-a-rejectedOffers',
        'PLANT-rider-a-searchFold',
        '71000001.25',
      ])
    )
    const hiddenOrder = hiddenValues(tables.delivery![0]!, SHOWN_DELIVERY)
    expect(hiddenOrder).toEqual(
      expect.arrayContaining([
        'PLANT-delivery-rejectedByCouriers',
        String(tables.delivery![0]!.pay),
        String(tables.delivery![0]!.feePercentage),
        tables.delivery![0]!.offeredAt.toISOString(),
      ])
    )
  })

  // The full set of fields: a cancelled order with a rider and a charge fills every one.
  test('a field the list does not name fails here, at any depth', async () => {
    tables.delivery = [order({ status: EnumDeliveryStatus.CANCELED, cancelledBy: 'RESTAURANT', cancelledAt: new Date() })]
    tables.partnerCharge = [
      plantedRow('PartnerCharge', 'charge', { partnerId: PARTNER_ID, deliveryId: 'del-1', cancellationOf: 'del-1', reason: 'CANCELLATION', waivedAt: null }),
    ]

    const message = await sentMessage()

    expect([...new Set(fieldPaths(message))].sort()).toEqual(ALL_FIELDS)
    expect(message.delivery.partnerCharge.amount).toBe(tables.partnerCharge[0]!.amount)
    expectNothingHidden(message, [RIDER_A])
    await expectSameAsPartnerApi(message)
  })

  // Spec 0110 (AC-16): a waived cancellation charge reaches the restaurant with only its amount and currency.
  test('with a waived cancellation charge, waivedCharge holds only amount and currencyCode and no reason or admin name is anywhere in the payload', async () => {
    tables.delivery = [order({ status: EnumDeliveryStatus.CANCELED, cancelledBy: 'CUSTOMER', cancelledAt: new Date() })]
    tables.partnerCharge = [
      plantedRow('PartnerCharge', 'waived-charge', {
        partnerId: PARTNER_ID,
        deliveryId: 'del-1',
        cancellationOf: 'del-1',
        reason: 'CANCELLATION',
        waivedAt: new Date('2026-12-20T12:00:00.000Z'),
        waivedCause: 'ADMIN',
        waivedByUserId: 'admin-secret-id',
        waivedByLabel: 'Maria Secret Admin',
        waiveReason: 'Internal goodwill reason for kitchen',
      }),
    ]

    const message = await sentMessage()

    expect(message.delivery.partnerCharge).toBeNull()
    expect(message.delivery.waivedCharge).toEqual({
      amount: tables.partnerCharge[0]!.amount,
      currencyCode: tables.partnerCharge[0]!.currencyCode,
    })
    expect(Object.keys(message.delivery.waivedCharge).sort()).toEqual(['amount', 'currencyCode'])

    const json = JSON.stringify(message)
    for (const secret of [
      'Maria Secret Admin',
      'Internal goodwill reason for kitchen',
      'admin-secret-id',
      'waiveReason',
      'waivedByLabel',
      'waivedByUserId',
      'waivedCause',
      'waivedAt',
      '2026-12-20T12:00:00.000Z',
    ]) {
      expect(json).not.toContain(secret)
    }
    expectNothingHidden(message, [RIDER_A])
    await expectSameAsPartnerApi(message)
  })

  test('the ids, the statuses and what happened stand beside the two', async () => {
    const { delivery, courier, ...rest } = await sentMessage()
    expect(rest).toEqual({
      eventType: 'delivery_status_changed',
      event: 'ACCEPTED',
      deliveryId: 'del-1',
      partnerId: PARTNER_ID,
      oldStatus: 'ASSIGNING_COURIER',
      newStatus: 'ACCEPTED',
      messageId: waitingRow.id,
      sequence: 1,
      occurredAt: waitingRow.occurredAt.toISOString(),
    })
    expect(delivery.dropoff.dropoffName).toBe('PLANT-delivery-dropoffName')
    expect(courier.firstName).toBe('PLANT-rider-a-firstName')
  })

  test.each([
    EnumDeliveryStatus.ACCEPTED,
    EnumDeliveryStatus.DISPATCHED,
    EnumDeliveryStatus.PICKED_UP,
    EnumDeliveryStatus.ON_THE_WAY,
    EnumDeliveryStatus.DROPPED_OFF,
    EnumDeliveryStatus.CANCELED,
  ])('%s: the rider who holds the order, as the partner API shows them', async (status) => {
    tables.delivery = [order({ status })]

    const message = await sentMessage()

    expect(message.courier).toEqual({
      id: RIDER_A,
      firstName: 'PLANT-rider-a-firstName',
      lastName: 'PLANT-rider-a-lastName',
      phoneNumber: 'PLANT-rider-a-phoneNumber',
      vehicleType: 'MOTORCYCLE',
    })
    expectNothingHidden(message, [RIDER_A])
    await expectSameAsPartnerApi(message)
  })

  // Row 386: the outcome reaches the restaurant; the rider's note, an admin's note and name, and the time do not.
  test.each([null, 'RETURNED', 'NOT_RETURNED'])(
    'row 386: a cancelled order with food outcome %s says so, and nothing about who or when',
    async (foodOutcome) => {
      const foodOutcomeAt = foodOutcome ? new Date('2026-12-20T11:22:33.444Z') : null
      tables.delivery = [
        order({
          status: EnumDeliveryStatus.CANCELED,
          cancelledBy: 'RESTAURANT',
          cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
          cancelledAt: new Date(),
          foodOutcome,
          foodOutcomeAt,
        }),
      ]
      tables.deliveryEvent = [
        plantedRow('DeliveryEvent', 'rider-food', {
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.FOOD_NOT_RETURNED,
          message: 'T358 no fridge',
          messageParams: { note: 'T358 no fridge' },
        }),
        plantedRow('DeliveryEvent', 'admin-food', {
          deliveryId: 'del-1',
          type: EnumDeliveryEventType.FOOD_RETURNED,
          message: 'T358 admin note',
          messageParams: { admin: 'T358-admin@coop.gr', note: 'T358 admin note' },
        }),
      ]

      const message = await sentMessage()
      const answer = await partnerApi()

      expect(message.delivery.foodOutcome).toBe(foodOutcome)
      expect(answer.body.foodOutcome).toBe(foodOutcome)
      for (const json of [JSON.stringify(message), answer.text]) {
        expect(json).not.toContain('T358')
        expect(json).not.toContain('foodOutcomeAt')
        expect(json).not.toContain('2026-12-20T11:22:33.444Z')
      }
      expectNothingHidden(message, [RIDER_A])
      await expectSameAsPartnerApi(message)
    }
  )

  test('before an accept no rider is named, not even the one who is being offered it', async () => {
    tables.delivery = [
      order({ status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null, matchedCourierId: RIDER_B, rejectedByCouriers: [RIDER_A] }),
    ]

    const message = await sentMessage()

    expect(message.courier).toBeNull()
    expect(message.delivery.courier).toBeNull()
    expect(JSON.stringify(message)).not.toMatch(/rider-[ab]/)
    expectNothingHidden(message, [])
    await expectSameAsPartnerApi(message)
  })

  test('after a reassign it names the new rider and nothing of the old one', async () => {
    const before = await sentMessage()
    expect(before.courier.id).toBe(RIDER_A)

    tables.delivery = [order({ courierId: RIDER_B, rejectedByCouriers: [RIDER_A] })]
    const after = await sentMessage()

    expect(after.courier.id).toBe(RIDER_B)
    expect(after.courier.phoneNumber).toBe('PLANT-rider-b-phoneNumber')
    expect(JSON.stringify(after)).not.toContain(RIDER_A)
    expectNothingHidden(after, [RIDER_B])
    await expectSameAsPartnerApi(after)
  })

  test('an order split at pickup says so, as on the restaurant page', async () => {
    tables.deliveryQuote![0]!.source = 'SPLIT'

    const message = await sentMessage()

    expect(message.delivery.splitOutcome).toBe('SPLIT')
    await expectSameAsPartnerApi(message)
  })

  // Row 348: the order went to another rider after its pickup, so its status alone reads as if the food were still here.
  test.each([
    { transitionSuccessful: true, foodLeftShop: true },
    { transitionSuccessful: false, foodLeftShop: false },
  ])(
    'looking for a rider again, with a PICKED_UP event that went through: $transitionSuccessful, says foodLeftShop $foodLeftShop',
    async ({ transitionSuccessful, foodLeftShop }) => {
      tables.delivery = [order({ status: EnumDeliveryStatus.ASSIGNING_COURIER, courierId: null })]
      tables.deliveryEvent = [
        plantedRow('DeliveryEvent', 'event', { deliveryId: 'del-1', type: 'PICKED_UP', transitionSuccessful }),
      ]

      const message = await sentMessage()

      expect(message.delivery.foodLeftShop).toBe(foodLeftShop)
      expect(JSON.stringify(message)).not.toContain('PLANT-event')
      await expectSameAsPartnerApi(message)
    }
  )

  test('another restaurant charged on the same order is never shown', async () => {
    tables.delivery = [order({ status: EnumDeliveryStatus.CANCELED, cancelledAt: new Date() })]
    tables.partnerCharge = [
      plantedRow('PartnerCharge', 'charge', { partnerId: 'partner-other', deliveryId: 'del-1', cancellationOf: 'del-1', reason: 'CANCELLATION' }),
    ]

    const message = await sentMessage()

    expect(message.delivery.partnerCharge).toBeNull()
    await expectSameAsPartnerApi(message)
  })

  test("an erased customer: name and phone are null, when they were erased is said, and all else is the partner API's answer", async () => {
    const erasedAt = new Date()
    tables.delivery = [
      order({
        status: EnumDeliveryStatus.CANCELED,
        customerErasedAt: erasedAt,
        dropoffName: '',
        dropoffPhoneNumber: '',
        dropoffBusinessName: null,
        dropoffNotes: null,
        dropoffSellerNotes: null,
        dropoffFloor: null,
        dropoffDoorbell: null,
        customerNotes: [],
      }),
    ]

    const message = await sentMessage()
    const { body: answer } = await partnerApi()

    expect(message.delivery.dropoff.dropoffName).toBeNull()
    expect(message.delivery.dropoff.dropoffPhoneNumber).toBeNull()
    expect(message.delivery.customerErasedAt).toBe(erasedAt.toISOString())
    expect(message.delivery).toEqual({
      ...answer,
      dropoff: { ...answer.dropoff, dropoffName: null, dropoffPhoneNumber: null },
    })
    expectNothingHidden(message, [RIDER_A])
  })

  // Spec 0079 + spec 0078 (22 Dec review test gap 2): a waiting message whose rider left or was erased before the
  // sender runs is still built by PartnerWebhookPayloadService and posted, with vehicleType null and never the
  // erased rider's old name or phone.
  test('a waiting message whose rider was since deactivated (no courier settings row) is still built and posted with vehicleType null', async () => {
    waitingRow = plantedRow('PartnerWebhookMessage', 'message', {
      id: 'PLANT-message-id-deactivated-rider',
      deliveryId: 'del-1',
      partnerId: PARTNER_ID,
      sequence: 1,
      eventType: EnumDeliveryEventType.DROPPED_OFF,
      oldStatus: EnumDeliveryStatus.ON_THE_WAY,
      newStatus: EnumDeliveryStatus.DROPPED_OFF,
      status: 'WAITING',
      nextTryAt: new Date(Date.now() - 1000),
      deliveredAt: null,
      givenUpAt: null,
    })
    outbox.add(waitingRow as PartnerWebhookMessage)

    // Deactivation deletes the CourierSetting row and clears live position and emergency contact, keeping name/phone.
    const activeRider = tables.courier?.[0]
    if (!activeRider || !tables.courier) throw new Error('expected seeded rider')
    tables.courier[0] = {
      ...activeRider,
      deactivatedAt: new Date(),
      personalErasedAt: null,
      settings: null,
      currentLocation: null,
      currentLocationAt: null,
      ...NO_EMERGENCY_CONTACT,
    }

    await sender.run()

    expect(post).toHaveBeenCalledTimes(1)
    expect(outbox.get(waitingRow.id)).toMatchObject({ status: 'DELIVERED', lastAnswer: null })
    const message = JSON.parse((post.mock.calls[0] as PostCall)[1])
    expect(message.courier).toEqual({
      id: RIDER_A,
      firstName: 'PLANT-rider-a-firstName',
      lastName: 'PLANT-rider-a-lastName',
      phoneNumber: 'PLANT-rider-a-phoneNumber',
      vehicleType: null,
    })
    expect(message.delivery.courier).toEqual(message.courier)
    expectNothingHidden(message, [RIDER_A])
    await expectSameAsPartnerApi(message)
  })

  test('a waiting message whose rider was since erased is still built and posted with vehicleType null and never the old name or phone', async () => {
    const activeRider = tables.courier?.[0]
    if (!activeRider || !tables.courier) throw new Error('expected seeded rider')
    const oldFirstName = activeRider.firstName as string
    const oldLastName = activeRider.lastName as string
    const oldPhoneNumber = activeRider.phoneNumber as string

    waitingRow = plantedRow('PartnerWebhookMessage', 'message', {
      id: 'PLANT-message-id-erased-rider',
      deliveryId: 'del-1',
      partnerId: PARTNER_ID,
      sequence: 1,
      eventType: EnumDeliveryEventType.DROPPED_OFF,
      oldStatus: EnumDeliveryStatus.ON_THE_WAY,
      newStatus: EnumDeliveryStatus.DROPPED_OFF,
      status: 'WAITING',
      nextTryAt: new Date(Date.now() - 1000),
      deliveredAt: null,
      givenUpAt: null,
    })
    outbox.add(waitingRow as PartnerWebhookMessage)

    // Erasure replaces the rider's name, nulls phone/emergency contact/settings, and stamps personalErasedAt.
    tables.courier[0] = {
      ...activeRider,
      ...ERASED_COURIER_VALUES,
      deactivatedAt: new Date(),
      personalErasedAt: new Date(),
      settings: null,
      currentLocation: null,
      currentLocationAt: null,
    }

    await sender.run()

    expect(post).toHaveBeenCalledTimes(1)
    expect(outbox.get(waitingRow.id)).toMatchObject({ status: 'DELIVERED', lastAnswer: null })
    const rawBody = (post.mock.calls[0] as PostCall)[1]
    const message = JSON.parse(rawBody)
    expect(message.courier).toEqual({
      id: RIDER_A,
      firstName: ERASED_COURIER_VALUES.firstName,
      lastName: '',
      phoneNumber: null,
      vehicleType: null,
    })
    expect(message.delivery.courier).toEqual(message.courier)
    for (const oldPersonal of [oldFirstName, oldLastName, oldPhoneNumber]) {
      expect(rawBody).not.toContain(oldPersonal)
    }
    expectNothingHidden(message, [RIDER_A])
    await expectSameAsPartnerApi(message)
  })

  describe('an order past the history period', () => {
    const daysAgo = (days: number) => new Date(Date.now() - days * DAY_MS)

    test.each([EnumDeliveryStatus.DROPPED_OFF, EnumDeliveryStatus.CANCELED, EnumDeliveryStatus.FAILED])(
      'ended as %s: the ids and statuses go out with no details, as the partner API answers 404',
      async (status) => {
        tables.delivery = [order({ status, createdAt: daysAgo(31) })]

        const message = await sentMessage()

        expect((await partnerApi()).status).toBe(404)
        expect(message).toEqual({
          eventType: 'delivery_status_changed',
          event: 'ACCEPTED',
          deliveryId: 'del-1',
          partnerId: PARTNER_ID,
          oldStatus: 'ASSIGNING_COURIER',
          newStatus: status,
          delivery: null,
          courier: null,
          messageId: waitingRow.id,
          sequence: 1,
          occurredAt: waitingRow.occurredAt.toISOString(),
        })
      }
    )

    test('one still open goes out whole, however old it is', async () => {
      tables.delivery = [order({ status: EnumDeliveryStatus.ON_THE_WAY, createdAt: daysAgo(400) })]

      const message = await sentMessage()

      expect(message.courier.id).toBe(RIDER_A)
      await expectSameAsPartnerApi(message)
    })

    test("the period is the co-op's setting, not a fixed 30 days", async () => {
      historyDays = 60
      tables.delivery = [order({ status: EnumDeliveryStatus.DROPPED_OFF, createdAt: daysAgo(31) })]

      await expectSameAsPartnerApi(await sentMessage())
    })
  })

  // Row 288 review (L2): no partner DTO hides a field this way today, so one is hidden here for the length of the test.
  test('a field hidden from the restaurant page with @Exclude() is hidden from the webhook too', async () => {
    Exclude()(DeliveryCourierPartnerDto.prototype, 'phoneNumber')
    try {
      const { body: answer } = await partnerApi()
      const message = await sentMessage()

      expect(answer.courier).toMatchObject({ id: RIDER_A })
      expect(answer.courier).not.toHaveProperty('phoneNumber')
      expect(JSON.stringify(message)).not.toContain('PLANT-rider-a-phoneNumber')
      expect(message.delivery).toEqual(answer)
      expect(message.courier).toEqual(answer.courier)
    } finally {
      // class-transformer has no public way to take a rule back; this is the list it keeps them in.
      jest.requireActual('class-transformer/cjs/storage').defaultMetadataStorage._excludeMetadatas.delete(
        DeliveryCourierPartnerDto
      )
    }
  })

  test.each([null, ''])('a restaurant with no webhook address (%p) is sent nothing, and the message is given up', async (webhookUrl) => {
    tables.partner![0]!.webhookUrl = webhookUrl
    const row = outbox.add({ deliveryId: 'del-1', partnerId: PARTNER_ID })

    await sender.run()

    expect(post).not.toHaveBeenCalled()
    expect(outbox.get(row.id)).toMatchObject({ status: 'GIVEN_UP', lastAnswer: 'no address' })
  })
})
