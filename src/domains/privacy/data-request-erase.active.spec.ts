import { Logger } from '@nestjs/common'
import {
  EnumDataRequestActionKind,
  EnumDataRequestKind,
  EnumDataRequestOutcome,
  EnumDataRequestRefusalReason,
  EnumDataRequestStatus,
  EnumUserRole,
} from '@prisma/types'
import { codeForSentence } from 'src/localization/error-sentences'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { CourierAccountRepository } from 'src/persistence/repositories/courier-account.repository'
import { PartnerAvailabilityChangeRepository } from 'src/persistence/repositories/partner-availability-change.repository'
import { DataRequestAdminDto } from 'src/rest-api/data-request/admin/data-request.admin.dto'
import {
  actionsOf,
  addCustomer,
  ADMIN,
  daysAgo,
  NOW,
  openRequest,
  OTHER_ADMIN,
  PHONE,
  recordsOf,
  requestWorld,
  RequestWorld,
} from './data-request-fixtures.spec'
import { addEvent, CUSTOMER_SECRETS, Row } from './privacy-fixtures.spec'

// Spec 0078 (row 46, slice 3), AC-17 to AC-19: erasing on a person's request, and the nightly step that finishes it.
// The real service, repositories and RequestedErasureService on the fake database; the chat is the real
// ChatDomainService over a store that keeps one line per client id, as the real one does. Written from the AC, the
// "Erasing on request, so a cut off run can finish" design note, the Key invariants and the critical scenario
// "Erase now", plus the walkthrough's choice 2 (a quote someone ordered from is blanked, never deleted).

async function refusal(call: Promise<unknown>): Promise<{ status: number; code: string | null }> {
  try {
    await call
  } catch (error) {
    const status = (error as { getStatus?: () => number }).getStatus?.() ?? 0
    return { status, code: codeForSentence((error as Error).message) }
  }
  throw new Error('It was not refused')
}

// Everything pay is made of, the status and the times of each delivery, and every event (Key invariants).
function ledger(world: RequestWorld) {
  const rows = (table: string): Row[] => world.db.tables[table] ?? []
  return {
    deliveries: rows('delivery').map((d) => [
      d.id,
      d.status,
      d.courierId,
      d.partnerId,
      d.pay,
      d.fee,
      d.feePercentage,
      d.totalCost,
      d.totalCompensation,
      d.tips,
      d.createdAt,
      d.orderReference,
    ]),
    quotesOrdered: rows('delivery').map((d) => {
      const quote = world.db.get('deliveryQuote', String(d.deliveryQuoteId))
      return [quote.id, quote.baseFee, quote.distanceFee]
    }),
    events: rows('deliveryEvent').map((e) => [e.id, e.deliveryId, e.type, e.newStatus, e.occurredAt]),
  }
}

// Where the first entry of the log that starts with one of these is, or -1.
const firstOf = (log: string[], ...starts: string[]) =>
  log.findIndex((entry) => starts.some((start) => entry.startsWith(start)))

// Opens two erase requests of one person that nobody runs, and one of each other kind, all confirmed.
async function openEveryKind(world: RequestWorld, person: { courierId?: string; partnerId?: string }) {
  const open = (kind: EnumDataRequestKind) => openRequest(world, { ...person, kind, confirmed: true })
  return {
    erasures: [await open(EnumDataRequestKind.ERASURE), await open(EnumDataRequestKind.ERASURE)] as const,
    others: [
      await open(EnumDataRequestKind.ACCESS),
      await open(EnumDataRequestKind.CORRECTION),
      await open(EnumDataRequestKind.OBJECTION),
    ],
  }
}

// What a return does to one erase request of the person who came back (AC-19, AC-20).
function expectWithdrawn(world: RequestWorld, id: string, adminUserId: string, at: Date): void {
  expect(world.db.get('dataRequest', id)).toMatchObject({
    status: EnumDataRequestStatus.CLOSED,
    outcome: EnumDataRequestOutcome.WITHDRAWN,
    closedByUserId: adminUserId,
    closedAt: at,
  })
  expect(actionsOf(world, id).filter((a) => a.action === EnumDataRequestActionKind.CLOSED)).toEqual([
    expect.objectContaining({ adminUserId, createdAt: at, counts: { waiting: 0 } }),
  ])
}

const CHAT_LINE = {
  el: el.server.chat.SAVED_CUSTOMER_ERASED,
  en: en.server.chat.SAVED_CUSTOMER_ERASED,
}

describe('Erasing on request (spec 0078, AC-17 to AC-19)', () => {
  let world: RequestWorld
  let logged: string[]

  beforeEach(() => {
    logged = []
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...words: unknown[]) => {
        logged.push(words.map(String).join(' '))
      })
    }
    jest.useFakeTimers('modern')
    jest.setSystemTime(NOW)
    world = requestWorld()
  })

  afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
  })

  describe('the checks before anything is erased', () => {
    test('needs confirm === true: anything else is 400 DATA_REQUEST_CONFIRM, and nothing is listed or erased', async () => {
      addCustomer(world)
      const id = await openRequest(world, { confirmed: true })
      const before = JSON.stringify({ ...world.db.tables, dataRequestAction: [] })
      for (const confirm of [undefined, false, 'true', 1, 'yes', {}]) {
        expect(await refusal(world.service.erase(id, confirm, ADMIN, NOW))).toEqual({
          status: 400,
          code: 'DATA_REQUEST_CONFIRM',
        })
      }
      expect(JSON.stringify({ ...world.db.tables, dataRequestAction: [] })).toBe(before)
      expect(actionsOf(world, id).map((a) => a.action)).toEqual(['OPENED', 'IDENTITY_CONFIRMED'])
    })

    test.each(['ACCESS', 'CORRECTION', 'OBJECTION'])(
      'a %s request is not an erasure: 409 DATA_REQUEST_NOT_ERASURE, and nothing is listed',
      async (kind) => {
        addCustomer(world)
        const id = await openRequest(world, { kind, confirmed: true })
        expect(await refusal(world.service.erase(id, true, ADMIN, NOW))).toEqual({
          status: 409,
          code: 'DATA_REQUEST_NOT_ERASURE',
        })
        expect(recordsOf(world, id)).toEqual([])
        expect(world.db.get('delivery', 'd-ended').dropoffName).toBe('Eleni Papadaki')
        expect(world.db.has('savedCustomer', 'sc-1')).toBe(true)
      }
    )
  })

  describe('a customer (AC-17)', () => {
    beforeEach(() => addCustomer(world))

    const erase = async () => {
      const id = await openRequest(world, { confirmed: true })
      return { id, answer: await world.service.erase(id, true, ADMIN, NOW) }
    }

    test('writes every record that holds them on the list first, by type and id only', async () => {
      // Cut off at the very first erase: the list is already whole.
      world.db.failOn = (write) => write === 'erasedRecord.updateMany'
      const { id, answer } = await erase()
      const listed = recordsOf(world, id).map((r) => `${r.recordType} ${r.recordId}`)
      expect(listed.sort()).toEqual(
        [
          'DELIVERY d-case',
          'DELIVERY d-ended',
          'DELIVERY d-ended-2',
          'DELIVERY d-way',
          'QUOTE q-unused',
          'QUOTE quote-d-case',
          'QUOTE quote-d-ended',
          'QUOTE quote-d-ended-2',
          'QUOTE quote-d-way',
          'SAVED_CUSTOMER sc-1',
          'SAVED_CUSTOMER sc-2',
        ].sort()
      )
      expect(answer).toEqual({ erased: 0, waiting: 11 })
      // The other person with the same last digits is not on it.
      expect(listed.join(' ')).not.toMatch(/d-other|sc-us/)
    })

    test('an ended delivery with no open case loses its customer; pay, status, rider, times and events stay', async () => {
      const before = ledger(world)
      const { answer } = await erase()

      for (const id of ['d-ended', 'd-ended-2']) {
        const delivery = world.db.get('delivery', id)
        expect(delivery.customerErasedAt).toEqual(NOW)
        const quote = world.db.get('deliveryQuote', `quote-${id}`)
        for (const secret of CUSTOMER_SECRETS) {
          if (secret === '6912345678' || secret === 'Iasonos' || secret.startsWith('39.') || secret.startsWith('22.'))
            continue
          expect(JSON.stringify([delivery, quote])).not.toContain(secret)
        }
        expect(JSON.stringify([delivery, quote])).not.toMatch(/691\s?234\s?5678|6912345678/)
      }
      expect(ledger(world)).toEqual(before)
      // 2 deliveries, 5 quotes (one deleted, four blanked) and 2 saved customers; 2 deliveries wait.
      expect(answer).toEqual({ erased: 9, waiting: 2 })
    })

    test('the words and photos of its closed cases, and the notes on its events, go too; another delivery keeps its own', async () => {
      await erase()

      const closed = world.db.get('complaint', 'c-closed')
      expect(closed).toMatchObject({ text: '', riderReply: null, outcome: null, photoKey: null, textErasedAt: NOW })
      // A closed case about the rider on the same delivery is erased as well: its words name the customer.
      expect(world.db.get('complaint', 'c-rider')).toMatchObject({ text: '', textErasedAt: NOW })
      // The finding stays.
      expect(closed.finding).toBe('NOT_UPHELD')
      // The photo was deleted from storage while the complaint still named it, so no photo is left that no row names.
      expect(world.photosDeleted).toEqual([{ key: 'complaints/c-closed.jpg', stillNamed: true }])

      const note = world.db.get('deliveryEvent', 'n-ended')
      expect(JSON.stringify(note)).not.toContain('side door')
      expect(note.messageCode).toBeTruthy()

      // The other person's case and note are untouched.
      expect(world.db.get('complaint', 'c-other')).toMatchObject({ text: 'John was kind', textErasedAt: null })
      expect(JSON.stringify(world.db.get('deliveryEvent', 'n-other'))).toContain('John asked for the back door')
      expect(world.db.get('delivery', 'd-other')).toMatchObject({ dropoffName: 'John Smith', customerErasedAt: null })
    })

    test('an unused quote is deleted; a quote an order was made from is blanked and never deleted', async () => {
      await erase()
      expect(world.db.has('deliveryQuote', 'q-unused')).toBe(false)
      for (const id of ['d-ended', 'd-ended-2', 'd-way', 'd-case']) {
        expect(world.db.has('delivery', id)).toBe(true)
        expect(world.db.get('deliveryQuote', `quote-${id}`)).toMatchObject({
          dropoffName: null,
          dropoffPhoneNumber: null,
        })
      }
      // The other person's quote keeps its details.
      expect(world.db.get('deliveryQuote', 'quote-d-other').dropoffName).toBe('John Smith')
    })

    test('a quote already gone is marked erased, not failed', async () => {
      world.db.failOn = (write) => write === 'erasedRecord.updateMany'
      const { id } = await erase()
      world.db.failOn = null
      world.db.tables.deliveryQuote = (world.db.tables.deliveryQuote ?? []).filter((q) => q.id !== 'q-unused')
      await world.erasure.eraseWaiting(null, NOW)
      expect(recordsOf(world, id).find((r) => r.recordId === 'q-unused')?.erasedAt).toEqual(NOW)
    })

    test('each restaurant that saved them loses the entry and gets one chat line, in its language, with no name or number', async () => {
      await erase()
      expect(world.db.has('savedCustomer', 'sc-1')).toBe(false)
      expect(world.db.has('savedCustomer', 'sc-2')).toBe(false)
      // The other person saved at partner-1 stays.
      expect(world.db.has('savedCustomer', 'sc-us')).toBe(true)

      expect(world.chat.linesOf('partner-1').map((m) => [m.body, m.senderKind, m.senderUserId])).toEqual([
        [CHAT_LINE.el, 'SYSTEM', null],
      ])
      expect(world.chat.linesOf('partner-2').map((m) => [m.body, m.senderKind])).toEqual([[CHAT_LINE.en, 'SYSTEM']])
      expect(world.chat.messages).toHaveLength(2)
      for (const line of world.chat.messages) {
        expect(line.body).not.toMatch(/Eleni|Papadaki|\d/)
        expect(line.deliveryId).toBeNull()
      }
      // Each line went out live once.
      expect(world.sent).toHaveBeenCalledTimes(2)
    })

    test('a run cut off after the line and before the delete sends nothing twice when it is finished', async () => {
      world.db.failOn = (write, where) => write === 'savedCustomer.deleteMany' && where.id === 'sc-1'
      const { id, answer } = await erase()
      // One record failed; the others went (one failing record never stops the rest).
      expect(world.db.has('savedCustomer', 'sc-1')).toBe(true)
      expect(world.db.has('savedCustomer', 'sc-2')).toBe(false)
      expect(world.db.get('delivery', 'd-ended').customerErasedAt).toEqual(NOW)
      expect(answer).toEqual({ erased: 8, waiting: 3 })
      expect(world.chat.linesOf('partner-1')).toHaveLength(1)

      world.db.failOn = null
      await world.erasure.eraseWaiting(null, NOW)

      expect(world.db.has('savedCustomer', 'sc-1')).toBe(false)
      expect(world.chat.linesOf('partner-1')).toHaveLength(1)
      expect(world.chat.linesOf('partner-2')).toHaveLength(1)
      expect(world.sent).toHaveBeenCalledTimes(2)
      expect(recordsOf(world, id).find((r) => r.recordId === 'sc-1')?.erasedAt).toEqual(NOW)
    })

    test('the restaurant hears first: when its line cannot be written, the entry stays until it can', async () => {
      world.chat.failFor = 'partner-1'
      const { id } = await erase()
      expect(world.db.has('savedCustomer', 'sc-1')).toBe(true)
      expect(recordsOf(world, id).find((r) => r.recordId === 'sc-1')?.erasedAt).toBeNull()

      world.chat.failFor = null
      await world.erasure.eraseWaiting(null, NOW)
      expect(world.chat.linesOf('partner-1')).toHaveLength(1)
      expect(world.db.has('savedCustomer', 'sc-1')).toBe(false)
    })

    test('a delivery under way, and one with an open case, wait; the nightly step erases each once it has ended', async () => {
      const { id } = await erase()
      expect(world.db.get('delivery', 'd-way')).toMatchObject({ dropoffName: 'Eleni Papadaki', customerErasedAt: null })
      expect(world.db.get('delivery', 'd-case')).toMatchObject({
        dropoffName: 'Eleni Papadaki',
        customerErasedAt: null,
      })
      // The open case keeps its words while it is open.
      expect(world.db.get('complaint', 'c-open').text).toBe('Eleni shouted at the rider')

      // A night with nothing ended yet: they still wait.
      expect(await world.erasure.eraseWaiting(null, NOW)).toBe(0)
      expect(world.db.get('delivery', 'd-way').customerErasedAt).toBeNull()

      // The ride ends, and the case is decided.
      const later = new Date(NOW.getTime() + 2 * 3600 * 1000)
      jest.setSystemTime(later)
      Object.assign(world.db.get('delivery', 'd-way'), { status: 'DROPPED_OFF' })
      addEvent(world.db, 'd-way-ended', 'd-way', later, { newStatus: 'DROPPED_OFF' })
      Object.assign(world.db.get('complaint', 'c-open'), {
        status: 'DECIDED',
        finding: 'NOT_UPHELD',
        outcome: 'Fine',
        decidedAt: later,
      })

      const night = new Date(later.getTime() + 3600 * 1000)
      expect(await world.erasure.eraseWaiting(null, night)).toBe(2)
      expect(world.db.get('delivery', 'd-way')).toMatchObject({ dropoffName: '', customerErasedAt: night })
      expect(world.db.get('delivery', 'd-case')).toMatchObject({ dropoffName: '', customerErasedAt: night })
      expect(world.db.get('complaint', 'c-open')).toMatchObject({ text: '', textErasedAt: night })
      expect(recordsOf(world, id).filter((r) => r.erasedAt === null)).toEqual([])
      expect(await world.service.details(id, ADMIN, night)).toMatchObject({ records: { erased: 11, waiting: 0 } })

      // A second night finds nothing more.
      expect(await world.erasure.eraseWaiting(null, night)).toBe(0)
    })

    test('the nightly step throws at the end when a record failed, after trying every other one, and logs ids only', async () => {
      const failSc1 = (write: string, where: Record<string, unknown>) =>
        write === 'savedCustomer.deleteMany' && where.id === 'sc-1'
      world.db.failOn = failSc1
      await erase()
      // The ride ends meanwhile; sc-1 still can't be deleted.
      Object.assign(world.db.get('delivery', 'd-way'), { status: 'DROPPED_OFF' })
      addEvent(world.db, 'd-way-ended', 'd-way', NOW, { newStatus: 'DROPPED_OFF' })
      logged = []

      await expect(world.erasure.eraseWaiting(null, NOW)).rejects.toThrow(
        '1 requested records could not be erased; 1 were'
      )

      expect(world.db.get('delivery', 'd-way').customerErasedAt).toEqual(NOW)
      expect(world.db.has('savedCustomer', 'sc-1')).toBe(true)
      expect(logged.join('\n')).toMatch(/SAVED_CUSTOMER sc-1/)
      expect(logged.join('\n')).not.toMatch(/691|Eleni|Papadaki/)
    })

    // Review major (17 Dec): the act is on record with the list, in the same transaction, before anything is erased.
    test('the ERASED act is recorded once, with the admin and how many records were listed', async () => {
      const { id } = await erase()
      const acts = actionsOf(world, id).filter((a) => a.action === 'ERASED')
      expect(acts).toEqual([expect.objectContaining({ adminUserId: ADMIN, counts: { listed: 11 } })])
    })

    test('the act is written in the listing transaction, before the first record is erased', async () => {
      await erase()
      const log = world.db.log
      const act = log.indexOf('dataRequestAction.create', log.lastIndexOf('erasedRecord.upsert'))
      const commit = log.indexOf('commit', log.lastIndexOf('erasedRecord.upsert'))
      expect(act).toBeGreaterThan(log.lastIndexOf('erasedRecord.upsert'))
      expect(act).toBeLessThan(commit)
      // Nothing was erased before that commit.
      const erasing = log.findIndex((write) =>
        /^(delivery\.update|savedCustomer\.deleteMany|deliveryQuote\.)/.test(write)
      )
      expect(erasing).toBeGreaterThan(commit)
    })

    test('the act is on record even when every record then fails to be erased', async () => {
      jest.spyOn(world.erasure, 'eraseWaiting').mockRejectedValue(new Error('the database went away'))
      const { id, answer } = await erase()
      expect(answer).toEqual({ erased: 0, waiting: 11 })
      expect(
        actionsOf(world, id)
          .filter((a) => a.action === 'ERASED')
          .map((a) => a.counts)
      ).toEqual([{ listed: 11 }])
    })

    test('a listing that fails leaves neither the list nor the act', async () => {
      world.db.failOn = (write, where) => write === 'erasedRecord.upsert' && JSON.stringify(where).includes('sc-2')
      const id = await openRequest(world, { confirmed: true })
      await expect(world.service.erase(id, true, ADMIN, NOW)).rejects.toThrow('the database went away')
      expect(recordsOf(world, id)).toEqual([])
      expect(actionsOf(world, id).filter((a) => a.action === 'ERASED')).toEqual([])
      expect(world.db.get('delivery', 'd-ended').customerErasedAt).toBeNull()
    })

    test('the listing gets a longer time limit: 60 seconds', async () => {
      const inTransaction = jest.spyOn(world.requests, 'inTransaction')
      await erase()
      const listing = inTransaction.mock.calls.find((call) => call[1] !== undefined)
      expect(listing?.[1]).toBe(60_000)
    })

    // Review minor 7.
    describe('records the nightly job got to first, or that are gone', () => {
      const listOnly = async (records: { recordType: 'DELIVERY'; recordId: string }[]) => {
        const id = await openRequest(world, { confirmed: true })
        await world.requests.inTransaction((tx) => world.requests.addRecords(id, records, tx))
        return id
      }

      test('a listed delivery the nightly job already erased is marked erased, and its closed cases still lose their words', async () => {
        const id = await listOnly([{ recordType: 'DELIVERY', recordId: 'd-ended' }])
        const earlier = daysAgo(1)
        Object.assign(world.db.get('delivery', 'd-ended'), { customerErasedAt: earlier, dropoffName: '' })

        expect(await world.erasure.eraseWaiting(id, NOW)).toBe(1)

        expect(recordsOf(world, id)[0]?.erasedAt).toEqual(NOW)
        // Not erased again.
        expect(world.db.get('delivery', 'd-ended').customerErasedAt).toEqual(earlier)
        expect(world.db.get('complaint', 'c-closed')).toMatchObject({ text: '', photoKey: null, textErasedAt: NOW })
        expect(world.photosDeleted).toEqual([{ key: 'complaints/c-closed.jpg', stillNamed: true }])
        expect(JSON.stringify(world.db.get('deliveryEvent', 'n-ended'))).not.toContain('side door')
      })

      test('a listed delivery deleted meanwhile is marked erased, not failed', async () => {
        const id = await listOnly([{ recordType: 'DELIVERY', recordId: 'd-ended' }])
        world.db.tables.delivery = (world.db.tables.delivery ?? []).filter((d) => d.id !== 'd-ended')

        expect(await world.erasure.eraseWaiting(id, NOW)).toBe(1)
        expect(recordsOf(world, id)[0]?.erasedAt).toEqual(NOW)
      })
    })

    test('a record an earlier request listed moves to the newer one and waits again', async () => {
      const first = await openRequest(world, { confirmed: true })
      await world.service.erase(first, true, ADMIN, NOW)
      await world.service.close(first, 'PARTLY_DONE' as never, null, ADMIN, NOW)
      const erasedBefore = recordsOf(world, first).find((r) => r.recordId === 'd-ended')
      expect(erasedBefore?.erasedAt).toEqual(NOW)

      const second = await openRequest(world, { confirmed: true })
      const later = new Date(NOW.getTime() + 3600 * 1000)
      await world.requests.inTransaction((tx) =>
        world.requests.addRecords(second, [{ recordType: 'DELIVERY' as never, recordId: 'd-ended' }], tx)
      )
      // The same row, now the newer request's, and waiting again.
      const moved = (world.db.tables.erasedRecord ?? []).filter((r) => r.recordId === 'd-ended')
      expect(moved).toEqual([expect.objectContaining({ id: erasedBefore?.id, requestId: second, erasedAt: null })])
      // The waiting ones the first request left (under way, open case) move with a second erase too.
      await world.service.erase(second, true, ADMIN, later)
      expect(recordsOf(world, second).map((r) => r.recordId)).toEqual(expect.arrayContaining(['d-way', 'd-case']))
      expect(recordsOf(world, first).map((r) => r.recordId)).not.toContain('d-way')
    })

    // Row 296: only a rider or a restaurant is locked before the request; a customer has no row of their own.
    test('locks the request and no rider or restaurant', async () => {
      const id = await openRequest(world, { confirmed: true })
      world.db.log = []
      await world.service.erase(id, true, ADMIN, NOW)
      expect(world.db.log).toContain(`lock DataRequest ${id}`)
      expect(firstOf(world.db.log, 'lock ')).toBe(world.db.log.indexOf(`lock DataRequest ${id}`))
      expect(world.db.log.filter((entry) => /^lock (Courier|Partner) /.test(entry))).toEqual([])
    })

    test('the phone is the one on the request: nothing of another person is touched', async () => {
      const other = world.db.get('delivery', 'd-other')
      const before = JSON.stringify(other)
      const { id } = await erase()
      expect(JSON.stringify(world.db.get('delivery', 'd-other'))).toBe(before)
      // The request keeps the phone until it closes (AC-20).
      expect(world.db.get('dataRequest', id).phone).toBe(PHONE)
    })
  })

  describe('a rider (AC-18)', () => {
    const addRider = (id: string, extra: Partial<Row> = {}, role: string[] = ['COURIER']) => {
      world.db.add('user', {
        id: `user-${id}`,
        role,
        email: `${id}@example.gr`,
        username: `${id}-name`,
        password: 'hash',
        credentialsChangedAt: null,
        language: 'el',
      })
      world.db.add('courier', {
        id,
        userId: `user-${id}`,
        firstName: 'Nikos',
        lastName: 'Pappas',
        phoneNumber: '+306900000001',
        emergencyContactName: null,
        emergencyContactPhone: null,
        currentLocation: null,
        currentLocationAt: null,
        deactivatedAt: daysAgo(3),
        personalErasedAt: null,
        ...extra,
      })
      world.db.add('chatThread', { id: `thread-${id}`, courierId: id, partnerId: null })
      world.db.add('locationNote', { id: `note-${id}`, courierId: id, locationId: null, note: 'Dog in the yard' })
      world.db.add('comment', { id: `comment-${id}`, courierId: id, text: 'Nice street' })
      // Each rider flags and likes the other's note; the rider's own flag reason is their own text.
      const other = id === 'rider-1' ? 'rider-2' : 'rider-1'
      world.db.add('locationNoteFlag', {
        id: `flag-by-${id}`,
        locationNoteId: `note-${other}`,
        courierId: id,
        reason: `Wrong, says ${id}`,
      })
      world.db.add('locationNoteReaction', {
        id: `like-by-${id}`,
        locationNoteId: `note-${other}`,
        courierId: id,
        reaction: 'LIKE',
      })
      world.db.add('courierAccountChange', {
        id: `change-${id}`,
        courierId: id,
        kind: 'FIELD_EDITED',
        field: 'phoneNumber',
        oldValue: '+306900000009',
        newValue: '+306900000001',
        reason: 'New phone, said his wife Maria',
      })
      world.db.add('delivery', {
        id: `job-${id}`,
        courierId: id,
        pay: 350,
        totalCompensation: 450,
        status: 'DROPPED_OFF',
      })
    }

    test('refused while they are a member: 409 DATA_REQUEST_RIDER_ACTIVE, and nothing is erased', async () => {
      addRider('rider-1', { deactivatedAt: null })
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })
      const before = JSON.stringify({ ...world.db.tables, dataRequestAction: [] })
      expect(await refusal(world.service.erase(id, true, ADMIN, NOW))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_RIDER_ACTIVE',
      })
      expect(JSON.stringify({ ...world.db.tables, dataRequestAction: [] })).toBe(before)
      // The page says why: the membership must end first.
      expect((await world.service.details(id, ADMIN, NOW)).blocked).toEqual([{ reason: 'MEMBERSHIP_ACTIVE', count: 1 }])
    })

    test('for a deactivated rider: their thread, notes, comments, login and account change values go at once', async () => {
      addRider('rider-1')
      addRider('rider-2')
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })
      const answer = await world.service.erase(id, true, ADMIN, NOW)

      expect(world.db.has('chatThread', 'thread-rider-1')).toBe(false)
      expect(world.db.has('locationNote', 'note-rider-1')).toBe(false)
      expect(world.db.has('comment', 'comment-rider-1')).toBe(false)
      expect(world.db.get('user', 'user-rider-1')).toMatchObject({
        email: null,
        username: null,
        password: null,
        credentialsChangedAt: NOW,
      })
      expect(world.db.get('courierAccountChange', 'change-rider-1')).toMatchObject({
        kind: 'FIELD_EDITED',
        field: 'phoneNumber',
        oldValue: null,
        newValue: null,
        reason: null,
      })
      // Name, phone and pay wait for the record period (AC-11).
      expect(world.db.get('courier', 'rider-1')).toMatchObject({ firstName: 'Nikos', phoneNumber: '+306900000001' })
      expect(world.db.get('delivery', 'job-rider-1')).toMatchObject({ pay: 350, totalCompensation: 450 })

      // Another rider keeps everything.
      expect(world.db.has('chatThread', 'thread-rider-2')).toBe(true)
      expect(world.db.has('locationNote', 'note-rider-2')).toBe(true)
      expect(world.db.has('comment', 'comment-rider-2')).toBe(true)
      expect(world.db.get('user', 'user-rider-2').email).toBe('rider-2@example.gr')
      expect(world.db.get('courierAccountChange', 'change-rider-2').reason).toBe('New phone, said his wife Maria')

      expect(answer).toEqual({ erased: 0, waiting: 1 })
      expect(recordsOf(world, id).map((r) => [r.recordType, r.recordId, r.erasedAt])).toEqual([
        ['COURIER', 'rider-1', null],
      ])
      expect(
        actionsOf(world, id)
          .filter((a) => a.action === 'ERASED')
          .map((a) => [a.adminUserId, a.counts])
      ).toEqual([[ADMIN, { chatThreads: 1, addressNotes: 1, flags: 1, comments: 1, accountChanges: 1, login: 1 }]])
    })

    test("their own flags on other riders' notes go; their likes stay; another rider's flags stay", async () => {
      addRider('rider-1')
      addRider('rider-2')
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })
      await world.service.erase(id, true, ADMIN, NOW)

      expect(world.db.has('locationNoteFlag', 'flag-by-rider-1')).toBe(false)
      expect(world.db.has('locationNoteReaction', 'like-by-rider-1')).toBe(true)
      // Another rider's own flag on a note that stays (rider-2's on rider-1's went with that note).
      expect(world.db.has('locationNote', 'note-rider-2')).toBe(true)
      expect(world.db.get('locationNoteReaction', 'like-by-rider-1').locationNoteId).toBe('note-rider-2')
    })

    test("another rider's flag on a note that stays is untouched", async () => {
      addRider('rider-1')
      addRider('rider-2')
      world.db.add('locationNote', { id: 'note-third', courierId: 'rider-3', locationId: null, note: 'Steep ramp' })
      world.db.add('locationNoteFlag', {
        id: 'flag-by-rider-2-on-third',
        locationNoteId: 'note-third',
        courierId: 'rider-2',
        reason: 'Gone now',
      })
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })
      await world.service.erase(id, true, ADMIN, NOW)
      expect(world.db.get('locationNoteFlag', 'flag-by-rider-2-on-third').reason).toBe('Gone now')
      expect(world.db.has('locationNote', 'note-rider-2')).toBe(true)
    })

    test('a failure inside the erase rolls back the erase, its record and its act together', async () => {
      addRider('rider-1')
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })
      world.db.failOn = (write) => write === 'dataRequestAction.create'
      await expect(world.service.erase(id, true, ADMIN, NOW)).rejects.toThrow('the database went away')

      expect(world.db.get('user', 'user-rider-1').email).toBe('rider-1@example.gr')
      expect(world.db.has('chatThread', 'thread-rider-1')).toBe(true)
      expect(world.db.has('locationNoteFlag', 'flag-by-rider-1')).toBe(true)
      expect(recordsOf(world, id)).toEqual([])
      expect(actionsOf(world, id).filter((a) => a.action === 'ERASED')).toEqual([])

      // Tried again, all three are there.
      world.db.failOn = null
      await world.service.erase(id, true, ADMIN, NOW)
      expect(world.db.get('user', 'user-rider-1').email).toBeNull()
      expect(recordsOf(world, id).map((r) => r.recordType)).toEqual(['COURIER'])
      expect(actionsOf(world, id).filter((a) => a.action === 'ERASED')).toHaveLength(1)
    })

    test('a rider who is also an admin keeps the login they sign in with', async () => {
      addRider('rider-1', {}, ['COURIER', 'ADMIN'])
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })
      await world.service.erase(id, true, ADMIN, NOW)
      expect(world.db.get('user', 'user-rider-1')).toMatchObject({ email: 'rider-1@example.gr', password: 'hash' })
      expect(world.db.has('chatThread', 'thread-rider-1')).toBe(false)
      expect(actionsOf(world, id).find((a) => a.action === 'ERASED')?.counts).toMatchObject({ login: 0 })
    })

    // Row 296 (a): the erase runs inside the same transaction that locks the open request.
    test('hands the locking transaction client (not the plain client) to eraseRiderNow', async () => {
      addRider('rider-1')
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })
      // Wrap the real tx in a distinct object so we can prove eraseRiderNow received that exact transaction client.
      const distinctTx = Object.create(world.db.prisma)
      const originalInTx = world.requests.inTransaction.bind(world.requests)
      jest.spyOn(world.requests, 'inTransaction').mockImplementation((work, timeout) =>
        originalInTx(() => work(distinctTx), timeout)
      )
      const eraseSpy = jest.spyOn(world.subjects, 'eraseRiderNow')

      await world.service.erase(id, true, ADMIN, NOW)

      expect(eraseSpy).toHaveBeenCalledTimes(1)
      expect(eraseSpy.mock.calls[0]?.[2]).toBe(distinctTx)
    })

    // Row 296 (a): if another admin closes or refuses the request before the lock is taken, 409 and nobody is erased.
    test('a request closed or refused before the lock is taken answers 409 and erases nobody', async () => {
      addRider('rider-1', { emergencyContactName: 'Maria', emergencyContactPhone: '+306922222222' })
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })
      world.db.onLock = (table, rowId) => {
        if (table === 'DataRequest' && rowId === id) {
          Object.assign(world.db.get('dataRequest', id), {
            status: EnumDataRequestStatus.CLOSED,
            outcome: EnumDataRequestOutcome.REFUSED,
            refusalReason: EnumDataRequestRefusalReason.KEPT_BY_LAW,
            closedAt: NOW,
          })
        }
      }

      expect(await refusal(world.service.erase(id, true, ADMIN, NOW))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_CLOSED',
      })
      expect(world.db.get('user', 'user-rider-1').email).toBe('rider-1@example.gr')
      expect(world.db.has('chatThread', 'thread-rider-1')).toBe(true)
      expect(world.db.has('locationNote', 'note-rider-1')).toBe(true)
      expect(world.db.get('courier', 'rider-1').emergencyContactName).toBe('Maria')
      expect(recordsOf(world, id)).toEqual([])
      expect(actionsOf(world, id).filter((a) => a.action === 'ERASED')).toEqual([])
    })

    // Row 296 (a), review nit: fails when the erase runs outside the locking transaction. Another admin blocked on
    // DataRequest FOR UPDATE closes the request the instant the locking transaction commits; the erase must already
    // have locked and erased the rider inside that one transaction before the lock is ever released.
    test('holds the request lock through the erase so a close waiting on the lock cannot slip in before the erase', async () => {
      addRider('rider-1')
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })
      const originalInTx = world.requests.inTransaction.bind(world.requests)
      jest.spyOn(world.requests, 'inTransaction').mockImplementationOnce(async (work, timeout) => {
        const result = await originalInTx(work, timeout)
        Object.assign(world.db.get('dataRequest', id), {
          status: EnumDataRequestStatus.CLOSED,
          outcome: EnumDataRequestOutcome.REFUSED,
          refusalReason: EnumDataRequestRefusalReason.KEPT_BY_LAW,
          closedAt: NOW,
        })
        return result
      })
      let statusWhenRiderLocked: unknown = null
      world.db.onLock = (table, rowId) => {
        if (table === 'Courier' && rowId === 'rider-1') {
          statusWhenRiderLocked = world.db.get('dataRequest', id).status
        }
      }
      world.db.log = []

      await world.service.erase(id, true, ADMIN, NOW)

      expect(statusWhenRiderLocked).toBe(EnumDataRequestStatus.OPEN)
      expect(world.db.log.filter((entry) => entry === 'begin')).toHaveLength(1)
      // The rider's own row first, as a return takes it; then the request; then the erase, all before the commit.
      const riderLock = world.db.log.indexOf('lock Courier rider-1')
      const requestLock = world.db.log.indexOf(`lock DataRequest ${id}`)
      const loginErased = world.db.log.indexOf('user.update')
      const commit = world.db.log.indexOf('commit')
      expect(riderLock).toBeGreaterThan(-1)
      expect(requestLock).toBeGreaterThan(riderLock)
      expect(loginErased).toBeGreaterThan(requestLock)
      expect(commit).toBeGreaterThan(loginErased)
    })

    // Row 296 (review): reactivating a rider closes their open erasure request as WITHDRAWN (with that admin, that
    // moment, and one CLOSED action), leaving ACCESS and other riders' requests untouched; after the return that
    // request can never be erased from again (409 DATA_REQUEST_CLOSED).
    test('after a rider is reactivated, their old erasure request is closed as WITHDRAWN and cannot be erased again (409 DATA_REQUEST_CLOSED)', async () => {
      addRider('rider-1')
      addRider('rider-2')
      const erasureId = await openRequest(world, { courierId: 'rider-1', confirmed: true })
      const accessId = await openRequest(world, {
        kind: EnumDataRequestKind.ACCESS,
        courierId: 'rider-1',
        confirmed: true,
      })
      const otherId = await openRequest(world, { courierId: 'rider-2', confirmed: true })

      await world.service.erase(erasureId, true, ADMIN, NOW)
      await world.service.erase(otherId, true, ADMIN, NOW)

      const returnedAt = new Date(NOW.getTime() + 60 * 60 * 1000)
      jest.setSystemTime(returnedAt)
      const accounts = new CourierAccountRepository(world.db.prisma)
      world.db.log = []
      const outcome = await accounts.reactivate('rider-1', OTHER_ADMIN, 'Returned', returnedAt, 'rider1-back@coop.gr')
      expect(outcome).toEqual({ outcome: 'DONE', userId: 'user-rider-1' })

      // The rider's row is the first thing locked, and no request is locked or written before it.
      const riderLock = world.db.log.indexOf('lock Courier rider-1')
      expect(riderLock).toBeGreaterThan(-1)
      expect(firstOf(world.db.log, 'lock ')).toBe(riderLock)
      expect(firstOf(world.db.log, 'lock DataRequest', 'dataRequest.')).toBeGreaterThan(riderLock)

      expect(world.db.get('dataRequest', erasureId)).toMatchObject({
        status: EnumDataRequestStatus.CLOSED,
        outcome: EnumDataRequestOutcome.WITHDRAWN,
        closedByUserId: OTHER_ADMIN,
        closedAt: returnedAt,
      })
      expect(
        actionsOf(world, erasureId).filter((a) => a.action === EnumDataRequestActionKind.CLOSED)
      ).toEqual([expect.objectContaining({ adminUserId: OTHER_ADMIN, counts: { waiting: 0 } })])

      // ACCESS request for the same rider and another rider's erasure request are untouched.
      expect(world.db.get('dataRequest', accessId).status).toBe(EnumDataRequestStatus.OPEN)
      expect(world.db.get('dataRequest', otherId).status).toBe(EnumDataRequestStatus.OPEN)

      // Even if the rider leaves again later, erasing from that old request is refused (409 DATA_REQUEST_CLOSED).
      world.db.get('courier', 'rider-1').deactivatedAt = returnedAt
      world.db.add('chatThread', { id: 'thread-rider-1-new', courierId: 'rider-1', partnerId: null })
      expect(await refusal(world.service.erase(erasureId, true, ADMIN, returnedAt))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_CLOSED',
      })
      expect(world.db.has('chatThread', 'thread-rider-1-new')).toBe(true)
      expect(world.db.get('user', 'user-rider-1').email).toBe('rider1-back@coop.gr')
    })

    // Row 296, agy's review: the erase first waits for the rider's row, and another admin can close the request while it
    // does. So the request is read again once it is locked itself.
    test('a request closed while the erase waited for the rider answers 409 and erases nobody', async () => {
      addRider('rider-1')
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })
      let waited = false
      world.db.onLock = (table, rowId) => {
        if (table === 'Courier' && rowId === 'rider-1' && !waited) {
          waited = true
          Object.assign(world.db.get('dataRequest', id), {
            status: EnumDataRequestStatus.CLOSED,
            outcome: EnumDataRequestOutcome.WITHDRAWN,
            closedAt: NOW,
            closedByUserId: OTHER_ADMIN,
          })
        }
      }

      expect(await refusal(world.service.erase(id, true, ADMIN, NOW))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_CLOSED',
      })
      expect(waited).toBe(true)
      expect(world.db.get('user', 'user-rider-1')).toMatchObject({ email: 'rider-1@example.gr', password: 'hash' })
      expect(world.db.has('chatThread', 'thread-rider-1')).toBe(true)
      expect(world.db.has('locationNote', 'note-rider-1')).toBe(true)
      expect(recordsOf(world, id)).toEqual([])
      expect(actionsOf(world, id).filter((a) => a.action === 'ERASED')).toEqual([])
    })

    // Agy's review, finding 2: a request nobody had run yet must not be run on a rider who came back and left again.
    test('a return closes every open erase request never run; the other kinds and other riders stay open; none can be run later', async () => {
      addRider('rider-1')
      addRider('rider-2')
      const { erasures, others } = await openEveryKind(world, { courierId: 'rider-1' })
      const otherRider = await openRequest(world, { courierId: 'rider-2', confirmed: true })
      const returnedAt = new Date(NOW.getTime() + 60 * 60 * 1000)
      jest.setSystemTime(returnedAt)

      const accounts = new CourierAccountRepository(world.db.prisma)
      expect(await accounts.reactivate('rider-1', OTHER_ADMIN, null, returnedAt)).toMatchObject({ outcome: 'DONE' })

      for (const id of erasures) expectWithdrawn(world, id, OTHER_ADMIN, returnedAt)
      expect(world.db.tables.erasedRecord).toEqual([])
      for (const id of [...others, otherRider]) {
        expect(world.db.get('dataRequest', id)).toMatchObject({ status: 'OPEN', outcome: null, closedAt: null })
        expect(actionsOf(world, id).filter((a) => a.action === 'CLOSED')).toEqual([])
      }

      // The rider leaves again without asking for anything: neither old request can erase them.
      world.db.get('courier', 'rider-1').deactivatedAt = returnedAt
      for (const id of erasures) {
        expect(await refusal(world.service.erase(id, true, ADMIN, returnedAt))).toEqual({
          status: 409,
          code: 'DATA_REQUEST_CLOSED',
        })
      }
      expect(world.db.get('user', 'user-rider-1').email).toBe('rider-1@example.gr')
      expect(world.db.has('chatThread', 'thread-rider-1')).toBe(true)
    })

    // Agy's review, finding 1: a first erase can commit while the return waits for the rider's row. What it wrote must be
    // seen, so nothing about requests is read before that lock.
    test('an erase that finished while the return waited for the rider is settled and its request closed', async () => {
      addRider('rider-1')
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })
      const returnedAt = new Date(NOW.getTime() + 60 * 60 * 1000)
      jest.setSystemTime(returnedAt)
      world.db.onLock = (table, rowId) => {
        if (table !== 'Courier' || rowId !== 'rider-1' || world.db.has('erasedRecord', 'er-meanwhile')) return
        Object.assign(world.db.get('user', 'user-rider-1'), { email: null, username: null, password: null })
        world.db.add('erasedRecord', {
          id: 'er-meanwhile',
          requestId: id,
          recordType: 'COURIER',
          recordId: 'rider-1',
          erasedAt: null,
          createdAt: NOW,
        })
        world.db.add('dataRequestAction', {
          id: 'act-meanwhile',
          requestId: id,
          adminUserId: ADMIN,
          action: 'ERASED',
          counts: null,
          createdAt: NOW,
        })
      }

      const accounts = new CourierAccountRepository(world.db.prisma)
      const back = await accounts.reactivate('rider-1', OTHER_ADMIN, null, returnedAt, 'rider1-back@coop.gr')

      expect(back).toMatchObject({ outcome: 'DONE' })
      expect(world.db.get('erasedRecord', 'er-meanwhile').erasedAt).toEqual(NOW)
      expectWithdrawn(world, id, OTHER_ADMIN, returnedAt)
    })

    // Row 296 (a): when eraseRiderNow throws, nothing is recorded.
    test('nothing is recorded when eraseRiderNow throws', async () => {
      addRider('rider-1')
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })
      jest.spyOn(world.subjects, 'eraseRiderNow').mockRejectedValueOnce(new Error('erase failed'))

      await expect(world.service.erase(id, true, ADMIN, NOW)).rejects.toThrow('erase failed')
      expect(recordsOf(world, id)).toEqual([])
      expect(actionsOf(world, id).filter((a) => a.action === 'ERASED')).toEqual([])
    })

    // Row 296 (b): a rider whose name was already erased for good asks again: what is left is erased, their record
    // is dated at once (does not wait), the admin answer carries subjectErasedAt, and the request can close as DONE.
    test('a rider whose name was already erased loses what is left, waits for nothing, shows subjectErasedAt, and closes as DONE', async () => {
      const nameGoneAt = daysAgo(40)
      addRider('rider-1', { firstName: 'Πρώην διανομέας', lastName: '', personalErasedAt: nameGoneAt })
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })

      const beforeDetails = await world.service.details(id, ADMIN, NOW)
      expect(new DataRequestAdminDto(beforeDetails.request).subjectErasedAt).toEqual(nameGoneAt)

      const answer = await world.service.erase(id, true, ADMIN, NOW)

      expect(answer).toEqual({ erased: 1, waiting: 0 })
      expect(world.db.has('chatThread', 'thread-rider-1')).toBe(false)
      expect(world.db.has('locationNote', 'note-rider-1')).toBe(false)
      expect(world.db.get('user', 'user-rider-1').email).toBeNull()
      expect(recordsOf(world, id).map((r) => [r.recordType, r.recordId, r.erasedAt])).toEqual([
        ['COURIER', 'rider-1', NOW],
      ])
      const closed = await world.service.close(id, EnumDataRequestOutcome.DONE, null, ADMIN, NOW)
      expect(closed.status).toBe(EnumDataRequestStatus.CLOSED)
      expect(closed.outcome).toBe(EnumDataRequestOutcome.DONE)
    })

    // Row 296 (b) contrast: a rider whose name is still there still gets a waiting record and null subjectErasedAt.
    test('a rider whose name is still there has null subjectErasedAt and cannot close as DONE while waiting', async () => {
      addRider('rider-1', { personalErasedAt: null })
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })

      const beforeDetails = await world.service.details(id, ADMIN, NOW)
      expect(new DataRequestAdminDto(beforeDetails.request).subjectErasedAt).toBeNull()

      const answer = await world.service.erase(id, true, ADMIN, NOW)
      expect(answer).toEqual({ erased: 0, waiting: 1 })
      expect(await refusal(world.service.close(id, EnumDataRequestOutcome.DONE, null, ADMIN, NOW))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_STILL_WAITING',
      })
    })

    // Row 296 (g): an emergency contact typed in after the rider was deactivated goes with the erase.
    test('also clears an emergency contact typed in after the rider was deactivated', async () => {
      addRider('rider-1', {
        emergencyContactName: 'Kostas Late',
        emergencyContactPhone: '+306944444444',
      })
      addRider('rider-2', {
        emergencyContactName: 'Other Contact',
        emergencyContactPhone: '+306955555555',
      })
      const id = await openRequest(world, { courierId: 'rider-1', confirmed: true })

      await world.service.erase(id, true, ADMIN, NOW)

      expect(world.db.get('courier', 'rider-1')).toMatchObject({
        emergencyContactName: null,
        emergencyContactPhone: null,
      })
      expect(world.db.get('courier', 'rider-2')).toMatchObject({
        emergencyContactName: 'Other Contact',
        emergencyContactPhone: '+306955555555',
      })
    })
  })

  describe('a restaurant (AC-19)', () => {
    const addRestaurant = (id: string, disabledAt: Date | null, extra: Partial<Row> = {}) => {
      world.db.add('user', {
        id: `user-${id}`,
        role: ['PARTNER'],
        email: `${id}@example.gr`,
        username: null,
        password: 'hash',
        apiKeyHash: 'sha256-of-key',
        apiKeyCreatedAt: daysAgo(100),
        credentialsChangedAt: null,
        language: 'el',
      })
      world.db.add('partner', {
        id,
        name: 'Souvlaki Bar',
        userId: `user-${id}`,
        phoneNumber: '+302421012345',
        webhookUrl: 'https://souvlaki.example/hook',
        // Spec 0079: the signing secrets, which go with the address.
        webhookSecretEncrypted: 'v1:iv:tag:current-ciphertext',
        webhookSecretCreatedAt: daysAgo(30),
        webhookPreviousSecretEncrypted: 'v1:iv:tag:previous-ciphertext',
        webhookPreviousSecretUntil: daysAgo(29),
        pickupLocationId: 'restaurant-2',
        disabledAt,
        personalErasedAt: null,
        ...extra,
      })
      world.db.add('chatThread', { id: `thread-${id}`, courierId: null, partnerId: id })
      world.db.add('savedCustomer', { id: `saved-${id}`, partnerId: id, phone: '+306911111111', name: 'A customer' })
      world.db.add('delivery', { id: `order-${id}`, partnerId: id, pickupBusinessName: 'Souvlaki Bar', pay: 350 })
    }

    test('a failure inside the erase rolls back the erase, its record and its act together', async () => {
      addRestaurant('partner-9', daysAgo(2))
      const id = await openRequest(world, { partnerId: 'partner-9', confirmed: true })
      world.db.failOn = (write) => write === 'erasedRecord.upsert'
      await expect(world.service.erase(id, true, ADMIN, NOW)).rejects.toThrow('the database went away')

      expect(world.db.has('savedCustomer', 'saved-partner-9')).toBe(true)
      expect(world.db.get('user', 'user-partner-9').apiKeyHash).toBe('sha256-of-key')
      expect(world.db.get('partner', 'partner-9').webhookUrl).toBe('https://souvlaki.example/hook')
      expect(recordsOf(world, id)).toEqual([])
      expect(actionsOf(world, id).filter((a) => a.action === 'ERASED')).toEqual([])
    })

    test('refused until an admin has disabled it: 409 DATA_REQUEST_RESTAURANT_OPEN, and nothing is erased', async () => {
      addRestaurant('partner-9', null)
      const id = await openRequest(world, { partnerId: 'partner-9', confirmed: true })
      const before = JSON.stringify({ ...world.db.tables, dataRequestAction: [] })
      expect(await refusal(world.service.erase(id, true, ADMIN, NOW))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_RESTAURANT_OPEN',
      })
      expect(JSON.stringify({ ...world.db.tables, dataRequestAction: [] })).toBe(before)
      expect((await world.service.details(id, ADMIN, NOW)).blocked).toEqual([
        { reason: 'RESTAURANT_ENABLED', count: 1 },
      ])
    })

    test('once disabled: saved customers, thread, login, API key, webhook and phone go; name, address and orders stay', async () => {
      addRestaurant('partner-9', daysAgo(2))
      addRestaurant('partner-8', daysAgo(2))
      const id = await openRequest(world, { partnerId: 'partner-9', confirmed: true })
      await world.service.erase(id, true, ADMIN, NOW)

      expect(world.db.has('savedCustomer', 'saved-partner-9')).toBe(false)
      expect(world.db.has('chatThread', 'thread-partner-9')).toBe(false)
      expect(world.db.get('user', 'user-partner-9')).toMatchObject({
        email: null,
        username: null,
        password: null,
        apiKeyHash: null,
        apiKeyCreatedAt: null,
        credentialsChangedAt: NOW,
      })
      expect(world.db.get('partner', 'partner-9')).toMatchObject({
        name: 'Souvlaki Bar',
        pickupLocationId: 'restaurant-2',
        phoneNumber: null,
        webhookUrl: null,
        // Spec 0079 (AC-8): all four secret columns go with the address.
        webhookSecretEncrypted: null,
        webhookSecretCreatedAt: null,
        webhookPreviousSecretEncrypted: null,
        webhookPreviousSecretUntil: null,
      })
      expect(world.db.get('delivery', 'order-partner-9')).toMatchObject({
        pickupBusinessName: 'Souvlaki Bar',
        pay: 350,
      })

      // The name and the rest wait for the record period: the restaurant stays on the list, waiting.
      expect(recordsOf(world, id).map((r) => [r.recordType, r.recordId, r.erasedAt])).toEqual([
        ['PARTNER', 'partner-9', null],
      ])
      // And the requested erasure step never marks it: that is the former people step's work.
      await world.erasure.eraseWaiting(null, NOW)
      expect(recordsOf(world, id)[0]?.erasedAt).toBeNull()

      expect(
        actionsOf(world, id)
          .filter((a) => a.action === 'ERASED')
          .map((a) => [a.adminUserId, a.counts])
      ).toEqual([[ADMIN, { savedCustomers: 1, chatThreads: 1, login: 1 }]])

      // Another restaurant is untouched.
      expect(world.db.has('savedCustomer', 'saved-partner-8')).toBe(true)
      expect(world.db.get('user', 'user-partner-8').apiKeyHash).toBe('sha256-of-key')
      expect(world.db.get('partner', 'partner-8').webhookUrl).toBe('https://souvlaki.example/hook')
      expect(world.db.get('partner', 'partner-8').webhookSecretEncrypted).toBe('v1:iv:tag:current-ciphertext')
    })

    // Row 296 (a): the restaurant erase runs in the same transaction that locks the open request.
    test('hands the locking transaction client (not the plain client) to eraseRestaurantNow', async () => {
      addRestaurant('partner-9', daysAgo(2))
      const id = await openRequest(world, { partnerId: 'partner-9', confirmed: true })
      const distinctTx = Object.create(world.db.prisma)
      const originalInTx = world.requests.inTransaction.bind(world.requests)
      jest.spyOn(world.requests, 'inTransaction').mockImplementation((work, timeout) =>
        originalInTx(() => work(distinctTx), timeout)
      )
      const eraseSpy = jest.spyOn(world.subjects, 'eraseRestaurantNow')

      await world.service.erase(id, true, ADMIN, NOW)

      expect(eraseSpy).toHaveBeenCalledTimes(1)
      expect(eraseSpy.mock.calls[0]?.[2]).toBe(distinctTx)
    })

    // Row 296 (a): if another admin closes or refuses the request before the lock is taken, 409 and nothing is erased.
    test('a request closed or refused before the lock is taken answers 409 and erases nobody', async () => {
      addRestaurant('partner-9', daysAgo(2))
      const id = await openRequest(world, { partnerId: 'partner-9', confirmed: true })
      world.db.onLock = (table, rowId) => {
        if (table === 'DataRequest' && rowId === id) {
          Object.assign(world.db.get('dataRequest', id), {
            status: EnumDataRequestStatus.CLOSED,
            outcome: EnumDataRequestOutcome.REFUSED,
            refusalReason: EnumDataRequestRefusalReason.KEPT_BY_LAW,
            closedAt: NOW,
          })
        }
      }

      expect(await refusal(world.service.erase(id, true, ADMIN, NOW))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_CLOSED',
      })
      expect(world.db.has('savedCustomer', 'saved-partner-9')).toBe(true)
      expect(world.db.has('chatThread', 'thread-partner-9')).toBe(true)
      expect(world.db.get('user', 'user-partner-9').apiKeyHash).toBe('sha256-of-key')
      expect(world.db.get('partner', 'partner-9').webhookUrl).toBe('https://souvlaki.example/hook')
      expect(recordsOf(world, id)).toEqual([])
      expect(actionsOf(world, id).filter((a) => a.action === 'ERASED')).toEqual([])
    })

    // Row 296 (a), review nit: fails when the erase runs outside the locking transaction. Another admin blocked on
    // DataRequest FOR UPDATE closes the request the instant the locking transaction commits; the erase must already
    // have locked and erased the restaurant inside that one transaction before the lock is ever released.
    test('holds the request lock through the erase so a close waiting on the lock cannot slip in before the erase', async () => {
      addRestaurant('partner-9', daysAgo(2))
      const id = await openRequest(world, { partnerId: 'partner-9', confirmed: true })
      const originalInTx = world.requests.inTransaction.bind(world.requests)
      jest.spyOn(world.requests, 'inTransaction').mockImplementationOnce(async (work, timeout) => {
        const result = await originalInTx(work, timeout)
        Object.assign(world.db.get('dataRequest', id), {
          status: EnumDataRequestStatus.CLOSED,
          outcome: EnumDataRequestOutcome.REFUSED,
          refusalReason: EnumDataRequestRefusalReason.KEPT_BY_LAW,
          closedAt: NOW,
        })
        return result
      })
      let statusWhenPartnerLocked: unknown = null
      world.db.onLock = (table, rowId) => {
        if (table === 'Partner' && rowId === 'partner-9') {
          statusWhenPartnerLocked = world.db.get('dataRequest', id).status
        }
      }
      world.db.log = []

      await world.service.erase(id, true, ADMIN, NOW)

      expect(statusWhenPartnerLocked).toBe(EnumDataRequestStatus.OPEN)
      expect(world.db.log.filter((entry) => entry === 'begin')).toHaveLength(1)
      // The restaurant's own row first, as a return takes it; then the request; then the erase, all before the commit.
      const partnerLock = world.db.log.indexOf('lock Partner partner-9')
      const requestLock = world.db.log.indexOf(`lock DataRequest ${id}`)
      const loginErased = world.db.log.indexOf('user.update')
      const commit = world.db.log.indexOf('commit')
      expect(partnerLock).toBeGreaterThan(-1)
      expect(requestLock).toBeGreaterThan(partnerLock)
      expect(loginErased).toBeGreaterThan(requestLock)
      expect(commit).toBeGreaterThan(loginErased)
    })

    // Row 296 (review): enabling a restaurant closes its open erasure request as WITHDRAWN (with that admin, that
    // moment, and one CLOSED action), leaving ACCESS and other restaurants' requests untouched; after the return that
    // request can never be erased from again (409 DATA_REQUEST_CLOSED).
    test('after a restaurant is enabled, its old erasure request is closed as WITHDRAWN and cannot be erased again (409 DATA_REQUEST_CLOSED)', async () => {
      addRestaurant('partner-9', daysAgo(2), {
        logo: null,
        usualPrepMinutes: 15,
        busyExtraMinutes: null,
        pausedUntil: null,
        disabledReason: 'Closed',
        createdAt: daysAgo(10),
        updatedAt: daysAgo(2),
      })
      addRestaurant('partner-8', daysAgo(2))
      const erasureId = await openRequest(world, { partnerId: 'partner-9', confirmed: true })
      const accessId = await openRequest(world, {
        kind: EnumDataRequestKind.ACCESS,
        partnerId: 'partner-9',
        confirmed: true,
      })
      const otherId = await openRequest(world, { partnerId: 'partner-8', confirmed: true })

      await world.service.erase(erasureId, true, ADMIN, NOW)
      await world.service.erase(otherId, true, ADMIN, NOW)

      const returnedAt = new Date(NOW.getTime() + 60 * 60 * 1000)
      jest.setSystemTime(returnedAt)
      const availability = new PartnerAvailabilityChangeRepository(world.db.prisma)

      // Row 297 (a): login was erased, so enabling without a new email answers NEEDS_EMAIL and leaves everything untouched.
      expect(await availability.enable('partner-9', EnumUserRole.ADMIN, OTHER_ADMIN, returnedAt)).toBe('NEEDS_EMAIL')
      expect(world.db.get('partner', 'partner-9').disabledAt).not.toBeNull()
      expect(world.db.get('dataRequest', erasureId).status).toBe(EnumDataRequestStatus.OPEN)

      // Row 297 (b): a password or API key created while the login had no email is cleared when the new email is saved.
      Object.assign(world.db.get('user', 'user-partner-9'), {
        password: 'made-while-no-email',
        apiKeyHash: 'key-made-while-no-email',
        apiKeyCreatedAt: new Date(NOW.getTime() + 30 * 60 * 1000),
      })

      world.db.log = []
      const enabled = await availability.enable(
        'partner-9',
        EnumUserRole.ADMIN,
        OTHER_ADMIN,
        returnedAt,
        'partner-9-back@example.gr'
      )
      expect(enabled).not.toBe('ERASED')
      expect(enabled).not.toBe('NEEDS_EMAIL')
      expect(world.db.get('user', 'user-partner-9')).toMatchObject({
        email: 'partner-9-back@example.gr',
        password: null,
        apiKeyHash: null,
        apiKeyCreatedAt: null,
        credentialsChangedAt: returnedAt,
      })

      // The restaurant's row is the first thing locked, and no request is locked or written before it.
      const partnerLock = world.db.log.indexOf('lock Partner partner-9')
      expect(partnerLock).toBeGreaterThan(-1)
      expect(firstOf(world.db.log, 'lock ')).toBe(partnerLock)
      expect(firstOf(world.db.log, 'lock DataRequest', 'dataRequest.')).toBeGreaterThan(partnerLock)

      expect(world.db.get('dataRequest', erasureId)).toMatchObject({
        status: EnumDataRequestStatus.CLOSED,
        outcome: EnumDataRequestOutcome.WITHDRAWN,
        closedByUserId: OTHER_ADMIN,
        closedAt: returnedAt,
      })
      expect(
        actionsOf(world, erasureId).filter((a) => a.action === EnumDataRequestActionKind.CLOSED)
      ).toEqual([expect.objectContaining({ adminUserId: OTHER_ADMIN, counts: { waiting: 0 } })])

      // ACCESS request for the same restaurant and another restaurant's erasure request are untouched.
      expect(world.db.get('dataRequest', accessId).status).toBe(EnumDataRequestStatus.OPEN)
      expect(world.db.get('dataRequest', otherId).status).toBe(EnumDataRequestStatus.OPEN)

      // Even if the restaurant is disabled again later, erasing from that old request is refused (409 DATA_REQUEST_CLOSED).
      world.db.get('partner', 'partner-9').disabledAt = returnedAt
      world.db.add('savedCustomer', {
        id: 'saved-partner-9-new',
        partnerId: 'partner-9',
        phone: '+306911111111',
        name: 'New customer',
      })
      expect(await refusal(world.service.erase(erasureId, true, ADMIN, returnedAt))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_CLOSED',
      })
      expect(world.db.has('savedCustomer', 'saved-partner-9-new')).toBe(true)
    })

    // Row 296, agy's review: the same as for a rider, while the erase waits for the restaurant's row.
    test('a request closed while the erase waited for the restaurant answers 409 and erases nobody', async () => {
      addRestaurant('partner-9', daysAgo(2))
      const id = await openRequest(world, { partnerId: 'partner-9', confirmed: true })
      let waited = false
      world.db.onLock = (table, rowId) => {
        if (table === 'Partner' && rowId === 'partner-9' && !waited) {
          waited = true
          Object.assign(world.db.get('dataRequest', id), {
            status: EnumDataRequestStatus.CLOSED,
            outcome: EnumDataRequestOutcome.WITHDRAWN,
            closedAt: NOW,
            closedByUserId: OTHER_ADMIN,
          })
        }
      }

      expect(await refusal(world.service.erase(id, true, ADMIN, NOW))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_CLOSED',
      })
      expect(waited).toBe(true)
      expect(world.db.has('savedCustomer', 'saved-partner-9')).toBe(true)
      expect(world.db.has('chatThread', 'thread-partner-9')).toBe(true)
      expect(world.db.get('user', 'user-partner-9')).toMatchObject({ password: 'hash', apiKeyHash: 'sha256-of-key' })
      expect(world.db.get('partner', 'partner-9').webhookUrl).toBe('https://souvlaki.example/hook')
      expect(recordsOf(world, id)).toEqual([])
      expect(actionsOf(world, id).filter((a) => a.action === 'ERASED')).toEqual([])
    })

    // Agy's review, finding 2: a request nobody had run yet must not be run on a restaurant that came back.
    test('a return closes every open erase request never run; the other kinds and other restaurants stay open; none can be run later', async () => {
      addRestaurant('partner-9', daysAgo(2), {
        logo: null,
        usualPrepMinutes: 15,
        busyExtraMinutes: null,
        pausedUntil: null,
        disabledReason: 'Closed',
        createdAt: daysAgo(10),
        updatedAt: daysAgo(2),
      })
      addRestaurant('partner-8', daysAgo(2))
      const { erasures, others } = await openEveryKind(world, { partnerId: 'partner-9' })
      const otherRestaurant = await openRequest(world, { partnerId: 'partner-8', confirmed: true })
      const returnedAt = new Date(NOW.getTime() + 60 * 60 * 1000)
      jest.setSystemTime(returnedAt)

      const availability = new PartnerAvailabilityChangeRepository(world.db.prisma)
      expect(await availability.enable('partner-9', EnumUserRole.ADMIN, OTHER_ADMIN, returnedAt)).not.toBe('ERASED')

      for (const id of erasures) expectWithdrawn(world, id, OTHER_ADMIN, returnedAt)
      expect(world.db.tables.erasedRecord).toEqual([])
      for (const id of [...others, otherRestaurant]) {
        expect(world.db.get('dataRequest', id)).toMatchObject({ status: 'OPEN', outcome: null, closedAt: null })
        expect(actionsOf(world, id).filter((a) => a.action === 'CLOSED')).toEqual([])
      }

      // Disabled again later for another reason: neither old request can erase it.
      world.db.get('partner', 'partner-9').disabledAt = returnedAt
      for (const id of erasures) {
        expect(await refusal(world.service.erase(id, true, ADMIN, returnedAt))).toEqual({
          status: 409,
          code: 'DATA_REQUEST_CLOSED',
        })
      }
      expect(world.db.has('savedCustomer', 'saved-partner-9')).toBe(true)
      expect(world.db.get('user', 'user-partner-9').apiKeyHash).toBe('sha256-of-key')
    })

    // Agy's review, finding 1: as for a rider, nothing about requests is read before the restaurant is locked.
    test('an erase that finished while the return waited for the restaurant is settled and its request closed', async () => {
      addRestaurant('partner-9', daysAgo(2), {
        logo: null,
        usualPrepMinutes: 15,
        busyExtraMinutes: null,
        pausedUntil: null,
        disabledReason: 'Closed',
        createdAt: daysAgo(10),
        updatedAt: daysAgo(2),
      })
      const id = await openRequest(world, { partnerId: 'partner-9', confirmed: true })
      const returnedAt = new Date(NOW.getTime() + 60 * 60 * 1000)
      jest.setSystemTime(returnedAt)
      world.db.onLock = (table, rowId) => {
        if (table !== 'Partner' || rowId !== 'partner-9' || world.db.has('erasedRecord', 'er-meanwhile')) return
        world.db.add('erasedRecord', {
          id: 'er-meanwhile',
          requestId: id,
          recordType: 'PARTNER',
          recordId: 'partner-9',
          erasedAt: null,
          createdAt: NOW,
        })
        world.db.add('dataRequestAction', {
          id: 'act-meanwhile',
          requestId: id,
          adminUserId: ADMIN,
          action: 'ERASED',
          counts: null,
          createdAt: NOW,
        })
      }

      const availability = new PartnerAvailabilityChangeRepository(world.db.prisma)
      await availability.enable('partner-9', EnumUserRole.ADMIN, OTHER_ADMIN, returnedAt)

      expect(world.db.get('erasedRecord', 'er-meanwhile').erasedAt).toEqual(NOW)
      expectWithdrawn(world, id, OTHER_ADMIN, returnedAt)
    })

    // Row 296 (a): when eraseRestaurantNow throws, nothing is recorded.
    test('nothing is recorded when eraseRestaurantNow throws', async () => {
      addRestaurant('partner-9', daysAgo(2))
      const id = await openRequest(world, { partnerId: 'partner-9', confirmed: true })
      jest.spyOn(world.subjects, 'eraseRestaurantNow').mockRejectedValueOnce(new Error('erase failed'))

      await expect(world.service.erase(id, true, ADMIN, NOW)).rejects.toThrow('erase failed')
      expect(recordsOf(world, id)).toEqual([])
      expect(actionsOf(world, id).filter((a) => a.action === 'ERASED')).toEqual([])
    })

    // Row 296 (b): a restaurant whose name was already erased asks again: what is left is erased, its record is
    // dated at once (does not wait), subjectErasedAt is returned, and the request can close as DONE.
    test('a restaurant whose name was already erased loses what is left, waits for nothing, shows subjectErasedAt, and closes as DONE', async () => {
      const nameGoneAt = daysAgo(40)
      addRestaurant('partner-9', daysAgo(60), { name: 'Πρώην κατάστημα', personalErasedAt: nameGoneAt })
      const id = await openRequest(world, { partnerId: 'partner-9', confirmed: true })

      const beforeDetails = await world.service.details(id, ADMIN, NOW)
      expect(new DataRequestAdminDto(beforeDetails.request).subjectErasedAt).toEqual(nameGoneAt)

      const answer = await world.service.erase(id, true, ADMIN, NOW)

      expect(answer).toEqual({ erased: 1, waiting: 0 })
      expect(world.db.has('savedCustomer', 'saved-partner-9')).toBe(false)
      expect(world.db.has('chatThread', 'thread-partner-9')).toBe(false)
      expect(world.db.get('user', 'user-partner-9').apiKeyHash).toBeNull()
      expect(recordsOf(world, id).map((r) => [r.recordType, r.recordId, r.erasedAt])).toEqual([
        ['PARTNER', 'partner-9', NOW],
      ])
      const closed = await world.service.close(id, EnumDataRequestOutcome.DONE, null, ADMIN, NOW)
      expect(closed.status).toBe(EnumDataRequestStatus.CLOSED)
      expect(closed.outcome).toBe(EnumDataRequestOutcome.DONE)
    })

    // Row 296 (b) contrast: a restaurant whose name is still there waits as before.
    test('a restaurant whose name is still there has null subjectErasedAt and cannot close as DONE while waiting', async () => {
      addRestaurant('partner-9', daysAgo(2), { personalErasedAt: null })
      const id = await openRequest(world, { partnerId: 'partner-9', confirmed: true })

      const beforeDetails = await world.service.details(id, ADMIN, NOW)
      expect(new DataRequestAdminDto(beforeDetails.request).subjectErasedAt).toBeNull()

      const answer = await world.service.erase(id, true, ADMIN, NOW)
      expect(answer).toEqual({ erased: 0, waiting: 1 })
      expect(await refusal(world.service.close(id, EnumDataRequestOutcome.DONE, null, ADMIN, NOW))).toEqual({
        status: 409,
        code: 'DATA_REQUEST_STILL_WAITING',
      })
    })
  })
})
