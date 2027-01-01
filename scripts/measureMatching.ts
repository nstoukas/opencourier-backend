// Scope row 440: how fast the matching queries answer on a year of made up orders, and whether they still choose the same
// riders. It starts its own throwaway Postgres in Docker (the one `yarn test:db` uses), fills it and stops it again, and it
// can never reach another database. Run it again after an upgrade of Postgres or Prisma.
//
//   corepack yarn ts-node -r tsconfig-paths/register scripts/measureMatching.ts <state> <folder>
//
// <state> is which of row 440's two indexes exist: none, matched, status or both (what the migration makes). It writes three
// files in <folder>: <state>.answers.txt (the same in every state, or the matching changed), <state>.ties.txt (riders with
// equal claims, whose order no rule sets) and <state>.numbers.md (times and query plans).
import { EnumCourierStatus, EnumDeliveryStatus, Prisma } from '@prisma/types'
import { mkdirSync, writeFileSync } from 'fs'
import { join } from 'path'
import { Client } from 'pg'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DispatchBoardRepository } from 'src/persistence/repositories/dispatch-board.repository'
import { testDatabaseAddress } from 'src/persistence/test-database.spec'
import { addDelivery, addLocation, addRestaurant, addRider, addSos } from 'src/persistence/test-rows.spec'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { template } from '../test-db/database.json'

// `require` instead of `import`: these two are plain JavaScript, with no types of their own.
/* eslint-disable @typescript-eslint/no-var-requires */
const startDatabase: () => Promise<void> = require('../test-db/start')
const stopDatabase: () => void = require('../test-db/stop')
/* eslint-enable @typescript-eslint/no-var-requires */

const DATABASE = 'matching'
const FINISHED_DELIVERIES = 120_000
const MATCHED_INDEX = { name: 'Delivery_matchedCourierId_idx', column: 'matchedCourierId' }
const STATUS_INDEX = { name: 'Delivery_status_idx', column: 'status' }
const STATES: Record<string, Array<typeof MATCHED_INDEX>> = {
  none: [],
  matched: [MATCHED_INDEX],
  status: [STATUS_INDEX],
  both: [MATCHED_INDEX, STATUS_INDEX],
}
const TIMES_ASKED = 15
const NOW = new Date()
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000)
const riderId = (number: number) => `rider-${String(number).padStart(2, '0')}`

// ---- The made up year. Fixed ids and no randomness, so every run holds the same rows. ----

// 120,000 ended orders, oldest first, as a real table grows. Each keeps both the rider offered and the rider who took it.
async function addFinishedDeliveries(prisma: PrismaService, parents: { partnerId: string; locationId: string }) {
  await prisma.$executeRaw`
    INSERT INTO "DeliveryQuote" ("id", "quoteRangeFrom", "quoteRangeTo", "baseFee", "distanceFee", "currency", "duration",
      "distance", "updatedAt", "pickupLocationId", "dropoffLocationId", "partnerId")
    SELECT 'quote-' || n, 350, 350, 250, 100, 'EUR', 10, 2, NOW(), ${parents.locationId}, ${parents.locationId}, ${parents.partnerId}
    FROM generate_series(1, ${FINISHED_DELIVERIES}::int) AS n
  `
  // One every 4.4 minutes back from two days ago. 1 in 12 was cancelled (half of them before any rider), 1 in 100 failed.
  await prisma.$executeRaw`
    INSERT INTO "Delivery" ("id", "pickupName", "pickupPhoneNumber", "pickupBusinessName", "dropoffName", "dropoffPhoneNumber",
      "dropoffNotes", "boxSize", "boxUnits", "currencyCode", "pickupLocationId", "dropoffLocationId", "partnerId",
      "deliveryQuoteId", "orderReference", "status", "courierId", "matchedCourierId", "offeredAt", "cancelledAt",
      "cancelledFromStatus", "createdAt", "updatedAt")
    SELECT 'old-' || n, 'Test Kitchen', '+302421000000', 'Test Kitchen', 'Customer ' || n, '+306900000000',
      'Second floor, the bell on the left', 'SMALL', 25, 'EUR', ${parents.locationId}, ${parents.locationId}, ${parents.partnerId},
      'quote-' || n, 'A ' || n,
      (CASE WHEN n % 12 = 0 THEN 'CANCELED' WHEN n % 100 = 7 THEN 'FAILED' ELSE 'DROPPED_OFF' END)::"EnumDeliveryStatus",
      CASE WHEN n % 24 <> 0 THEN 'rider-' || lpad((1 + (n * 7) % 40)::text, 2, '0') END,
      CASE WHEN n % 24 <> 0 THEN 'rider-' || lpad((1 + (n * 7) % 40)::text, 2, '0') END,
      "at", CASE WHEN n % 12 = 0 THEN "at" END,
      (CASE WHEN n % 24 = 0 THEN 'ASSIGNING_COURIER' WHEN n % 12 = 0 THEN 'PICKED_UP' END)::"EnumDeliveryStatus",
      "at", "at"
    FROM (
      SELECT n, (NOW() AT TIME ZONE 'UTC') - interval '2 days' - n * interval '4.38 minutes' AS "at"
      FROM generate_series(1, ${FINISHED_DELIVERIES}::int) AS n
    ) AS "year"
    ORDER BY n DESC
  `
}

const TIED_RIDERS = [riderId(17), riderId(18)]

const AT_HOME_FROM = 24

function statusOf(number: number): EnumCourierStatus {
  if (number === 7) return EnumCourierStatus.LAST_CALL
  const isOffline = number === 19 || number === 20 || number >= AT_HOME_FROM
  return isOffline ? EnumCourierStatus.OFFLINE : EnumCourierStatus.ONLINE
}

// 40 riders. 1 to 23 cover every case the matchers tell apart; the rest are Offline at home.
async function addRiders(prisma: PrismaService) {
  for (let number = 1; number <= 40; number++) {
    // No two stand at the same distance from anything, except 17 and 18: same place, same join time, and the most senior.
    const place = number === 18 ? 17 : number
    const position = {
      latitude: 39.36 + (((place * 37) % 100) - 50) / 1000 + place * 0.0000131,
      longitude: 22.94 + (((place * 61) % 100) - 50) / 900 + place * 0.0000173,
    }
    const hasPosition = number < AT_HOME_FROM
    await addRider(prisma, {
      id: riderId(number),
      firstName: `Rider ${number}`,
      status: statusOf(number),
      createdAt: new Date(Date.UTC(place === 17 ? 2020 : 2022, 0, 1 + ((place * 17) % 41), 0, place)),
      deactivatedAt: number === 16 ? minutesAgo(600) : null,
      currentLocationAt: hasPosition ? minutesAgo(number === 15 ? 180 : 0) : null,
      position: hasPosition ? position : undefined,
    })
  }
  await addSos(prisma, { courierId: riderId(14), startedAt: NOW })
}

async function addLiveDeliveries(prisma: PrismaService, partnerId: string) {
  const job = (id: string, rider: number, status: EnumDeliveryStatus, boxUnits = 25) =>
    addDelivery(prisma, {
      id,
      partnerId,
      status,
      boxUnits,
      courierId: riderId(rider),
      matchedCourierId: riderId(rider),
    })
  const offer = (id: string, rider: number, courierId: string | null, boxUnits = 25) =>
    addDelivery(prisma, {
      id,
      partnerId,
      courierId,
      boxUnits,
      matchedCourierId: riderId(rider),
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      offeredAt: minutesAgo(3),
      offerExpiresAt: minutesAgo(2),
    })
  const takingBack = (id: string, rider: number, fields: Partial<Prisma.DeliveryUncheckedCreateInput> = {}) =>
    addDelivery(prisma, {
      id,
      partnerId,
      courierId: riderId(rider),
      matchedCourierId: riderId(rider),
      boxUnits: 60,
      status: EnumDeliveryStatus.CANCELED,
      cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
      cancelledAt: minutesAgo(30),
      ...fields,
    })

  await job('live-accepted', 9, EnumDeliveryStatus.ACCEPTED)
  await job('live-on-the-way', 10, EnumDeliveryStatus.ON_THE_WAY, 50)
  await job('live-at-dropoff', 11, EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION)
  await job('live-dispatched', 23, EnumDeliveryStatus.DISPATCHED)
  await job('live-offline-rider', 19, EnumDeliveryStatus.PICKED_UP)
  await job('live-two-first', 21, EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION)
  await job('live-two-second', 21, EnumDeliveryStatus.ACCEPTED)
  await offer('live-open-offer', 12, null)
  // An accept's first moment: the rider is written, the status is not yet.
  await offer('live-just-taken', 13, riderId(13), 40)
  await takingBack('live-food-return', 8)
  await takingBack('live-first-leg', 22, { orderReference: 'TWO LEGS', legNumber: 1, legCount: 2, boxUnits: 10 })
  const waiting = { partnerId, status: EnumDeliveryStatus.ASSIGNING_COURIER }
  await addDelivery(prisma, {
    ...waiting,
    id: 'live-second-leg',
    orderReference: 'TWO LEGS',
    legNumber: 2,
    legCount: 2,
  })
  for (let number = 1; number <= 7; number++) {
    await addDelivery(prisma, { ...waiting, id: `live-waiting-${number}`, createdAt: minutesAgo(number) })
  }
}

// ---- The questions ----

// The type of what that method takes, read from the method itself, so the two cannot drift apart.
type NearestArgs = Parameters<CourierRepository['findNearestAvailableCandidates']>[0]

// 200 pickups on a grid over Volos, with the box, distance, position age and leg conditions mixed between them.
function pickups(excludeCourierIds: string[]): NearestArgs[] {
  return Array.from({ length: 200 }, (_, index) => ({
    location: { latitude: 39.33 + (index % 10) * 0.0087, longitude: 22.88 + Math.floor(index / 10) * 0.0071 },
    maxDistanceInKM: [3, 5, 20][index % 3],
    boxUnits: [25, 50, 100, undefined][index % 4],
    positionMaxAgeMinutes: index % 5 === 0 ? 0 : 30,
    siblingOfDeliveryId: index % 7 === 0 ? 'live-second-leg' : undefined,
    excludeCourierIds,
  }))
}

// A few at once, so the slow state finishes inside the container's 15 minutes. The answers keep their order.
async function forEachOf<T>(list: T[], ask: (one: T, index: number) => Promise<string>): Promise<string[]> {
  const lines: string[] = []
  for (let from = 0; from < list.length; from += 4) {
    lines.push(...(await Promise.all(list.slice(from, from + 4).map((one, offset) => ask(one, from + offset)))))
  }
  return lines
}

async function offersFor(couriers: CourierRepository, asked: NearestArgs[]): Promise<string[]> {
  return forEachOf(asked, async (args, index) => {
    const nearest = await couriers.findNearestAvailableCandidates(args, 50)
    const senior = await couriers.findMostSeniorAvailableCourier(args)
    const addOns = await couriers.findAddOnCandidates(args, 50)
    return [
      `pickup ${index}`,
      `nearest: ${nearest.map((one) => `${one.courierId} ${one.distance}`).join(', ')}`,
      `senior: ${senior ? `${senior.courier.id} ${senior.distance}` : 'nobody'}`,
      `add on: ${addOns.map((one) => `${one.courierId} ${one.jobId} ${one.distance}`).join(', ')}`,
      `left out for an old position: ${await couriers.countLeftOutForPosition(args)}`,
    ].join(' | ')
  })
}

async function positionsHeld(prisma: PrismaService): Promise<string> {
  const rows = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "Courier" WHERE "currentLocation" IS NOT NULL ORDER BY "id"
  `
  return rows.map((row) => row.id).join(', ')
}

// The reads first, then the three writes that keep or erase a rider's position, which share the busy rule.
async function allAnswers(prisma: PrismaService): Promise<string[]> {
  const couriers = new CourierRepository(prisma)
  const deliveries = new DeliveryRepository(prisma)
  const riders = Array.from({ length: 40 }, (_, index) => riderId(index + 1))
  const working = await new DispatchBoardRepository(prisma).findWorkingCouriers(30)
  const lines = [
    ...(await offersFor(couriers, pickups(TIED_RIDERS))),
    ...(await forEachOf(riders, async (rider) => {
      const held = await couriers.heldBoxUnits(rider)
      const count = `${await couriers.liveDeliveryCount(rider)} live, ${await couriers.heldDeliveryCount(rider)} held`
      return `${rider}: ${held} box units, ${count}, open offers ${JSON.stringify(
        (await couriers.findOpenOffersFor(rider)).map((one) => one.id)
      )}`
    })),
    // The board's query sets no order, so it is sorted here.
    ...working.map((one) => `board: ${one.id} busy ${one.busy} reachable ${one.reachable}`).sort(),
    `late offers: ${(await deliveries.findLateOffers(NOW, 100)).map((one) => one.id).join(', ')}`,
    `waiting: ${(await deliveries.findWaitingForCourier()).map((one) => one.id).join(', ')}`,
  ]
  const place = { latitude: 39.36, longitude: 22.94 }
  lines.push(`Offline with a job, position stored: ${await couriers.updateCurrentLocationById(riderId(19), place)}`)
  lines.push(`Offline and free, position stored: ${await couriers.updateCurrentLocationById(riderId(20), place)}`)
  for (const number of [1, 8, 9, 12, 13]) {
    await couriers.changeStatus(riderId(number), EnumCourierStatus.OFFLINE, 'RIDER')
  }
  lines.push(`positions after five riders went Offline: ${await positionsHeld(prisma)}`)
  await couriers.clearLocationIfOfflineAndFree()
  lines.push(`positions after the sweep: ${await positionsHeld(prisma)}`)
  return lines
}

// ---- Times and plans ----

type LoggedQuery = { query: string; params: string }

// Prisma tells us each statement it sends, so the plan is asked for the app's own SQL and values, never for a copy of it.
function listenForDeliveryQueries(prisma: PrismaService): LoggedQuery[] {
  const heard: LoggedQuery[] = []
  // PrismaService's type does not know that the query log is on, so `$on` is described here.
  const client = prisma as unknown as { $on(event: 'query', listener: (query: LoggedQuery) => void): void }
  client.$on('query', (query) => {
    if (query.query.includes('"Delivery"')) heard.push(query)
  })
  return heard
}

// The log writes the values as a list, such as ["rider-01",50,2027-01-01 10:00:00 UTC]. Here each becomes a quoted SQL
// literal, which Postgres turns into the type the query expects.
function literalsOf(params: string): string {
  const inside = params.slice(1, -1)
  const values = inside.match(/"(?:[^"\\]|\\.)*"|[^,]+/g) ?? []
  return values
    .map((value) => (value.startsWith('"') ? String(JSON.parse(value)) : value))
    .map((value) => (value === 'null' ? 'NULL' : `'${value.replace(/'/g, "''")}'`))
    .join(', ')
}

// `custom` plans for the values sent; `generic` is the one plan Postgres may keep for a statement asked many times.
async function planOf(client: Client, asked: LoggedQuery, mode: 'custom' | 'generic'): Promise<string> {
  const values = literalsOf(asked.params)
  await client.query('BEGIN')
  try {
    await client.query(`SET LOCAL plan_cache_mode = force_${mode}_plan`)
    await client.query(`PREPARE asked AS ${asked.query}`)
    const { rows } = await client.query<{ 'QUERY PLAN': string }>(
      `EXPLAIN (ANALYZE, BUFFERS) EXECUTE asked${values ? `(${values})` : ''}`
    )
    return rows.map((row) => row['QUERY PLAN']).join('\n')
  } finally {
    // Three of the statements write; nothing they did stays.
    await client.query('ROLLBACK')
    await client.query('DEALLOCATE ALL')
  }
}

function summaryOf(plan: string): string {
  const pages = /Buffers: shared hit=(\d+)(?: read=(\d+))?/.exec(plan)
  // Without the cost and time parts, so equal steps are listed once.
  const steps = plan.match(/(?:Parallel )?(?:Seq Scan|Index Scan|Index Only Scan|Bitmap Index Scan).*?(?=  \()/g) ?? []
  const onDelivery = [...new Set(steps)].filter((step) => step.includes('Delivery'))
  const time = /Execution Time: ([\d.]+) ms/.exec(plan)?.[1]
  return `${time} ms, ${Number(pages?.[1] ?? 0) + Number(pages?.[2] ?? 0)} pages, ${onDelivery.join('; ')}`
}

// Some questions write: they erase a position or change a status. Put back before each asking, or only the first one would
// find anything to do and the rest would measure an easier question.
const ridersAsAtFirst = (client: Client) =>
  client.query(`
    UPDATE "Courier" SET "status" = "first"."status", "currentLocation" = "first"."currentLocation",
      "currentLocationAt" = "first"."currentLocationAt"
    FROM "RiderAtFirst" AS "first" WHERE "first"."id" = "Courier"."id"
      AND ("Courier"."status", "Courier"."currentLocationAt") IS DISTINCT FROM ("first"."status", "first"."currentLocationAt")
  `)

const median = (times: number[]) => [...times].sort((one, other) => one - other)[Math.floor(times.length / 2)] ?? NaN

async function measure(prisma: PrismaService, client: Client, heard: LoggedQuery[]): Promise<string[]> {
  const couriers = new CourierRepository(prisma)
  const deliveries = new DeliveryRepository(prisma)
  const board = new DispatchBoardRepository(prisma)
  const args: NearestArgs = {
    location: { latitude: 39.36, longitude: 22.94 },
    maxDistanceInKM: 20,
    boxUnits: 25,
    positionMaxAgeMinutes: 30,
  }
  const place = { latitude: 39.36, longitude: 22.94 }
  // `Record<string, ...>`: an object from a name to what to run.
  const questions: Record<string, () => Promise<unknown>> = {
    'nearest free riders': () => couriers.findNearestAvailableCandidates(args, 10),
    'nearest, for a leg of an order': () =>
      couriers.findNearestAvailableCandidates({ ...args, siblingOfDeliveryId: 'live-second-leg' }, 10),
    'most senior free rider': () => couriers.findMostSeniorAvailableCourier(args),
    'add on riders': () => couriers.findAddOnCandidates(args, 10),
    'left out for an old position': () => couriers.countLeftOutForPosition(args),
    'Dispatch board, riders': () => board.findWorkingCouriers(30),
    'Dispatch board, orders': () => board.findLiveDeliveries(),
    'box of one rider': () => couriers.heldBoxUnits(riderId(10)),
    'live orders of one rider': () => couriers.liveDeliveryCount(riderId(10)),
    'open offers of one rider': () => couriers.findOpenOffersFor(riderId(12)),
    'late offers': () => deliveries.findLateOffers(NOW, 100),
    'orders waiting for a rider': () => deliveries.findWaitingForCourier(),
    // Rider 20 here and 6 below hold no job: "nothing found" is the answer that costs a full search.
    'one order by its id': () => prisma.delivery.findUnique({ where: { id: 'old-5' } }),
    'position of an Offline rider': () => couriers.updateCurrentLocationById(riderId(20), place),
    'position sweep, all riders': () => couriers.clearLocationIfOfflineAndFree(),
    'position sweep, one rider': () => couriers.clearLocationIfOfflineAndFree(riderId(19)),
    'rider goes Offline': () => couriers.changeStatus(riderId(6), EnumCourierStatus.OFFLINE, 'RIDER'),
  }
  const table = ['| Question | Median of the app, ms | Custom plan | Generic plan |', '| --- | --- | --- | --- |']
  const plans: string[] = []
  for (const [name, ask] of Object.entries(questions)) {
    heard.length = 0
    await ask()
    // The log arrives a moment after the answer.
    await new Promise((resolve) => setTimeout(resolve, 50))
    const asked = heard[0]
    if (!asked) throw new Error(`No query on "Delivery" was heard for: ${name}`)
    const times: number[] = []
    for (let time = 0; time < TIMES_ASKED; time++) {
      await ridersAsAtFirst(client)
      const start = process.hrtime.bigint()
      await ask()
      times.push(Number(process.hrtime.bigint() - start) / 1e6)
    }
    await ridersAsAtFirst(client)
    const custom = await planOf(client, asked, 'custom')
    const generic = await planOf(client, asked, 'generic')
    table.push(`| ${name} | ${median(times).toFixed(1)} | ${summaryOf(custom)} | ${summaryOf(generic)} |`)
    plans.push(`## ${name}\n\n\`\`\`\n${custom}\n\`\`\`\n\nGeneric:\n\n\`\`\`\n${generic}\n\`\`\`\n`)
  }
  return [...table, '', ...(await writeCosts(client)), '', ...plans]
}

// What an index costs: each job moves through about eight statuses, and each offer writes matchedCourierId.
async function writeCosts(client: Client): Promise<string[]> {
  const costOf = async (set: string) => {
    const times: number[] = []
    await client.query('BEGIN')
    for (let number = 1; number <= 2000; number++) {
      const start = process.hrtime.bigint()
      await client.query(`UPDATE "Delivery" SET ${set} WHERE "id" = $1`, [`old-${number * 50}`])
      times.push(Number(process.hrtime.bigint() - start) / 1e6)
    }
    await client.query('ROLLBACK')
    return `${median(times).toFixed(3)} ms`
  }
  const { rows } = await client.query<{ name: string; size: string }>(`
    SELECT indexrelname AS "name", pg_size_pretty(pg_relation_size(indexrelid)) AS "size"
    FROM pg_stat_user_indexes WHERE relname = 'Delivery' ORDER BY indexrelname
  `)
  return [
    `One write of a status: ${await costOf(`"status" = 'ACCEPTED'`)}. One write of an offer: ${await costOf(
      `"matchedCourierId" = 'rider-01'`
    )}. One write of a note, which no index holds: ${await costOf(`"dropoffNotes" = 'x'`)}.`,
    `Index sizes: ${rows.map((row) => `${row.name} ${row.size}`).join(', ')}.`,
  ]
}

// ---- The run ----

async function onDatabase(database: string, work: (client: Client) => Promise<unknown>) {
  const address = testDatabaseAddress()
  address.pathname = `/${database}`
  const client = new Client({ connectionString: address.toString(), options: '-c TimeZone=UTC' })
  await client.connect()
  try {
    await work(client)
  } finally {
    await client.end()
  }
}

async function run(state: string, folder: string) {
  const indexes = STATES[state]
  if (!indexes) throw new Error(`The state is one of: ${Object.keys(STATES).join(', ')}`)
  await onDatabase('postgres', (client) => client.query(`CREATE DATABASE "${DATABASE}" TEMPLATE "${template}"`))
  const address = testDatabaseAddress()
  address.pathname = `/${DATABASE}`
  const prisma = new PrismaService({
    datasources: { postgres: { url: address.toString() } },
    log: [{ emit: 'event', level: 'query' }],
  })
  const heard = listenForDeliveryQueries(prisma)
  try {
    const partnerId = (await addRestaurant(prisma)).id
    const locationId = (await addLocation(prisma)).id
    await addRiders(prisma)
    await addFinishedDeliveries(prisma, { partnerId, locationId })
    await addLiveDeliveries(prisma, partnerId)
    await onDatabase(DATABASE, async (client) => {
      for (const { name, column } of [MATCHED_INDEX, STATUS_INDEX]) {
        await client.query(`DROP INDEX IF EXISTS "${name}"`)
        if (indexes.some((index) => index.name === name)) {
          await client.query(`CREATE INDEX "${name}" ON "Delivery"("${column}")`)
        }
      }
      // Postgres chooses a plan from its counts of the rows, so they are taken first.
      await client.query('VACUUM ANALYZE')
      mkdirSync(folder, { recursive: true })
      // First of all, while every state still holds the riders in the same order on disk.
      const ties = await offersFor(new CourierRepository(prisma), pickups([]).slice(0, 40))
      await client.query('CREATE TABLE "RiderAtFirst" AS SELECT * FROM "Courier"')
      const numbers = await measure(prisma, client, heard)
      // The measured writes moved and erased some positions, so the riders go back to where they were.
      await ridersAsAtFirst(client)
      const answers = await allAnswers(prisma)
      const [{ version }] = (await client.query<{ version: string }>('SELECT version()')).rows as [{ version: string }]
      const heading = `# ${state}: ${FINISHED_DELIVERIES} finished orders, 17 live ones and 2 cancelled with the food still out, 40 riders\n\n${version}\n`
      writeFileSync(join(folder, `${state}.numbers.md`), [heading, ...numbers].join('\n'))
      writeFileSync(join(folder, `${state}.answers.txt`), answers.join('\n') + '\n')
      writeFileSync(join(folder, `${state}.ties.txt`), ties.join('\n') + '\n')
    })
  } finally {
    await prisma.$disconnect()
  }
}

async function main() {
  const [state, folder] = process.argv.slice(2)
  if (!state || !folder) throw new Error('Say the state (none, matched, status or both) and the folder for the files')
  await startDatabase()
  try {
    await run(state, folder)
    console.log(`Written in ${folder}: ${state}.answers.txt, ${state}.ties.txt, ${state}.numbers.md`)
  } finally {
    stopDatabase()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
