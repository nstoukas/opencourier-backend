import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common'
import { EnumDataRequestOutcome, EnumDataRequestRefusalReason, EnumDataRequestStatus } from '@prisma/types'
import { codeForSentence } from 'src/localization/error-sentences'
import { DataRequestRepository } from 'src/persistence/repositories/data-request.repository'
import { DataCopy } from './data-copy'
import {
  actionsOf,
  addCustomer,
  ADMIN,
  daysAgo,
  NOW,
  openRequest,
  OTHER_ADMIN,
  OTHER_COUNTRY,
  PHONE,
  requestWorld,
  RequestWorld,
  SPELLINGS,
} from './data-request-fixtures.spec'

// Spec 0078 (row 46, slice 3), AC-13 to AC-16 and AC-20: open, list, look, confirm, copy and close, on the fake
// database with the real repositories. Written from the spec's AC, its Value sourcing and Key invariants, and the
// walkthrough's "Choices I made" (one recorded look per admin per hour). Erasing is in data-request-erase.

// The refusal an admin reads, by its code (spec 0054): what the app shows.
async function refusal(call: Promise<unknown>): Promise<{ status: number; code: string | null }> {
  try {
    await call
  } catch (error) {
    const status = (error as { getStatus?: () => number }).getStatus?.() ?? 0
    return { status, code: codeForSentence((error as Error).message) }
  }
  throw new Error('It was not refused')
}

// Every value an act recorded, as text: no phone, name or address may be in it (AC-20, Key invariants).
const recorded = (world: RequestWorld) => JSON.stringify(world.db.tables.dataRequestAction)

describe('DataRequestService (spec 0078, AC-13 to AC-16, AC-20)', () => {
  let world: RequestWorld

  beforeEach(() => {
    world = requestWorld()
  })

  afterEach(() => jest.restoreAllMocks())

  describe('open (AC-13)', () => {
    test("a customer's request stores the one stored form of the phone, the arrival and the due day", async () => {
      const request = await world.service.open(
        { kind: 'ACCESS', subjectKind: 'CUSTOMER', phone: '+30 691 234 5678', receivedDay: '2026-12-16' },
        ADMIN,
        NOW
      )
      expect(request).toMatchObject({
        kind: 'ACCESS',
        subjectKind: 'CUSTOMER',
        phone: PHONE,
        courierId: null,
        partnerId: null,
        status: 'OPEN',
        receivedAt: new Date('2026-12-15T22:00:00Z'),
        dueAt: new Date('2027-01-16T21:59:59.999Z'),
        identityConfirmedAt: null,
      })
    })

    test('the opening is recorded with the admin, and nothing else', async () => {
      const id = await openRequest(world)
      expect(actionsOf(world, id)).toEqual([expect.objectContaining({ adminUserId: ADMIN, action: 'OPENED' })])
      expect(actionsOf(world, id)[0]?.counts ?? null).toBeNull()
    })

    test.each([
      ['12', 'DATA_REQUEST_PHONE'],
      ['not a phone', 'DATA_REQUEST_PHONE'],
      ['+30 69', 'DATA_REQUEST_PHONE'],
      // An empty phone names nobody, so it is refused as naming the wrong person.
      ['', 'DATA_REQUEST_SUBJECT'],
    ])('a customer phone %j is refused with 400 %s, and nothing is stored', async (phone, expected) => {
      const call = world.service.open(
        { kind: 'ERASURE', subjectKind: 'CUSTOMER', phone, receivedDay: '2026-12-15' },
        ADMIN,
        NOW
      )
      expect(await refusal(call)).toEqual({ status: 400, code: expected })
      expect(world.db.tables.dataRequest).toEqual([])
    })

    test.each([
      ['a customer request that also names a rider', { subjectKind: 'CUSTOMER', phone: PHONE, courierId: 'rider-1' }],
      ['a rider request with no rider', { subjectKind: 'RIDER' }],
      ['a rider request given a phone', { subjectKind: 'RIDER', courierId: 'rider-1', phone: PHONE }],
      ['a rider who does not exist', { subjectKind: 'RIDER', courierId: 'no-such-rider' }],
      ['a restaurant that does not exist', { subjectKind: 'RESTAURANT', partnerId: 'no-such-restaurant' }],
      ['a restaurant request that names a rider', { subjectKind: 'RESTAURANT', courierId: 'rider-1' }],
    ])('%s is refused: DATA_REQUEST_SUBJECT', async (_label, subject) => {
      world.db.add('courier', { id: 'rider-1', userId: 'u-r1', firstName: 'Nikos', lastName: 'Pappas' })
      const call = world.service.open({ kind: 'ACCESS', receivedDay: '2026-12-15', ...subject } as never, ADMIN, NOW)
      expect(await refusal(call)).toEqual({ status: 400, code: 'DATA_REQUEST_SUBJECT' })
      expect(world.db.tables.dataRequest).toEqual([])
    })

    test('a rider or a restaurant that exists is named by its id alone', async () => {
      world.db.add('courier', { id: 'rider-1', userId: 'u-r1', firstName: 'Nikos', lastName: 'Pappas' })
      const rider = await openRequest(world, { courierId: 'rider-1' })
      const restaurant = await openRequest(world, { partnerId: 'partner-2' })
      expect(world.db.get('dataRequest', rider)).toMatchObject({
        subjectKind: 'RIDER',
        courierId: 'rider-1',
        phone: null,
      })
      expect(world.db.get('dataRequest', restaurant)).toMatchObject({
        subjectKind: 'RESTAURANT',
        partnerId: 'partner-2',
        phone: null,
      })
    })

    test.each(['2026-12-18', '2026-02-30', '17/12/2026'])(
      'a day still to come or no real day (%s) is refused: DATA_REQUEST_RECEIVED_DAY',
      async (receivedDay) => {
        const call = world.service.open(
          { kind: 'ACCESS', subjectKind: 'CUSTOMER', phone: PHONE, receivedDay },
          ADMIN,
          NOW
        )
        expect(await refusal(call)).toEqual({ status: 400, code: 'DATA_REQUEST_RECEIVED_DAY' })
      }
    )

    test('today is a real day', async () => {
      const request = await world.service.open(
        { kind: 'ACCESS', subjectKind: 'CUSTOMER', phone: PHONE, receivedDay: '2026-12-17' },
        ADMIN,
        NOW
      )
      expect(request.dueAt).toEqual(new Date('2027-01-17T21:59:59.999Z'))
    })
  })

  describe('the sidebar count (AC-13): due within 7 days and overdue, OPEN requests only', () => {
    const request = (id: string, dueAt: Date, status: string = EnumDataRequestStatus.OPEN) =>
      world.db.add('dataRequest', {
        id,
        kind: 'ACCESS',
        subjectKind: 'RIDER',
        phone: null,
        courierId: 'rider-1',
        partnerId: null,
        receivedAt: daysAgo(30),
        dueAt,
        status,
        identityConfirmedAt: null,
        closedAt: null,
        closedByUserId: null,
        outcome: null,
        refusalReason: null,
        createdAt: daysAgo(30),
      })

    test('counts each open request once, in the right box', async () => {
      request('due-tomorrow', new Date(NOW.getTime() + 24 * 3600 * 1000))
      request('due-in-7-days', new Date(NOW.getTime() + 7 * 24 * 3600 * 1000))
      request('due-in-8-days', new Date(NOW.getTime() + 8 * 24 * 3600 * 1000))
      request('overdue', daysAgo(1))
      request('long-overdue', daysAgo(40))
      expect(await world.service.countDue(NOW)).toEqual({ dueSoon: 2, overdue: 2 })
    })

    test('a closed request is never counted, whatever its due day', async () => {
      request('closed-due-soon', new Date(NOW.getTime() + 24 * 3600 * 1000), EnumDataRequestStatus.CLOSED)
      request('closed-overdue', daysAgo(3), EnumDataRequestStatus.CLOSED)
      expect(await world.service.countDue(NOW)).toEqual({ dueSoon: 0, overdue: 0 })
    })

    test('the list of open requests is ordered by due day, the most urgent first', async () => {
      request('later', daysAgo(-20))
      request('sooner', daysAgo(-2))
      request('closed', daysAgo(-1), EnumDataRequestStatus.CLOSED)
      const { rows, total } = await world.service.list(EnumDataRequestStatus.OPEN, 1, 25)
      expect(rows.map((row) => row.id)).toEqual(['sooner', 'later'])
      expect(total).toBe(2)
    })
  })

  describe('finding a customer (AC-14)', () => {
    beforeEach(() => addCustomer(world))

    test.each(SPELLINGS)('the spelling %j finds the same deliveries, quotes and saved customers', async (spelling) => {
      const match = await world.subjects.findCustomer(PHONE)
      const id = await openRequest(world, { phone: spelling })
      expect(world.db.get('dataRequest', id).phone).toBe(PHONE)
      expect(match.deliveryIds.sort()).toEqual(['d-case', 'd-ended', 'd-ended-2', 'd-way'])
      expect(match.quoteIds.sort()).toEqual([
        'q-unused',
        'quote-d-case',
        'quote-d-ended',
        'quote-d-ended-2',
        'quote-d-way',
      ])
      expect(match.savedCustomers.map((saved) => saved.id).sort()).toEqual(['sc-1', 'sc-2'])
      const details = await world.service.details(id, ADMIN, NOW)
      expect(details.matches).toEqual({ deliveries: 4, quotes: 5, savedCustomers: 2, complaintsAboutThem: 2 })
    })

    test("another country's number that ends in the same 10 digits is somebody else", async () => {
      const match = await world.subjects.findCustomer(PHONE)
      expect(match.deliveryIds).not.toContain('d-other')
      expect(match.quoteIds).not.toContain('quote-d-other')
      expect(match.savedCustomers.map((saved) => saved.id)).not.toContain('sc-us')

      // And the other person, looked for by their own number, finds only themself.
      const them = await world.subjects.findCustomer('+16912345678')
      expect(them.deliveryIds).toEqual(['d-other'])
      expect(them.quoteIds).toEqual(['quote-d-other'])
      expect(them.savedCustomers.map((saved) => saved.id)).toEqual(['sc-us'])
      expect(OTHER_COUNTRY.replace(/\D/g, '').slice(-10)).toBe(PHONE.slice(-10))
    })

    test('says what cannot be erased yet and why: one under way, one on an open case', async () => {
      const id = await openRequest(world)
      const details = await world.service.details(id, ADMIN, NOW)
      expect(details.blocked).toEqual([
        { reason: 'UNDER_WAY', count: 1 },
        { reason: 'OPEN_CASE', count: 1 },
      ])
      expect(details.records).toEqual({ erased: 0, waiting: 0 })
    })

    test('a customer whose details were already erased from a delivery is not found on it again', async () => {
      Object.assign(world.db.get('delivery', 'd-ended-2'), { customerErasedAt: daysAgo(1) })
      expect((await world.subjects.findCustomer(PHONE)).deliveryIds).not.toContain('d-ended-2')
    })

    test('every look is recorded as SEARCHED with the admin and the counts, once per admin per hour', async () => {
      // The database stamps each act with its own clock, so the clock moves with the looks.
      jest.useFakeTimers('modern')
      const at = (minutes: number) => {
        const moment = new Date(NOW.getTime() + minutes * 60 * 1000)
        jest.setSystemTime(moment)
        return moment
      }
      at(0)
      const id = await openRequest(world)
      const searches = () => actionsOf(world, id).filter((action) => action.action === 'SEARCHED')
      await world.service.details(id, ADMIN, at(0))
      await world.service.details(id, ADMIN, at(30))
      await world.service.details(id, OTHER_ADMIN, at(31))
      expect(searches().map((action) => action.adminUserId)).toEqual([ADMIN, OTHER_ADMIN])
      expect(searches()[0]?.counts).toEqual({ deliveries: 4, quotes: 5, savedCustomers: 2, complaintsAboutThem: 2 })

      // An hour and a minute after the first look, the same admin's look is recorded again.
      await world.service.details(id, ADMIN, at(61))
      jest.useRealTimers()
      expect(searches().map((action) => action.adminUserId)).toEqual([ADMIN, OTHER_ADMIN, ADMIN])
    })

    test('the record holds numbers only: no phone, in any spelling, and no name', async () => {
      const id = await openRequest(world, { phone: SPELLINGS[1] })
      await world.service.details(id, ADMIN, NOW)
      for (const action of actionsOf(world, id)) {
        for (const value of Object.values((action.counts ?? {}) as Record<string, unknown>)) {
          expect(typeof value).toBe('number')
        }
      }
      expect(recorded(world)).not.toMatch(/691[ -]?\d|Eleni|Papadaki/)
    })

    test('a closed request is not searched any more, and its look is not recorded', async () => {
      const id = await openRequest(world)
      await world.service.close(id, EnumDataRequestOutcome.WITHDRAWN, null, ADMIN, NOW)
      const details = await world.service.details(id, ADMIN, NOW)
      expect(details.matches).toBeNull()
      expect(actionsOf(world, id).map((action) => action.action)).toEqual(['OPENED', 'CLOSED'])
    })

    test('an unknown request answers 404 with its code', async () => {
      const call = world.service.details('no-such-request', ADMIN, NOW)
      await expect(call).rejects.toBeInstanceOf(NotFoundException)
      expect(await refusal(world.service.details('no-such-request', ADMIN, NOW))).toEqual({
        status: 404,
        code: 'DATA_REQUEST_NOT_FOUND',
      })
    })
  })

  // Adminweb review (17 Dec), binding value 4: a rider who asks only for a copy is never told to leave first.
  describe('what blocks an erase is said only on a request to erase', () => {
    beforeEach(() => {
      world.db.add('courier', {
        id: 'rider-1',
        userId: 'u-r1',
        firstName: 'Nikos',
        lastName: 'Pappas',
        deactivatedAt: null,
      })
    })

    test.each(['ACCESS', 'CORRECTION', 'OBJECTION'])(
      'a %s request about an active rider shows no block',
      async (kind) => {
        const id = await openRequest(world, { courierId: 'rider-1', kind })
        expect((await world.service.details(id, ADMIN, NOW)).blocked).toEqual([])
      }
    )

    test('an ERASURE request about an active rider says the membership must end first', async () => {
      const id = await openRequest(world, { courierId: 'rider-1', kind: 'ERASURE' })
      expect((await world.service.details(id, ADMIN, NOW)).blocked).toEqual([{ reason: 'MEMBERSHIP_ACTIVE', count: 1 }])
    })

    test('the same for a restaurant still enabled', async () => {
      const access = await openRequest(world, { partnerId: 'partner-2', kind: 'ACCESS' })
      const erasure = await openRequest(world, { partnerId: 'partner-2', kind: 'ERASURE' })
      expect((await world.service.details(access, ADMIN, NOW)).blocked).toEqual([])
      expect((await world.service.details(erasure, ADMIN, NOW)).blocked).toEqual([
        { reason: 'RESTAURANT_ENABLED', count: 1 },
      ])
    })

    test("a customer's ACCESS request still counts and records the search, and shows no UNDER_WAY or OPEN_CASE", async () => {
      addCustomer(world)
      const access = await openRequest(world, { kind: 'ACCESS' })
      const details = await world.service.details(access, ADMIN, NOW)
      expect(details.matches).toEqual({ deliveries: 4, quotes: 5, savedCustomers: 2, complaintsAboutThem: 2 })
      expect(details.blocked).toEqual([])
      expect(actionsOf(world, access).map((a) => a.action)).toContain('SEARCHED')

      const erasure = await openRequest(world, { kind: 'ERASURE' })
      expect((await world.service.details(erasure, ADMIN, NOW)).blocked).toEqual([
        { reason: 'UNDER_WAY', count: 1 },
        { reason: 'OPEN_CASE', count: 1 },
      ])
    })
  })

  describe('confirming who is asking (AC-15)', () => {
    test('stamps the request and records IDENTITY_CONFIRMED with the admin', async () => {
      const id = await openRequest(world)
      const request = await world.service.confirmIdentity(id, ADMIN, NOW)
      expect(request.identityConfirmedAt).toEqual(NOW)
      expect(actionsOf(world, id).map((a) => [a.action, a.adminUserId])).toEqual([
        ['OPENED', ADMIN],
        ['IDENTITY_CONFIRMED', ADMIN],
      ])
    })

    test('confirming twice records it once, and keeps the first time', async () => {
      const id = await openRequest(world)
      await world.service.confirmIdentity(id, ADMIN, NOW)
      const later = new Date(NOW.getTime() + 60 * 1000)
      const request = await world.service.confirmIdentity(id, OTHER_ADMIN, later)
      expect(request.identityConfirmedAt).toEqual(NOW)
      expect(actionsOf(world, id).filter((a) => a.action === 'IDENTITY_CONFIRMED')).toHaveLength(1)
    })

    test('the copy and the erase stay locked until then: 409 DATA_REQUEST_IDENTITY', async () => {
      addCustomer(world)
      const id = await openRequest(world)
      const before = JSON.stringify(world.db.tables)
      expect(await refusal(world.service.copy(id, 'json', 'en', ADMIN, NOW))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_IDENTITY',
      })
      expect(await refusal(world.service.erase(id, true, ADMIN, NOW))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_IDENTITY',
      })
      // Nothing was read for a copy, nothing listed or erased.
      expect(world.copies.customerCopy).not.toHaveBeenCalled()
      expect(JSON.stringify(world.db.tables)).toBe(before)
    })
  })

  describe('a closed request (AC-15, AC-20)', () => {
    test('confirm, copy, erase and close again are each refused with 409 DATA_REQUEST_CLOSED', async () => {
      const id = await openRequest(world, { confirmed: true })
      await world.service.close(id, EnumDataRequestOutcome.NOTHING_FOUND, null, ADMIN, NOW)
      const closed = { status: 409, code: 'DATA_REQUEST_CLOSED' }
      expect(await refusal(world.service.confirmIdentity(id, ADMIN, NOW))).toEqual(closed)
      expect(await refusal(world.service.copy(id, 'pdf', 'el', ADMIN, NOW))).toEqual(closed)
      expect(await refusal(world.service.erase(id, true, ADMIN, NOW))).toEqual(closed)
      expect(await refusal(world.service.close(id, EnumDataRequestOutcome.DONE, null, ADMIN, NOW))).toEqual(closed)
      expect(actionsOf(world, id).filter((a) => a.action === 'CLOSED')).toHaveLength(1)
    })
  })

  describe('closing (AC-20)', () => {
    test("stores the outcome and who closed it, erases the customer's phone, and records CLOSED", async () => {
      const id = await openRequest(world)
      const request = await world.service.close(id, EnumDataRequestOutcome.NOTHING_FOUND, null, OTHER_ADMIN, NOW)
      expect(request).toMatchObject({
        status: 'CLOSED',
        outcome: 'NOTHING_FOUND',
        refusalReason: null,
        closedAt: NOW,
        closedByUserId: OTHER_ADMIN,
        phone: null,
      })
      expect(world.db.get('dataRequest', id).phone).toBeNull()
      expect(actionsOf(world, id).map((a) => [a.action, a.adminUserId, a.counts ?? null])).toEqual([
        ['OPENED', ADMIN, null],
        ['CLOSED', OTHER_ADMIN, { waiting: 0 }],
      ])
    })

    test('a refusal with its reason is kept', async () => {
      const id = await openRequest(world)
      const request = await world.service.close(
        id,
        EnumDataRequestOutcome.REFUSED,
        EnumDataRequestRefusalReason.IDENTITY_NOT_CONFIRMED,
        ADMIN,
        NOW
      )
      expect(request).toMatchObject({ outcome: 'REFUSED', refusalReason: 'IDENTITY_NOT_CONFIRMED' })
    })

    test.each([
      ['a refusal with no reason', EnumDataRequestOutcome.REFUSED, null],
      ['DONE with a reason', EnumDataRequestOutcome.DONE, EnumDataRequestRefusalReason.KEPT_BY_LAW],
      ['WITHDRAWN with a reason', EnumDataRequestOutcome.WITHDRAWN, EnumDataRequestRefusalReason.MEMBERSHIP_ACTIVE],
    ])('%s is refused with 400 DATA_REQUEST_OUTCOME, and the request stays open', async (_label, outcome, reason) => {
      const id = await openRequest(world)
      expect(await refusal(world.service.close(id, outcome, reason, ADMIN, NOW))).toEqual({
        status: 400,
        code: 'DATA_REQUEST_OUTCOME',
      })
      expect(world.db.get('dataRequest', id)).toMatchObject({ status: 'OPEN', phone: PHONE })
    })

    test('DONE is refused while records wait (409 DATA_REQUEST_STILL_WAITING); PARTLY_DONE closes it', async () => {
      addCustomer(world)
      const id = await openRequest(world, { confirmed: true })
      const erased = await world.service.erase(id, true, ADMIN, NOW)
      // The delivery under way and the one on an open case wait.
      expect(erased.waiting).toBe(2)

      expect(await refusal(world.service.close(id, EnumDataRequestOutcome.DONE, null, ADMIN, NOW))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_STILL_WAITING',
      })
      expect(world.db.get('dataRequest', id)).toMatchObject({ status: 'OPEN', phone: PHONE })

      const request = await world.service.close(id, EnumDataRequestOutcome.PARTLY_DONE, null, ADMIN, NOW)
      expect(request).toMatchObject({ status: 'CLOSED', outcome: 'PARTLY_DONE', phone: null })
      expect(actionsOf(world, id).find((a) => a.action === 'CLOSED')?.counts).toEqual({ waiting: 2 })
      // The waiting records stay on the list by id: the nightly job finishes them without the phone.
      expect(
        (world.db.tables.erasedRecord ?? [])
          .filter((r) => r.erasedAt === null)
          .map((r) => r.recordId)
          .sort()
      ).toEqual(['d-case', 'd-way'])
    })

    test('every act of a whole request is recorded with its admin, and holds numbers only', async () => {
      addCustomer(world)
      const copy: DataCopy = { subjectKind: 'CUSTOMER', sections: [{ key: 'deliveries', rows: [{ name: 'Eleni' }] }] }
      world.copies.customerCopy.mockResolvedValue(copy)
      const id = await openRequest(world, { phone: SPELLINGS[2] })
      await world.service.details(id, OTHER_ADMIN, NOW)
      await world.service.confirmIdentity(id, ADMIN, NOW)
      await world.service.copy(id, 'json', 'en', OTHER_ADMIN, NOW)
      await world.service.erase(id, true, ADMIN, NOW)
      await world.service.close(id, EnumDataRequestOutcome.PARTLY_DONE, null, OTHER_ADMIN, NOW)

      expect(actionsOf(world, id).map((a) => [a.action, a.adminUserId])).toEqual([
        ['OPENED', ADMIN],
        ['SEARCHED', OTHER_ADMIN],
        ['IDENTITY_CONFIRMED', ADMIN],
        ['DOWNLOADED', OTHER_ADMIN],
        ['ERASED', ADMIN],
        ['CLOSED', OTHER_ADMIN],
      ])
      for (const action of actionsOf(world, id)) {
        for (const value of Object.values((action.counts ?? {}) as Record<string, unknown>)) {
          expect(typeof value).toBe('number')
        }
      }
      expect(recorded(world)).not.toMatch(/691[ -]?\d|Eleni|Papadaki|Iasonos/)
      expect(JSON.stringify(world.db.tables.erasedRecord)).not.toMatch(/691[ -]?\d|Eleni|Papadaki|Iasonos/)
    })
  })

  describe('the copy (AC-16)', () => {
    const riderCopy = (): DataCopy => ({
      subjectKind: 'RIDER',
      language: 'en',
      sections: [
        { key: 'profile', rows: [{ firstName: 'Nikos', lastName: 'Pappas', phone: '+306900000001' }] },
        {
          key: 'deliveries',
          rows: [
            { date: new Date('2026-11-03T10:00:00Z'), restaurant: 'A restaurant', area: 'Κέντρο', total: 450 },
            { date: new Date('2026-11-09T10:00:00Z'), restaurant: 'A restaurant', area: 'Κέντρο', total: 300 },
          ],
        },
        { key: 'chat', rows: [] },
      ],
    })

    beforeEach(() => {
      world.db.add('user', { id: 'u-r1', role: ['COURIER'], email: 'nikos@example.gr', language: 'en' })
      world.db.add('courier', { id: 'rider-1', userId: 'u-r1', firstName: 'Nikos', lastName: 'Pappas' })
      world.copies.riderCopy.mockResolvedValue(riderCopy())
    })

    test('the data file: JSON, every row, a file name with no name in it, recorded as DOWNLOADED with counts only', async () => {
      const id = await openRequest(world, { courierId: 'rider-1', kind: 'ACCESS', confirmed: true })
      const before = JSON.stringify({ ...world.db.tables, dataRequestAction: [] })

      const file = await world.service.copy(id, 'json', 'en', ADMIN, NOW)

      expect(world.copies.riderCopy).toHaveBeenCalledWith('rider-1')
      // A file to save, not an answer: the admin site reads an application/json answer itself and the file would
      // arrive empty. The name still says what it is.
      expect(file.contentType).toBe('application/octet-stream')
      expect(file.filename).toBe('data-copy-rider-2026-12-17.json')
      expect(file.filename).not.toMatch(/Nikos|Pappas|rider-1/)
      const body = JSON.parse(file.body.toString('utf8'))
      expect(body.subject).toBe('RIDER')
      expect(body.madeAt).toBe(NOW.toISOString())
      expect(body.sections.map((s: { key: string }) => s.key)).toEqual(['profile', 'deliveries', 'chat'])
      expect(body.sections[1].rows).toHaveLength(2)

      const downloads = actionsOf(world, id).filter((a) => a.action === 'DOWNLOADED')
      expect(downloads).toEqual([
        expect.objectContaining({ adminUserId: ADMIN, counts: { profile: 1, deliveries: 2, chat: 0 } }),
      ])
      // Nothing is stored: only the record of the download was written.
      expect(JSON.stringify({ ...world.db.tables, dataRequestAction: [] })).toBe(before)
      expect(recorded(world)).not.toMatch(/Nikos|Pappas|6900000001/)
    })

    test('the PDF: a PDF file, named by the kind of person and the Athens day', async () => {
      const id = await openRequest(world, { courierId: 'rider-1', kind: 'ACCESS', confirmed: true })
      // 23:30 UTC on the 17th is the 18th in Athens.
      const lateNight = new Date('2026-12-17T23:30:00Z')
      const file = await world.service.copy(id, 'pdf', 'el', ADMIN, lateNight)
      expect(file.contentType).toBe('application/pdf')
      expect(file.filename).toBe('data-copy-rider-2026-12-18.pdf')
      expect(file.body.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    })

    test.each([
      ['a format that is neither pdf nor json', 'csv', 'el'],
      ['no format', undefined, 'el'],
      ['a format sent twice', ['pdf', 'json'], 'el'],
      ['a language that is neither el nor en', 'pdf', 'fr'],
      ['an empty language', 'json', ''],
    ])('%s is refused with 400 DATA_REQUEST_FORMAT, before anything is read', async (_label, format, language) => {
      const id = await openRequest(world, { courierId: 'rider-1', kind: 'ACCESS', confirmed: true })
      const call = world.service.copy(id, format, language, ADMIN, NOW)
      await expect(call).rejects.toBeInstanceOf(BadRequestException)
      expect(await refusal(world.service.copy(id, format, language, ADMIN, NOW))).toEqual({
        status: 400,
        code: 'DATA_REQUEST_FORMAT',
      })
      expect(world.copies.riderCopy).not.toHaveBeenCalled()
      expect(actionsOf(world, id).filter((a) => a.action === 'DOWNLOADED')).toEqual([])
    })

    test("a customer's copy is read from the rows the search found, in every spelling", async () => {
      addCustomer(world)
      world.copies.customerCopy.mockResolvedValue({ subjectKind: 'CUSTOMER', sections: [] })
      const id = await openRequest(world, { phone: SPELLINGS[0], kind: 'ACCESS', confirmed: true })
      const file = await world.service.copy(id, 'json', undefined, ADMIN, NOW)
      const [ids] = world.copies.customerCopy.mock.calls[0] ?? []
      expect(ids?.deliveryIds.sort()).toEqual(['d-case', 'd-ended', 'd-ended-2', 'd-way'])
      expect(ids?.quoteIds.sort()).toEqual([
        'q-unused',
        'quote-d-case',
        'quote-d-ended',
        'quote-d-ended-2',
        'quote-d-way',
      ])
      expect(ids?.savedCustomerIds.sort()).toEqual(['sc-1', 'sc-2'])
      expect(file.filename).toBe('data-copy-customer-2026-12-17.json')
    })

    test('a copy does not need an ERASURE request: any open, confirmed request gives one', async () => {
      const id = await openRequest(world, { courierId: 'rider-1', kind: 'CORRECTION', confirmed: true })
      await expect(world.service.copy(id, 'json', 'en', ADMIN, NOW)).resolves.toMatchObject({
        contentType: 'application/octet-stream',
        filename: 'data-copy-rider-2026-12-17.json',
      })
    })

    test('a request that does not exist answers 404', async () => {
      await expect(world.service.copy('no-such-request', 'json', 'en', ADMIN, NOW)).rejects.toBeInstanceOf(
        NotFoundException
      )
    })
  })

  test('ConflictException is what each 409 above is thrown as', async () => {
    const id = await openRequest(world)
    await expect(world.service.erase(id, true, ADMIN, NOW)).rejects.toBeInstanceOf(ConflictException)
  })

  // Row 384: the number a request names is stored in the dialable form, however it was typed.
  describe('a phone typed with the extra 0 (row 384)', () => {
    test.each(['+30 (0)691 234 5678', '0030 (0)691 234 5678'])('%j is stored as the one form', async (phone) => {
      const id = await openRequest(world, { phone })
      expect(world.db.get('dataRequest', id).phone).toBe(PHONE)
    })
  })

  // Row 400: once who is asking is confirmed, "could not confirm who was asking" is no longer a reason.
  describe('a refusal reason already ruled out (row 400)', () => {
    const RULED_OUT = EnumDataRequestRefusalReason.IDENTITY_NOT_CONFIRMED
    const close = (id: string, reason: EnumDataRequestRefusalReason) =>
      world.service.close(id, EnumDataRequestOutcome.REFUSED, reason, ADMIN, NOW)

    test('after confirmation it is refused with 409 and its code, and nothing is written', async () => {
      const id = await openRequest(world, { confirmed: true })
      const before = JSON.stringify(world.db.tables)

      expect(await refusal(close(id, RULED_OUT))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_IDENTITY_WAS_CONFIRMED',
      })

      expect(JSON.stringify(world.db.tables)).toBe(before)
    })

    test('before confirmation it is accepted', async () => {
      const id = await openRequest(world)
      await expect(close(id, RULED_OUT)).resolves.toMatchObject({ status: 'CLOSED', refusalReason: RULED_OUT })
    })

    test.each(Object.values(EnumDataRequestRefusalReason).filter((reason) => reason !== RULED_OUT))(
      'after confirmation the reason %s is accepted',
      async (reason) => {
        const id = await openRequest(world, { confirmed: true })
        await expect(close(id, reason)).resolves.toMatchObject({ status: 'CLOSED', refusalReason: reason })
      }
    )

    test('the check reads the locked row: a confirmation that landed just before the lock counts', async () => {
      const id = await openRequest(world)
      // What another admin's confirm leaves for the one who takes the lock next; the unlocked row does not show it.
      jest.spyOn(DataRequestRepository.prototype, 'findLocked').mockResolvedValue({
        ...world.db.get('dataRequest', id),
        identityConfirmedAt: NOW,
      } as never)

      expect(await refusal(close(id, RULED_OUT))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_IDENTITY_WAS_CONFIRMED',
      })
      expect(world.db.get('dataRequest', id).status).toBe('OPEN')
    })
  })
})
