import { EnumDeliveryStatus, Prisma } from '@prisma/types'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { freshDatabase } from 'src/persistence/test-database.spec'
import { addDelivery, addRestaurant } from 'src/persistence/test-rows.spec'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DeliveryPartnerRestApiService } from './delivery.partner.rest-api.service'
import type { PartnerDeliveryState } from './partner-delivery-list-filter'

// Spec 0097 (AC-1 to AC-6) on a real Postgres: the real service and repository, the database's own `searchFold`
// trigger, and LIKE as Postgres does it. Only the co-op's period setting is faked.

const HISTORY_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000
// The service reads the real clock, so ages here count back from it.
const ago = (days: number) => new Date(Date.now() - days * DAY_MS)

// Shaped like a system id: "c" and 24 letters and digits.
const QUOTE_ID = 'cmbq7x2k4d0001zq8r7t3w5y1'

const { ACCEPTED, DROPPED_OFF, CANCELED, FAILED, CREATED } = EnumDeliveryStatus
const ENDED: EnumDeliveryStatus[] = [DROPPED_OFF, CANCELED, FAILED]

describe('Spec 0097: tabs and search of My Orders, on Postgres', () => {
  const database = freshDatabase()
  let mine: string
  let theirs: string

  beforeEach(async () => {
    mine = (await addRestaurant(database.prisma, { name: 'Ouzeri Tsipouro' })).id
    theirs = (await addRestaurant(database.prisma, { name: 'Ouzeri Tsipouro' })).id
  })

  let serial = 0
  // One order of this restaurant. `code` is the six characters the id ends with.
  async function order(fields: Partial<Prisma.DeliveryUncheckedCreateInput> & { code?: string } = {}) {
    const { code, ...rest } = fields
    serial += 1
    const tail = code ?? `q${String(serial).padStart(5, '0')}`
    const row = await addDelivery(database.prisma, {
      id: `c${'z'.repeat(18 - String(serial).length)}${serial}${tail}`,
      partnerId: mine,
      pickupBusinessName: 'Ouzeri Tsipouro',
      status: ACCEPTED,
      createdAt: ago(1),
      // The database wants the two leg labels together.
      ...(rest.legNumber ? { legCount: 4 } : {}),
      ...rest,
    })
    return row.id
  }

  function service() {
    const repository = new DeliveryRepository(database.prisma)
    const none = {} as any
    const domain = new DeliveryDomainService(repository, none, none, none, none, none, none, none)
    return new DeliveryPartnerRestApiService(
      none,
      domain,
      none,
      none,
      none,
      none,
      none,
      { instanceConfig: { getRestaurantHistoryDays: async () => HISTORY_DAYS } } as any,
      none,
      none
    )
  }

  async function list(filter?: { state?: PartnerDeliveryState; search?: string }, page?: number, perPage = 100) {
    const answer = await service().getManyByPartnerId(mine, page, perPage, filter)
    return {
      ids: answer.data.map((d) => d.id).sort(),
      rows: answer.data,
      counts: 'counts' in answer ? answer.counts : undefined,
    }
  }

  const found = async (search: string) => (await list({ search })).ids
  const sorted = (...ids: string[]) => [...ids].sort()

  describe('search (AC-3, AC-4)', () => {
    it("finds a customer's name whatever the accents and case", async () => {
      const nikos = await order({ dropoffName: 'Νίκος Παπαδόπουλος' })
      const maria = await order({ dropoffName: 'María José' })

      for (const text of ['νικος', 'ΝΙΚΟΣ', 'Νίκος', 'παπαδοπ', 'νίκος παπαδόπουλος']) {
        expect([text, await found(text)]).toEqual([text, [nikos]])
      }
      expect(await found('maria jose')).toEqual([maria])
      expect(await found('JOSÉ')).toEqual([maria])
    })

    it("finds the restaurant's own reference, whole or in part", async () => {
      const table = await order({ orderReference: 'Τραπέζι 12' })
      await order({ orderReference: 'Other' })

      expect(await found('τραπεζι 12')).toEqual([table])
      expect(await found('πεζι')).toEqual([table])
    })

    it("finds nothing by the restaurant's own name", async () => {
      await order({ dropoffName: 'Maria', orderReference: 'A 1' })
      await order({ orderReference: null })
      await order({ orderReference: QUOTE_ID })
      await order({ orderReference: `B 2#${QUOTE_ID}` })

      for (const text of ['Ouzeri Tsipouro', 'ouzeri', 'Tsipouro', 'pour', 'ri tsi']) {
        expect([text, await found(text)]).toEqual([text, []])
      }
    })

    it('never matches a system id stored as the reference', async () => {
      await order({ orderReference: QUOTE_ID, dropoffName: 'Maria' })

      for (const text of [QUOTE_ID.slice(0, 2), QUOTE_ID.slice(8, 16), QUOTE_ID.slice(-7), QUOTE_ID]) {
        expect([text, await found(text)]).toEqual([text, []])
      }
      expect((await found('maria')).length).toBe(1)
    })

    it('finds "typed#id" by the typed part only', async () => {
      const typed = await order({ orderReference: `Balcony 7#${QUOTE_ID}` })

      expect(await found('balcony')).toEqual([typed])
      expect(await found('cony 7')).toEqual([typed])
      for (const text of [QUOTE_ID.slice(0, 2), QUOTE_ID.slice(8, 16), QUOTE_ID, `7#${QUOTE_ID}`]) {
        expect([text, await found(text)]).toEqual([text, []])
      }
    })

    // LIKE's `_` also matches the newline between the fields of `searchFold`, so a short reference and the customer's
    // name together must not pass for a system id.
    it('finds "cafe-12" by its reference when the name makes the two 25 characters', async () => {
      // 7 characters, a newline and 17.
      const id = await order({ orderReference: 'cafe-12', dropoffName: 'Maria Papadopoulo' })

      expect(await found('cafe-12')).toEqual([id])
      expect(await found('maria')).toEqual([id])
    })

    it.each([24, 26])('finds an own reference of %i characters that starts with c', async (length) => {
      const reference = 'catering-'.padEnd(length, '7')
      const unnamed = await order({ orderReference: reference })
      const named = await order({ orderReference: reference, dropoffName: 'Maria' })

      expect(await found('catering')).toEqual(sorted(unnamed, named))
      expect(await found(reference)).toEqual(sorted(unnamed, named))
    })

    it('finds a reference with "#c" in it when the name makes 24 characters after the c', async () => {
      // After "#c": "afe" (3), a newline and a name of 20.
      const id = await order({ orderReference: 'a#cafe', dropoffName: 'Maria Papadopoulou A' })

      expect(await found('a#cafe')).toEqual([id])
      expect(await found('cafe')).toEqual([id])
    })

    it('still finds "typed#id" by the typed part only, beside a customer name', async () => {
      const typed = await order({ orderReference: `cafe#${QUOTE_ID}`, dropoffName: 'Maria Papadopoulou A' })

      expect(await found('cafe')).toEqual([typed])
      for (const text of [QUOTE_ID.slice(0, 2), QUOTE_ID.slice(8, 16), QUOTE_ID]) {
        expect([text, await found(text)]).toEqual([text, []])
      }
    })

    it('finds an order with no reference by its name', async () => {
      const id = await order({ orderReference: null, dropoffName: 'Maria' })

      expect(await found('maria')).toEqual([id])
    })

    it('finds by the code, whole, with #, and by its first 3 to 5 characters', async () => {
      const coded = await order({ code: 'k7m2p9' })
      await order({ code: 'zzzzzz' })

      for (const text of ['k7m2p9', '#k7m2p9', 'K7M2P9', 'k7m', '#k7m', 'k7m2', 'k7m2p', '7m2p9', '# k7m']) {
        expect([text, await found(text)]).toEqual([text, [coded]])
      }
      // Two first characters are too few, and a middle part is not the start of the code.
      for (const text of ['k7', '#k7', '7m2', 'm2p', '##k7m2p9', 'k7m2p9x']) {
        expect([text, await found(text)]).toEqual([text, []])
      }
    })

    it('looks for a code from 3 characters, or fewer after a "#"', async () => {
      const coded = await order({ code: 'wwwwab' })
      const named = await order({ dropoffName: 'Abba', code: 'zzzzzz' })

      // One or two letters of a name must not find an order by the end of its id, nor count it.
      for (const text of ['b', 'ab']) {
        const answer = await list({ search: text })
        expect([text, answer.ids, answer.counts]).toEqual([text, [named], { open: 1, ended: 0 }])
      }
      // With "#" a code is meant, so the name is not what is looked for.
      for (const text of ['#b', '#ab', '# ab', 'wab', '#wab']) {
        const answer = await list({ search: text })
        expect([text, answer.ids, answer.counts]).toEqual([text, [coded], { open: 1, ended: 0 }])
      }
    })

    it('matches %, _ and \\ only as themselves', async () => {
      const percent = await order({ orderReference: '50% off' })
      const underscore = await order({ orderReference: 'a_b' })
      const backslash = await order({ dropoffName: 'back\\slash' })
      await order({ orderReference: '50 off', dropoffName: 'axb' })

      expect(await found('%')).toEqual([percent])
      expect(await found('0% o')).toEqual([percent])
      expect(await found('5%f')).toEqual([])
      expect(await found('_')).toEqual([underscore])
      expect(await found('a_b')).toEqual([underscore])
      expect(await found('a_f')).toEqual([])
      expect(await found('\\')).toEqual([backslash])
      expect(await found('k\\s')).toEqual([backslash])
      // The code pattern is escaped too: "______" is not "any six characters".
      expect(await found('______')).toEqual([])
    })

    it("never finds another restaurant's order", async () => {
      const own = await order({ dropoffName: 'Eleni', code: 'abc123' })
      await order({ partnerId: theirs, dropoffName: 'Eleni', orderReference: 'Eleni', code: 'abc123' })

      for (const text of ['eleni', 'abc123', 'abc']) {
        const answer = await list({ search: text })
        expect([text, answer.ids, answer.counts]).toEqual([text, [own], { open: 1, ended: 0 }])
      }
    })

    it('never finds an ended order past the period, and does find an open old one', async () => {
      const recent = await order({ dropoffName: 'Eleni', status: DROPPED_OFF, createdAt: ago(29) })
      const openOld = await order({ dropoffName: 'Eleni', status: ACCEPTED, createdAt: ago(90) })
      for (const status of ENDED) await order({ dropoffName: 'Eleni', status, createdAt: ago(31) })

      expect(await found('eleni')).toEqual(sorted(recent, openOld))
      expect(await list({ state: 'ended' })).toMatchObject({ ids: [recent], counts: { open: 1, ended: 1 } })
      expect((await list({ state: 'open', search: 'eleni' })).ids).toEqual([openOld])
    })
  })

  describe('tabs (AC-1, AC-2)', () => {
    it('puts every status in exactly one tab', async () => {
      const open: string[] = []
      const ended: string[] = []
      for (const status of Object.values(EnumDeliveryStatus)) {
        ;(ENDED.includes(status) ? ended : open).push(await order({ status }))
      }

      expect((await list({ state: 'open' })).ids).toEqual(sorted(...open))
      expect((await list({ state: 'ended' })).ids).toEqual(sorted(...ended))
      expect((await list()).ids).toEqual(sorted(...open, ...ended))
    })

    it('keeps both legs in progress while one of them is open', async () => {
      const first = await order({ orderReference: 'TWO', legNumber: 1, status: DROPPED_OFF })
      const second = await order({ orderReference: 'TWO', legNumber: 2, status: ACCEPTED })

      expect((await list({ state: 'open' })).ids).toEqual(sorted(first, second))
      expect((await list({ state: 'ended' })).ids).toEqual([])
      expect((await list({ state: 'open' })).counts).toEqual({ open: 1, ended: 0 })
    })

    it('keeps an ended leg in progress when the search finds only that leg', async () => {
      const first = await order({
        orderReference: 'TWO',
        legNumber: 1,
        status: DROPPED_OFF,
        code: 'aaa111',
      })
      await order({ orderReference: 'TWO', legNumber: 2, code: 'bbb222' })

      const answer = await list({ state: 'open', search: 'aaa111' })
      expect(answer.ids).toEqual([first])
      expect(answer.counts).toEqual({ open: 1, ended: 0 })
    })

    it('puts both legs in Finished once both ended', async () => {
      const first = await order({ orderReference: 'TWO', legNumber: 1, status: DROPPED_OFF })
      const second = await order({ orderReference: 'TWO', legNumber: 2, status: CANCELED })

      expect((await list({ state: 'ended' })).ids).toEqual(sorted(first, second))
      expect((await list({ state: 'open' })).ids).toEqual([])
      expect((await list({ state: 'ended' })).counts).toEqual({ open: 0, ended: 1 })
    })

    it("is not changed by the same reference in another restaurant's open legs", async () => {
      const first = await order({ orderReference: 'TWO', legNumber: 1, status: DROPPED_OFF })
      await order({ partnerId: theirs, orderReference: 'TWO', legNumber: 2, status: ACCEPTED })

      expect((await list({ state: 'ended' })).ids).toEqual([first])
      expect((await list({ state: 'open' })).ids).toEqual([])
    })

    it('leaves a leg with no reference on its own', async () => {
      const done = await order({ orderReference: null, legNumber: 1, status: DROPPED_OFF })
      const onWay = await order({ orderReference: null, legNumber: 2, status: ACCEPTED })
      // An open leg order elsewhere in the list, so the list of open references is not empty.
      const other = await order({ orderReference: 'X', legNumber: 1, status: CREATED })

      expect((await list({ state: 'ended' })).ids).toEqual([done])
      expect((await list({ state: 'open' })).ids).toEqual(sorted(onWay, other))
      expect((await list({ state: 'open' })).counts).toEqual({ open: 2, ended: 1 })
    })

    it('leaves an ordinary ended order with no reference in Finished beside an open leg order', async () => {
      const done = await order({ orderReference: null, status: DROPPED_OFF })
      await order({ orderReference: 'X', legNumber: 1 })

      expect((await list({ state: 'ended' })).ids).toEqual([done])
    })

    it('keeps an ordinary order by its own status when its reference equals an open leg order', async () => {
      const plain = await order({ orderReference: 'SAME', status: DROPPED_OFF })
      const leg = await order({ orderReference: 'SAME', legNumber: 1, status: ACCEPTED })

      expect((await list({ state: 'ended' })).ids).toEqual([plain])
      expect((await list({ state: 'open' })).ids).toEqual([leg])
      expect((await list({ state: 'open' })).counts).toEqual({ open: 1, ended: 1 })
    })

    it('keeps an ended leg older than the period out of both tabs', async () => {
      await order({ orderReference: 'OLD', legNumber: 1, status: DROPPED_OFF, createdAt: ago(31) })
      const openLeg = await order({ orderReference: 'OLD', legNumber: 2, createdAt: ago(31) })

      expect((await list({ state: 'open' })).ids).toEqual([openLeg])
      expect((await list({ state: 'ended' })).ids).toEqual([])
    })
  })

  describe('counts and paging (AC-5, AC-6)', () => {
    async function mixed() {
      const at = (minutes: number) => new Date(Date.now() - minutes * 60 * 1000)
      const leg = (ref: string, legNumber: number, status: EnumDeliveryStatus, minutes: number) =>
        order({ orderReference: ref, legNumber, status, dropoffName: 'Eleni', createdAt: at(minutes) })
      // Open orders: two leg orders (5 deliveries) and one ordinary.
      await leg('L1', 1, ACCEPTED, 1)
      await leg('L1', 2, ACCEPTED, 2)
      await leg('L1', 3, DROPPED_OFF, 3)
      await leg('L2', 1, CREATED, 4)
      await leg('L2', 2, CREATED, 5)
      await order({ dropoffName: 'Maria', createdAt: at(6) })
      // Finished orders: one leg order (2 deliveries) and two ordinary with one reference.
      await leg('L3', 1, DROPPED_OFF, 7)
      await leg('L3', 2, FAILED, 8)
      await order({ orderReference: 'R', dropoffName: 'Eleni', status: DROPPED_OFF, createdAt: at(9) })
      await order({ orderReference: 'R', dropoffName: 'Maria', status: CANCELED, createdAt: at(10) })
    }

    // Counted by hand from a list's rows: the legs of one reference are one order.
    const ordersIn = (rows: { id: string; legNumber?: number | null; orderReference?: string | null }[]) =>
      new Set(rows.map((r) => (r.legNumber != null && r.orderReference != null ? r.orderReference : r.id))).size

    it.each([
      [undefined, { open: 3, ended: 3 }],
      ['eleni', { open: 2, ended: 2 }],
      ['maria', { open: 1, ended: 1 }],
      ['nobody', { open: 0, ended: 0 }],
    ])('counts orders, in agreement with the lists, searching %s', async (search, expected) => {
      await mixed()

      const open = await list({ state: 'open', search })
      const ended = await list({ state: 'ended', search })

      expect(open.counts).toEqual(expected)
      expect(ended.counts).toEqual(expected)
      expect({ open: ordersIn(open.rows), ended: ordersIn(ended.rows) }).toEqual(expected)
      if (search) expect((await list({ search })).counts).toEqual(expected)
    })

    it('gives the same counts on any page, and pages deliveries newest first', async () => {
      await mixed()

      const all = await service().getManyByPartnerId(mine, 1, 100, { state: 'open' })
      const second = await service().getManyByPartnerId(mine, 2, 2, { state: 'open' })
      const past = await service().getManyByPartnerId(mine, 9, 2, { state: 'open' })

      expect(all.data).toHaveLength(6)
      expect(second.data.map((d) => d.id)).toEqual(all.data.map((d) => d.id).slice(2, 4))
      expect(second.pagination).toMatchObject({ totalItems: 6, totalPages: 3, currentPage: 2 })
      expect(past.data).toEqual([])
      for (const answer of [all, second, past]) {
        expect('counts' in answer && answer.counts).toEqual({ open: 3, ended: 3 })
      }
    })
  })
})
