import { Logger } from '@nestjs/common'
import { eventText } from 'src/domains/delivery-event/event-text'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { StorageProvider } from 'src/services/storage/models/StorageProvider'
import { CaseTextEraserService } from './case-text-eraser.service'
import { athensMonthsBefore } from './erasable-deliveries'
import { addDelivery, addEvent, FakeDatabase, Row } from './privacy-fixtures.spec'

const NOW = new Date('2026-12-16T02:40:00Z')
const DAY_MS = 24 * 60 * 60 * 1000
// A day more than this many months ago: past a period of that many months, inside one a month longer.
const monthsAgo = (months: number) => new Date(athensMonthsBefore(NOW, months).getTime() - DAY_MS)
// Every test case was opened this long ago, so the day it was opened never decides when it closed lately.
const OPENED = monthsAgo(40)

// People's own words, one marker for all of them, so a test can ask whether any is left anywhere.
const WORDS = 'he shouted at Maria on the stairs'

interface CaseKind {
  table: string
  // The whole row while the case is open; `words` are its texts and what each becomes.
  open: Record<string, unknown>
  words: Record<string, '' | null>
  // What closing it writes, by the way it closed.
  closed: Record<string, (at: Date) => Record<string, unknown>>
  // Closed, with no closing date on the row. Left out where the date itself is what says closed.
  closedWithNoDate?: Record<string, unknown>
}

// The seven kinds of case of AC-7, from the spec's "Case closed at" and "What is erased".
const KINDS: CaseKind[] = [
  {
    table: 'complaint',
    open: {
      deliveryId: 'd1',
      filedBy: 'RESTAURANT',
      about: 'RIDER',
      category: 'ABUSE_OR_THREAT',
      text: WORDS,
      status: 'OPEN',
      photoKey: null,
      filerPartnerId: 'partner-1',
      aboutCourierId: 'rider-1',
      riderReply: WORDS,
      repliedAt: monthsAgo(39),
      outcome: null,
      finding: null,
      decidedAt: null,
      decidedByUserId: null,
      withdrawnReason: null,
      withdrawnAt: null,
      withdrawnByUserId: null,
    },
    words: { text: '', riderReply: null, outcome: null, withdrawnReason: null },
    closed: {
      'decided with no fault found': (at) => ({
        status: 'DECIDED',
        finding: 'NO_FAULT',
        outcome: WORDS,
        decidedAt: at,
        decidedByUserId: 'admin-1',
      }),
      upheld: (at) => ({
        status: 'DECIDED',
        finding: 'UPHELD',
        outcome: WORDS,
        decidedAt: at,
        decidedByUserId: 'admin-1',
      }),
      withdrawn: (at) => ({
        status: 'WITHDRAWN',
        withdrawnReason: WORDS,
        withdrawnAt: at,
        withdrawnByUserId: 'admin-1',
      }),
    },
    closedWithNoDate: { status: 'DECIDED', finding: 'NO_FAULT', outcome: WORDS },
  },
  {
    table: 'reviewRequest',
    open: {
      deliveryId: 'd1',
      courierId: 'rider-1',
      topic: 'PAY',
      note: WORDS,
      status: 'OPEN',
      dueAt: monthsAgo(38),
      answeredAt: null,
      outcome: null,
      answer: null,
      answeredByUserId: null,
      withdrawnAt: null,
    },
    words: { note: '', answer: null },
    closed: {
      answered: (at) => ({
        status: 'ANSWERED',
        outcome: 'CHANGED',
        answer: WORDS,
        answeredAt: at,
        answeredByUserId: 'admin-1',
      }),
      withdrawn: (at) => ({ status: 'WITHDRAWN', withdrawnAt: at }),
    },
    closedWithNoDate: { status: 'WITHDRAWN' },
  },
  {
    table: 'deliveryRemovalRequest',
    open: {
      deliveryId: 'd1',
      courierId: 'rider-1',
      reasonId: 'reason-1',
      label: 'Flat tyre',
      labelEl: 'Σκασμένο λάστιχο',
      note: WORDS,
      status: 'OPEN',
      decidedAt: null,
      decidedByUserId: null,
      decisionNote: null,
      payAmount: null,
      payPolicy: null,
    },
    words: { note: null, decisionNote: null },
    closed: {
      approved: (at) => ({
        status: 'APPROVED',
        decisionNote: WORDS,
        decidedAt: at,
        decidedByUserId: 'admin-1',
        payAmount: 350,
        payPolicy: 'FULL_COMPENSATION',
      }),
      declined: (at) => ({ status: 'DECLINED', decisionNote: WORDS, decidedAt: at, decidedByUserId: 'admin-1' }),
    },
    closedWithNoDate: { status: 'WITHDRAWN' },
  },
  {
    table: 'splitRequest',
    open: {
      deliveryId: 'd1',
      courierId: 'rider-1',
      proposedLegs: [{ size: 'LARGE' }, { size: 'SMALL' }],
      finalLegs: null,
      status: 'OPEN',
      answeredAt: null,
      answeredByUserId: null,
      adminNote: WORDS,
    },
    words: { adminNote: null },
    closed: {
      confirmed: (at) => ({
        status: 'CONFIRMED',
        finalLegs: [{ size: 'LARGE' }, { size: 'SMALL' }],
        answeredAt: at,
        answeredByUserId: 'admin-1',
      }),
      refused: (at) => ({ status: 'REFUSED', answeredAt: at, answeredByUserId: 'admin-1' }),
    },
    closedWithNoDate: { status: 'VOID' },
  },
  {
    table: 'deliveryIssue',
    open: {
      deliveryId: 'd1',
      courierId: 'rider-1',
      reason: 'WRONG_ADDRESS',
      note: WORDS,
      handledAt: null,
      handledByUserId: null,
    },
    words: { note: null },
    closed: { handled: (at) => ({ handledAt: at, handledByUserId: 'admin-1' }) },
  },
  {
    table: 'productReport',
    open: {
      deliveryId: 'd1',
      kind: 'MISSING_ITEM',
      source: 'COURIER',
      reporterUserId: 'user-1',
      // A dish, kept on purpose.
      itemName: 'Moussaka',
      note: WORDS,
      resolvedAt: null,
      resolvedByUserId: null,
      resolution: null,
    },
    words: { note: null, resolution: null },
    closed: { resolved: (at) => ({ resolvedAt: at, resolvedByUserId: 'admin-1', resolution: WORDS }) },
  },
  {
    table: 'sosIncident',
    open: {
      deliveryId: 'd1',
      courierId: 'rider-1',
      startedAt: OPENED,
      safeAt: null,
      falseAlarmAt: null,
      closedAt: null,
      closedByUserId: null,
      outcome: null,
      note: WORDS,
    },
    words: { note: null },
    closed: { closed: (at) => ({ closedAt: at, closedByUserId: 'admin-1', outcome: 'HELP_ARRIVED' }) },
  },
]
// One line per kind and way of closing: ['complaint', 'upheld', kind, close].
const WAYS = KINDS.flatMap((kind) =>
  Object.entries(kind.closed).map(([way, close]) => [kind.table, way, kind, close] as const)
)

describe('CaseTextEraserService (spec 0078, AC-7)', () => {
  let db: FakeDatabase
  let service: CaseTextEraserService
  let months: number
  let logged: string[]
  let photos: Set<string>
  let storage: { delete: jest.Mock }

  beforeEach(() => {
    db = new FakeDatabase()
    months = 24
    logged = []
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...words: unknown[]) => {
        logged.push(words.map(String).join(' '))
      })
    }
    photos = new Set()
    // Like MinIO: deleting a file that is not there is no error.
    storage = {
      delete: jest.fn(async (key: string) => {
        db.log.push(`photo deleted ${key}`)
        photos.delete(key)
      }),
    }
    service = new CaseTextEraserService(
      new CaseTextErasureRepository(db.prisma),
      { instanceConfig: { getCaseTextRetentionMonths: async () => months } } as unknown as ConfigDomainService,
      storage as unknown as StorageProvider
    )
  })

  afterEach(() => jest.restoreAllMocks())

  const add = (kind: CaseKind, id: string, extra: Record<string, unknown> = {}): Row =>
    db.add(kind.table, { id, createdAt: OPENED, textErasedAt: null, ...kind.open, ...extra })
  const copyOf = (table: string, id: string) => ({ ...db.get(table, id) })
  const everything = () => JSON.stringify(db.tables)

  test('covers the seven kinds of case the spec names', () => {
    expect(KINDS.map((kind) => kind.table).sort()).toEqual([
      'complaint',
      'deliveryIssue',
      'deliveryRemovalRequest',
      'productReport',
      'reviewRequest',
      'sosIncident',
      'splitRequest',
    ])
  })

  describe('a closed case loses the words 24 months after it closed, and keeps everything else', () => {
    test.each(WAYS)('%s, %s', async (table, _way, kind, close) => {
      const before = { ...add(kind, 'old', close(monthsAgo(24))) }

      expect(await service.eraseDue(NOW)).toBe(1)

      // Kinds, codes, findings, dates, amounts and who decided are all in `before`.
      expect(db.get(table, 'old')).toEqual({ ...before, ...kind.words, textErasedAt: NOW })
      expect(everything()).not.toContain(WORDS)
    })

    test.each(WAYS)(
      '%s, %s: closed 23 months ago, though opened 40 months ago, is left alone',
      async (table, _way, kind, close) => {
        const before = { ...add(kind, 'late', close(monthsAgo(23))) }
        expect(await service.eraseDue(NOW)).toBe(0)
        expect(copyOf(table, 'late')).toEqual(before)
      }
    )

    test.each(KINDS.map((kind) => [kind.table, kind] as const))(
      '%s: still open after 40 months is left alone',
      async (table, kind) => {
        const before = { ...add(kind, 'open') }
        expect(await service.eraseDue(NOW)).toBe(0)
        expect(copyOf(table, 'open')).toEqual(before)
      }
    )

    test('a complaint waiting for the rider to reply is open too', async () => {
      add(KINDS[0] as CaseKind, 'waiting', { status: 'AWAITING_REPLY' })
      expect(await service.eraseDue(NOW)).toBe(0)
      expect(db.get('complaint', 'waiting').text).toBe(WORDS)
    })

    const DATELESS = KINDS.filter((kind) => kind.closedWithNoDate).map((kind) => [kind.table, kind] as const)
    test.each(DATELESS)('%s: closed with no closing date counts from the day it was made', async (table, kind) => {
      add(kind, 'old', { ...kind.closedWithNoDate, createdAt: monthsAgo(24) })
      add(kind, 'late', { ...kind.closedWithNoDate, createdAt: monthsAgo(23) })
      expect(await service.eraseDue(NOW)).toBe(1)
      expect(db.get(table, 'old').textErasedAt).toEqual(NOW)
      expect(db.get(table, 'late').textErasedAt).toBeNull()
    })

    test.each(WAYS)("%s, %s: the period is the co-op's setting", async (table, _way, kind, close) => {
      add(kind, 'c', close(monthsAgo(6)))
      months = 7
      expect(await service.eraseDue(NOW)).toBe(0)
      months = 6
      expect(await service.eraseDue(NOW)).toBe(1)
      expect(db.get(table, 'c').textErasedAt).toEqual(NOW)
    })

    const OPTIONAL = KINDS.filter((kind) => Object.values(kind.words).every((erased) => erased === null))
    test.each(OPTIONAL.map((kind) => [kind.table, kind] as const))(
      '%s: a case where nobody wrote anything is not marked as erased',
      async (table, kind) => {
        const silent = Object.fromEntries(Object.keys(kind.words).map((column) => [column, null]))
        const close = Object.values(kind.closed)[0]
        add(kind, 'silent', { ...close?.(monthsAgo(30)), ...silent })
        expect(await service.eraseDue(NOW)).toBe(0)
        expect(db.get(table, 'silent').textErasedAt).toBeNull()
      }
    )
  })

  describe('a complaint’s photo', () => {
    const complaint = KINDS[0] as CaseKind
    const withPhoto = (id: string, at = monthsAgo(24)) => {
      photos.add(`complaints/${id}.jpg`)
      // Only a rider can add a photo.
      return add(complaint, id, {
        filedBy: 'RIDER',
        about: 'CUSTOMER',
        status: 'DECIDED',
        finding: 'UPHELD',
        outcome: WORDS,
        decidedAt: at,
        photoKey: `complaints/${id}.jpg`,
      })
    }

    test('is deleted from the storage, and only then is its key cleared', async () => {
      withPhoto('c1')
      expect(await service.eraseDue(NOW)).toBe(1)
      expect([...photos]).toEqual([])
      expect(db.get('complaint', 'c1')).toMatchObject({
        photoKey: null,
        text: '',
        finding: 'UPHELD',
        textErasedAt: NOW,
      })
      expect(db.log.indexOf('photo deleted complaints/c1.jpg')).toBeGreaterThanOrEqual(0)
      expect(db.log.indexOf('photo deleted complaints/c1.jpg')).toBeLessThan(db.log.indexOf('complaint.updateMany'))
    })

    test('stays while the complaint is inside its period, and the storage is not asked for one that has none', async () => {
      withPhoto('late', monthsAgo(23))
      add(complaint, 'plain', { status: 'DECIDED', finding: 'NO_FAULT', decidedAt: monthsAgo(24) })
      expect(await service.eraseDue(NOW)).toBe(1)
      expect([...photos]).toEqual(['complaints/late.jpg'])
      expect(storage.delete).not.toHaveBeenCalled()
    })

    test('the storage fails: that complaint keeps its key and its words, the others go on, the next night finishes', async () => {
      const before = { ...withPhoto('c2') }
      withPhoto('c1')
      withPhoto('c3')
      const review = KINDS[1] as CaseKind
      add(review, 'r1', { status: 'WITHDRAWN', withdrawnAt: monthsAgo(24) })
      storage.delete.mockImplementationOnce(async (key: string) => photos.delete(key))
      storage.delete.mockImplementationOnce(async () => {
        throw new Error('storage down')
      })

      await expect(service.eraseDue(NOW)).rejects.toThrow('complaint texts and photos')

      // The key still says where the photo is, so nothing is lost sight of.
      expect(copyOf('complaint', 'c2')).toEqual(before)
      expect([...photos]).toEqual(['complaints/c2.jpg'])
      expect(['c1', 'c3'].map((id) => db.get('complaint', id).text)).toEqual(['', ''])
      expect(db.get('reviewRequest', 'r1').note).toBe('')

      expect(await service.eraseDue(NOW)).toBe(1)
      expect([...photos]).toEqual([])
      expect(db.get('complaint', 'c2')).toMatchObject({ photoKey: null, text: '', textErasedAt: NOW })
    })

    test('already gone, because a run stopped between the two steps: the words go the next night', async () => {
      withPhoto('c1')
      db.failOn = (write) => write === 'complaint.updateMany'
      await expect(service.eraseDue(NOW)).rejects.toThrow()
      expect([...photos]).toEqual([])
      expect(db.get('complaint', 'c1').text).toBe(WORDS)

      db.failOn = null
      expect(await service.eraseDue(NOW)).toBe(1)
      expect(everything()).not.toContain(WORDS)
    })
  })

  describe('event notes', () => {
    const note = (id: string, at: Date, extra: Partial<Row> = {}) =>
      addEvent(db, id, 'd1', at, {
        type: 'CANCELED',
        newStatus: 'CANCELED',
        courierId: 'rider-1',
        ...eventText('CANCELED_BY_ADMIN_WITH_NOTE', { cancelledBy: 'ADMIN', note: WORDS }),
        ...extra,
      })

    test('count from the event itself: the note of one 24 months old goes, of one 23 months old stays', async () => {
      const old = { ...note('old', monthsAgo(24)) }
      const late = { ...note('late', monthsAgo(23)) }

      expect(await service.eraseDue(NOW)).toBe(1)

      expect(db.get('deliveryEvent', 'late')).toEqual(late)
      const { message, messageParams, ...rest } = db.get('deliveryEvent', 'old')
      const { message: _message, messageParams: _params, ...kept } = old
      expect(rest).toEqual(kept)
      expect(messageParams).toEqual({ cancelledBy: 'ADMIN', note: '', noteErased: true })
      expect(message).toContain('(text erased)')
      expect(message).not.toContain(WORDS)
    })

    test('do not wait for the delivery or its case: an open case keeps its own words, not the old event’s', async () => {
      addDelivery(db, 'd1', monthsAgo(24))
      add(KINDS[0] as CaseKind, 'open')
      note('old', monthsAgo(24))
      expect(await service.eraseDue(NOW)).toBe(1)
      expect(db.get('complaint', 'open').text).toBe(WORDS)
      expect(JSON.stringify(db.get('deliveryEvent', 'old'))).not.toContain(WORDS)
    })

    test('an event with no note, and one from before the codes, are left exactly as they are', async () => {
      const coded = { ...addEvent(db, 'coded', 'd1', monthsAgo(30), { ...eventText('FOOD_RETURNED', {}) }) }
      const plain = { ...addEvent(db, 'plain', 'd1', monthsAgo(30), { message: 'written by hand' }) }
      expect(await service.eraseDue(NOW)).toBe(0)
      expect(db.get('deliveryEvent', 'coded')).toEqual(coded)
      expect(db.get('deliveryEvent', 'plain')).toEqual(plain)
    })

    test('what another eraser wrote into the event since the list was read is kept, not undone', async () => {
      note('old', monthsAgo(24))
      db.onLock = (table) => {
        if (table !== 'DeliveryEvent') return
        const event = db.get('deliveryEvent', 'old')
        event.messageParams = { ...(event.messageParams as object), cancelledBy: '' }
      }
      expect(await service.eraseDue(NOW)).toBe(1)
      expect(db.get('deliveryEvent', 'old').messageParams).toEqual({ cancelledBy: '', note: '', noteErased: true })
    })

    test('one whose note went just before the lock is left as it is, and not counted', async () => {
      note('old', monthsAgo(24))
      db.onLock = (table) => {
        if (table === 'DeliveryEvent') db.get('deliveryEvent', 'old').messageParams = { note: '', noteErased: true }
      }
      expect(await service.eraseDue(NOW)).toBe(0)
    })

    test('one that fails is tried again the next night, and the others are erased', async () => {
      for (const id of ['e1', 'e2', 'e3']) note(id, monthsAgo(24))
      db.failOn = (write, where) => write === 'deliveryEvent.update' && where.id === 'e2'
      await expect(service.eraseDue(NOW)).rejects.toThrow('event notes')
      const left = () => ['e1', 'e2', 'e3'].filter((id) => JSON.stringify(db.get('deliveryEvent', id)).includes(WORDS))
      expect(left()).toEqual(['e2'])
      db.failOn = null
      expect(await service.eraseDue(NOW)).toBe(1)
      expect(left()).toEqual([])
    })

    test('a backlog larger than one batch is worked through in one night', async () => {
      for (let i = 0; i < 1203; i++) note(`e${String(i).padStart(5, '0')}`, monthsAgo(24))
      expect(await service.eraseDue(NOW)).toBe(1203)
      expect(everything()).not.toContain(WORDS)
    })
  })

  describe('short reasons, on records that stay', () => {
    // [table, the text's column, the date it counts from, the rest of the row]
    const REASONS: [string, string, string, Record<string, unknown>][] = [
      [
        'courierCompensation',
        'message',
        'createdAt',
        { amount: 350, currencyCode: 'EUR', reason: 'WAITING', courierId: 'rider-1' },
      ],
      ['partnerBill', 'undoReason', 'undoneAt', { month: '2024-10', reference: 'A-12', undoneByLabel: 'admin' }],
      // Spec 0110 (AC-11): waived charge reason counted from waivedAt; amount, admin label, cause and waivedAt stay.
      [
        'partnerCharge',
        'waiveReason',
        'waivedAt',
        {
          partnerId: 'partner-1',
          deliveryId: 'd1',
          amount: 420,
          currencyCode: 'EUR',
          reason: 'CANCELLATION',
          waivedCause: 'ADMIN',
          waivedByUserId: 'admin-1',
          waivedByLabel: 'Eleni',
        },
      ],
      ['partnerAvailabilityChange', 'reason', 'createdAt', { action: 'DISABLED', partnerId: 'partner-1' }],
      ['dispatchStop', 'reasonText', 'createdAt', { reason: 'OTHER', startsAt: OPENED, endsAt: null }],
      [
        'courierAccountChange',
        'reason',
        'createdAt',
        { kind: 'DEACTIVATED', field: null, oldValue: null, newValue: null },
      ],
    ]

    test.each(REASONS)('%s.%s goes after the period, and nothing else of the row', async (table, column, date, row) => {
      const full = (id: string, at: Date) =>
        db.add(table, { id, createdAt: OPENED, ...row, [date]: at, [column]: WORDS })
      const old = { ...full('old', monthsAgo(24)) }
      const late = { ...full('late', monthsAgo(23)) }
      expect(await service.eraseDue(NOW)).toBe(1)
      expect(db.get(table, 'old')).toEqual({ ...old, [column]: null })
      expect(db.get(table, 'late')).toEqual(late)
    })

    test('a bill that was never undone is not touched', async () => {
      const bill = {
        ...db.add('partnerBill', { id: 'b', createdAt: OPENED, undoneAt: null, undoReason: null, month: '2023-08' }),
      }
      expect(await service.eraseDue(NOW)).toBe(0)
      expect(db.get('partnerBill', 'b')).toEqual(bill)
    })

    // Spec 0110 (AC-11): nightly erasing removes the reason from BOTH the waived PartnerCharge and its DeliveryEvent,
    // keeps amounts/admin label/dates, leaves unwaived charges untouched, and reports the due count in dryRun.
    test('Spec 0110 AC-11: nightly dryRun counts waived charge reasons and eraseDue clears both charge reason and event note', async () => {
      const dueCharge = {
        ...db.add('partnerCharge', {
          id: 'ch-old',
          deliveryId: 'd1',
          partnerId: 'partner-1',
          amount: 420,
          currencyCode: 'EUR',
          reason: 'CANCELLATION',
          createdAt: OPENED,
          waivedAt: monthsAgo(24),
          waivedCause: 'ADMIN',
          waivedByUserId: 'admin-1',
          waivedByLabel: 'Eleni',
          waiveReason: WORDS,
        }),
      }
      const unwaivedCharge = {
        ...db.add('partnerCharge', {
          id: 'ch-active',
          deliveryId: 'd2',
          partnerId: 'partner-1',
          amount: 300,
          currencyCode: 'EUR',
          reason: 'CANCELLATION',
          createdAt: OPENED,
          waivedAt: null,
          waiveReason: null,
        }),
      }
      addEvent(db, 'ev-waived', 'd1', monthsAgo(24), {
        type: 'PARTNER_CHARGE_WAIVED',
        ...eventText('PARTNER_CHARGE_WAIVED', {
          chargeReason: 'CANCELLATION',
          amount: 420,
          currency: 'EUR',
          chargeId: 'ch-old',
          note: WORDS,
        }),
      })

      const preview = await service.dryRun(NOW)
      expect(preview.due['waived charge reasons']).toBe(1)
      expect(preview.due['event notes']).toBe(1)
      // Dry run changed nothing.
      expect(db.get('partnerCharge', 'ch-old').waiveReason).toBe(WORDS)

      expect(await service.eraseDue(NOW)).toBe(2)

      // Charge reason is null; amount, admin label, cause, waivedAt all stay.
      expect(db.get('partnerCharge', 'ch-old')).toEqual({ ...dueCharge, waiveReason: null })
      expect(db.get('partnerCharge', 'ch-active')).toEqual(unwaivedCharge)

      // Event note is erased; amount, currency, chargeId, chargeReason stay.
      const ev = db.get('deliveryEvent', 'ev-waived')
      expect(JSON.stringify(ev)).not.toContain(WORDS)
      expect(ev.messageParams).toEqual({
        chargeReason: 'CANCELLATION',
        amount: 420,
        currency: 'EUR',
        chargeId: 'ch-old',
        note: '',
        noteErased: true,
      })
      expect(ev.message).toContain('(text erased)')
    })
  })

  const fillAll = () => {
    for (const kind of KINDS) {
      for (const [i, close] of Object.values(kind.closed).entries())
        add(kind, `${kind.table}-${i}`, close(monthsAgo(24)))
      add(kind, `${kind.table}-open`)
    }
    addEvent(db, 'e1', 'd1', monthsAgo(24), { ...eventText('ADMIN_NOTE', { note: WORDS }) })
    db.add('courierCompensation', { id: 'p1', createdAt: monthsAgo(24), amount: 350, message: WORDS })
  }

  test('running it again the same night changes nothing more', async () => {
    fillAll()
    expect(await service.eraseDue(NOW)).toBe(WAYS.length + 2)
    const after = everything()
    expect(await service.eraseDue(new Date(NOW.getTime() + 60 * 60 * 1000))).toBe(0)
    expect(everything()).toBe(after)
  })

  test.each(KINDS.map((kind) => kind.table))('%s failing never stops the other kinds', async (broken) => {
    fillAll()
    db.failOn = (write) => write === `${broken}.updateMany`
    await expect(service.eraseDue(NOW)).rejects.toThrow('Not everything could be erased')
    for (const [table, , kind] of WAYS) {
      const rows = Object.keys(kind.closed).map((_way, i) => db.get(table, `${table}-${i}`).textErasedAt)
      for (const erasedAt of rows) expect(erasedAt).toEqual(table === broken ? null : NOW)
    }
    expect(JSON.stringify(db.get('deliveryEvent', 'e1'))).not.toContain(WORDS)
    expect(db.get('courierCompensation', 'p1').message).toBeNull()
  })

  test('no log line quotes anyone, when it works and when it fails', async () => {
    fillAll()
    db.failOn = (write) => write === 'sosIncident.updateMany'
    await expect(service.eraseDue(NOW)).rejects.toThrow()
    expect(logged.length).toBeGreaterThan(0)
    expect(logged.join('\n')).not.toContain(WORDS)
  })

  test('the dry run counts what the night then erases, and changes nothing', async () => {
    fillAll()
    const before = everything()
    const { months: asked, due } = await service.dryRun(NOW)
    expect(asked).toBe(24)
    expect(everything()).toBe(before)
    const total = Object.values(due).reduce((sum, count) => sum + count, 0)
    expect(total).toBe(WAYS.length + 2)
    expect(await service.eraseDue(NOW)).toBe(total)
  })
})
