import { Prisma } from '@prisma/types'
import { freshDatabase } from './test-database.spec'
import * as rows from './test-rows.spec'

// Spec 0080, the helpers' own test: each test has a database of its own (AC-4), and every maker writes a row that the
// real schema accepts with no field named. Run by `corepack yarn test:db`.

describe('the test database', () => {
  const database = freshDatabase()

  // The same test twice: whichever runs second would count 2 if they shared a database.
  test.each(['one', 'the other'])('%s test sees only the row it added', async () => {
    await rows.addRestaurant(database.prisma)
    expect(await database.prisma.partner.count()).toBe(1)
  })

  test('it has every migration, and its clock is on UTC', async () => {
    const [counts] = await database.prisma.$queryRaw<{ failed: number; done: number }[]>`
      SELECT COUNT(*) FILTER (WHERE "finished_at" IS NULL)::int AS "failed",
             COUNT(*) FILTER (WHERE "finished_at" IS NOT NULL)::int AS "done"
      FROM "_prisma_migrations"
    `
    expect(counts?.failed).toBe(0)
    expect(counts?.done).toBeGreaterThan(100)
    expect(await database.prisma.$queryRaw`SHOW TimeZone`).toEqual([{ TimeZone: 'UTC' }])
  })
})

describe('a database with a name ending', () => {
  const database = freshDatabase({ suffix: '_cleancopy' })

  test('its name ends so', async () => {
    const [row] = await database.prisma.$queryRaw<{ name: string }[]>`SELECT current_database() AS "name"`
    expect(row?.name).toMatch(/^test_[0-9a-f]{16}_cleancopy$/)
  })
})

describe('the row makers', () => {
  const database = freshDatabase()

  // Which table each maker fills. `Record<...>` with every maker's name as a key: a new maker missing here is a type error.
  type Maker = Exclude<keyof typeof rows, 'NOW' | 'minutesAgo' | 'daysAgo' | 'addMessage'>
  const tables: Record<Maker, Prisma.ModelName> = {
    addUser: 'User',
    addLocation: 'Location',
    addRestaurant: 'Partner',
    addRider: 'Courier',
    addRiderSetting: 'CourierSetting',
    addRiderDevice: 'CourierDevice',
    addRiderLogin: 'CourierLogin',
    addRiderAccountChange: 'CourierAccountChange',
    addDashboardLoginChange: 'DashboardLoginChange',
    addAvailabilityChange: 'PartnerAvailabilityChange',
    addSavedCustomer: 'SavedCustomer',
    addQuote: 'DeliveryQuote',
    addDelivery: 'Delivery',
    addEvent: 'DeliveryEvent',
    addOfferReason: 'OfferReason',
    addAddressNote: 'LocationNote',
    addAddressNoteFlag: 'LocationNoteFlag',
    addComplaint: 'Complaint',
    addReviewRequest: 'ReviewRequest',
    addRemovalRequest: 'DeliveryRemovalRequest',
    addDeliveryIssue: 'DeliveryIssue',
    addProductReport: 'ProductReport',
    addSplitRequest: 'SplitRequest',
    addSos: 'SosIncident',
    addSosPoint: 'SosLocationPoint',
    addChatMessage: 'ChatMessage',
    addComment: 'Comment',
    addCompensation: 'CourierCompensation',
    addBill: 'PartnerBill',
    addPayment: 'Payment',
    addPayout: 'Payout',
    addRefund: 'Refund',
    addTransfer: 'Transfer',
    addStripePaymentData: 'StripePaymentData',
    addDispatchStop: 'DispatchStop',
    addWeatherSupplement: 'WeatherSupplement',
    addWeatherSupplementEndChange: 'WeatherSupplementEndChange',
    addDataRequest: 'DataRequest',
    addShiftSlot: 'ShiftSlot',
    addShiftDateChange: 'ShiftDateChange',
    addShiftSlotChange: 'ShiftSlotChange',
    addSettingChange: 'SettingChange',
    addRemovalReason: 'RemovalReason',
  }

  test.each(Object.entries(tables) as [Maker, Prisma.ModelName][])('%s writes one %s', async (maker, table) => {
    const { id } = await rows[maker](database.prisma)
    const found = await database.prisma.$queryRaw`SELECT "id" FROM ${Prisma.raw(`"${table}"`)} WHERE "id" = ${id}`
    expect(found).toEqual([{ id }])
  })

  test("a rider's map point and delivery area are written, though Prisma can't write them", async () => {
    const { prisma } = database
    const rider = await rows.addRider(prisma, { position: { latitude: 39.5, longitude: 22.5 } })
    await rows.addRiderSetting(prisma, {
      courierId: rider.id,
      deliveryPolygon: 'POLYGON((22 39, 23 39, 23 40, 22 39))',
    })
    expect(
      await prisma.$queryRaw`
        SELECT ST_Y(c."currentLocation") AS "latitude", ST_X(c."currentLocation") AS "longitude",
               ST_AsText(s."deliveryPolygon") AS "area"
        FROM "Courier" c JOIN "CourierSetting" s ON s."courierId" = c."id"
      `
    ).toEqual([{ latitude: 39.5, longitude: 22.5, area: 'POLYGON((22 39,23 39,23 40,22 39))' }])
  })
})
