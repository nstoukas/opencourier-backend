import { CaseTextErasureRepository } from 'src/persistence/repositories/case-text-erasure.repository'
import { StorageProvider } from 'src/services/storage/models/StorageProvider'
import { eraseCaseWordsOfDelivery } from './delivery-case-words'
import { addEvent, FakeDatabase } from './privacy-fixtures.spec'

// Spec 0078 (row 46 slice 5), AC-17 and AC-28: the words of one delivery's cases, closed ones only (a request) or every
// one (erase again). The real repository on the fake database; the photo store records what it was asked to delete.
const NOW = new Date('2026-12-18T10:00:00Z')
const DAY_MS = 24 * 60 * 60 * 1000
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS)

describe('eraseCaseWordsOfDelivery (spec 0078, AC-17, AC-28)', () => {
  let db: FakeDatabase
  let texts: CaseTextErasureRepository
  let photoStorage: StorageProvider
  // The photo keys deleted, and whether the complaint still named the photo at that moment.
  let deleted: { key: string; stillNamed: boolean }[]

  beforeEach(() => {
    db = new FakeDatabase()
    texts = new CaseTextErasureRepository(db.prisma)
    deleted = []
    photoStorage = {
      delete: async (key: string) => {
        deleted.push({ key, stillNamed: (db.tables.complaint ?? []).some((c) => c.photoKey === key) })
      },
    } as unknown as StorageProvider
    for (const deliveryId of ['d-1', 'd-2']) {
      db.add('complaint', {
        id: `closed-${deliveryId}`,
        deliveryId,
        status: 'DECIDED',
        text: 'closed words',
        riderReply: null,
        outcome: 'ok',
        withdrawnReason: null,
        photoKey: `photo-closed-${deliveryId}`,
        decidedAt: daysAgo(3),
        withdrawnAt: null,
        createdAt: daysAgo(6),
        textErasedAt: null,
      })
      db.add('complaint', {
        id: `open-${deliveryId}`,
        deliveryId,
        status: 'OPEN',
        text: 'open words',
        riderReply: null,
        outcome: null,
        withdrawnReason: null,
        photoKey: null,
        decidedAt: null,
        withdrawnAt: null,
        createdAt: daysAgo(1),
        textErasedAt: null,
      })
      db.add('deliveryIssue', {
        id: `issue-${deliveryId}`,
        deliveryId,
        note: 'issue words',
        handledAt: null,
        textErasedAt: null,
      })
      db.add('deliveryIssue', {
        id: `issue-handled-${deliveryId}`,
        deliveryId,
        note: 'handled words',
        handledAt: daysAgo(2),
        textErasedAt: null,
      })
    }
  })

  const noteOnEvent = (id: string, deliveryId: string) =>
    addEvent(db, id, deliveryId, daysAgo(2), {
      messageCode: 'REASSIGNED_WITH_NOTE',
      messageParams: { note: 'secret words', droppedCourierId: 'a', newCourierId: 'b' },
    })

  test('CLOSED: erases the closed cases and leaves the open ones with their words', async () => {
    await eraseCaseWordsOfDelivery(texts, photoStorage, 'd-1', NOW, 'CLOSED')

    expect(db.get('complaint', 'closed-d-1')).toMatchObject({ text: '', photoKey: null, textErasedAt: NOW })
    expect(db.get('deliveryIssue', 'issue-handled-d-1')).toMatchObject({ note: null, textErasedAt: NOW })
    expect(db.get('complaint', 'open-d-1')).toMatchObject({ text: 'open words', textErasedAt: null })
    expect(db.get('deliveryIssue', 'issue-d-1')).toMatchObject({ note: 'issue words', textErasedAt: null })
  })

  test('EVERY: erases the open cases too', async () => {
    await eraseCaseWordsOfDelivery(texts, photoStorage, 'd-1', NOW, 'EVERY')

    expect(db.get('complaint', 'open-d-1')).toMatchObject({ text: '', textErasedAt: NOW })
    expect(db.get('complaint', 'closed-d-1')).toMatchObject({ text: '', textErasedAt: NOW })
    expect(db.get('deliveryIssue', 'issue-d-1')).toMatchObject({ note: null, textErasedAt: NOW })
    expect(db.get('deliveryIssue', 'issue-handled-d-1')).toMatchObject({ note: null, textErasedAt: NOW })
  })

  test.each(['CLOSED', 'EVERY'] as const)('%s: another delivery is not touched', async (scope) => {
    const before = JSON.stringify([
      db.get('complaint', 'closed-d-2'),
      db.get('complaint', 'open-d-2'),
      db.get('deliveryIssue', 'issue-d-2'),
    ])
    await eraseCaseWordsOfDelivery(texts, photoStorage, 'd-1', NOW, scope)
    expect(
      JSON.stringify([
        db.get('complaint', 'closed-d-2'),
        db.get('complaint', 'open-d-2'),
        db.get('deliveryIssue', 'issue-d-2'),
      ])
    ).toBe(before)
    expect(deleted.map((d) => d.key)).toEqual(['photo-closed-d-1'])
  })

  test.each(['CLOSED', 'EVERY'] as const)(
    '%s: the photo is deleted from storage while the complaint still names it',
    async (scope) => {
      await eraseCaseWordsOfDelivery(texts, photoStorage, 'd-1', NOW, scope)
      expect(deleted).toEqual([{ key: 'photo-closed-d-1', stillNamed: true }])
    }
  )

  test('a complaint with no photo deletes none', async () => {
    db.get('complaint', 'closed-d-1').photoKey = null
    await eraseCaseWordsOfDelivery(texts, photoStorage, 'd-1', NOW, 'EVERY')
    expect(deleted).toEqual([])
  })

  test('if the photo cannot be deleted the complaint keeps its words and its key, so a retry finds it', async () => {
    photoStorage = { delete: async () => Promise.reject(new Error('storage is down')) } as unknown as StorageProvider
    await expect(eraseCaseWordsOfDelivery(texts, photoStorage, 'd-1', NOW, 'EVERY')).rejects.toThrow('storage is down')
    expect(db.get('complaint', 'closed-d-1')).toMatchObject({ text: 'closed words', photoKey: 'photo-closed-d-1' })
  })

  test.each(['CLOSED', 'EVERY'] as const)(
    "%s: the notes on this delivery's events go, whatever their age, and no other delivery's",
    async (scope) => {
      noteOnEvent('e-1', 'd-1')
      noteOnEvent('e-2', 'd-2')

      await eraseCaseWordsOfDelivery(texts, photoStorage, 'd-1', NOW, scope)

      expect(JSON.stringify(db.get('deliveryEvent', 'e-1'))).not.toContain('secret words')
      expect(db.get('deliveryEvent', 'e-1').messageCode).toBe('REASSIGNED_WITH_NOTE')
      expect(JSON.stringify(db.get('deliveryEvent', 'e-2'))).toContain('secret words')
    }
  )

  // Spec 0110 (AC-11): a customer's erasure request (CLOSED) and erase-again (EVERY) erase the waive reason on BOTH the
  // PartnerCharge row and the DeliveryEvent row for this delivery immediately, keeping amounts, admin name and dates.
  test.each(['CLOSED', 'EVERY'] as const)(
    '%s: erases waiveReason on the charge and note on the correction/waive events for this delivery only (Spec 0110, AC-11)',
    async (scope) => {
      const charge1 = {
        id: 'ch-1',
        deliveryId: 'd-1',
        partnerId: 'partner-1',
        amount: 420,
        currencyCode: 'EUR',
        reason: 'CANCELLATION',
        waivedAt: NOW, // Waived right now — must still be erased immediately!
        waivedCause: 'ADMIN',
        waivedByUserId: 'admin-1',
        waivedByLabel: 'Eleni (eleni@coop.gr)',
        waiveReason: 'Customer Maria complained loudly',
      }
      const charge2 = {
        ...charge1,
        id: 'ch-2',
        deliveryId: 'd-2',
        waiveReason: 'Other delivery reason',
      }
      db.add('partnerCharge', { ...charge1 })
      db.add('partnerCharge', { ...charge2 })

      addEvent(db, 'ev-waive-1', 'd-1', daysAgo(1), {
        type: 'PARTNER_CHARGE_WAIVED',
        messageCode: 'PARTNER_CHARGE_WAIVED',
        messageParams: {
          chargeReason: 'CANCELLATION',
          amount: 420,
          currency: 'EUR',
          chargeId: 'ch-1',
          note: 'Customer Maria complained loudly',
        },
      })
      addEvent(db, 'ev-corr-1', 'd-1', daysAgo(1), {
        type: 'CANCELLATION_CORRECTED',
        messageCode: 'CANCELLATION_CORRECTED_CHARGE_WAIVED',
        messageParams: {
          from: 'RESTAURANT',
          to: 'CUSTOMER',
          amount: 420,
          currency: 'EUR',
          chargeId: 'ch-1',
          note: 'Customer Maria complained loudly',
        },
      })
      addEvent(db, 'ev-waive-2', 'd-2', daysAgo(1), {
        type: 'PARTNER_CHARGE_WAIVED',
        messageCode: 'PARTNER_CHARGE_WAIVED',
        messageParams: {
          chargeReason: 'CANCELLATION',
          amount: 420,
          currency: 'EUR',
          chargeId: 'ch-2',
          note: 'Other delivery reason',
        },
      })

      await eraseCaseWordsOfDelivery(texts, photoStorage, 'd-1', NOW, scope)

      // d-1 charge: waiveReason is null, everything else stays intact.
      expect(db.get('partnerCharge', 'ch-1')).toEqual({ ...charge1, waiveReason: null })
      // d-2 charge: untouched.
      expect(db.get('partnerCharge', 'ch-2')).toEqual(charge2)

      // d-1 events: note gone, amounts / codes / ids stay.
      for (const id of ['ev-waive-1', 'ev-corr-1']) {
        const ev = db.get('deliveryEvent', id)
        expect(JSON.stringify(ev)).not.toContain('Customer Maria complained loudly')
        expect(ev.messageParams).toMatchObject({ amount: 420, currency: 'EUR', chargeId: 'ch-1', note: '', noteErased: true })
        expect(ev.message).toContain('(text erased)')
      }
      // d-2 event: untouched.
      expect(JSON.stringify(db.get('deliveryEvent', 'ev-waive-2'))).toContain('Other delivery reason')
    }
  )

  test('a case closed at this very moment is erased by CLOSED', async () => {
    db.get('complaint', 'closed-d-1').decidedAt = NOW
    await eraseCaseWordsOfDelivery(texts, photoStorage, 'd-1', NOW, 'CLOSED')
    expect(db.get('complaint', 'closed-d-1').text).toBe('')
  })
  // One closed case of each of the six kinds besides complaints, and one still open, each holding words. `field` is the
  // column that holds them. The dates make a closed case closed 3 days ago, and leave an open one with none.
  const KINDS = [
    {
      table: 'reviewRequest',
      field: 'note',
      closed: { status: 'ANSWERED', answeredAt: daysAgo(3), withdrawnAt: null, createdAt: daysAgo(6) },
      open: { status: 'OPEN', answeredAt: null, withdrawnAt: null, createdAt: daysAgo(1) },
    },
    {
      table: 'deliveryRemovalRequest',
      field: 'note',
      closed: { status: 'APPROVED', decidedAt: daysAgo(3), createdAt: daysAgo(6) },
      open: { status: 'OPEN', decidedAt: null, createdAt: daysAgo(1) },
    },
    {
      table: 'splitRequest',
      field: 'adminNote',
      closed: { status: 'CONFIRMED', answeredAt: daysAgo(3), createdAt: daysAgo(6) },
      open: { status: 'OPEN', answeredAt: null, createdAt: daysAgo(1) },
    },
    { table: 'deliveryIssue', field: 'note', closed: { handledAt: daysAgo(3) }, open: { handledAt: null } },
    {
      table: 'productReport',
      field: 'note',
      closed: { resolvedAt: daysAgo(3), resolution: 'closed words' },
      open: { resolvedAt: null, resolution: null },
    },
    { table: 'sosIncident', field: 'note', closed: { closedAt: daysAgo(3) }, open: { closedAt: null } },
  ]

  describe.each(KINDS)('$table (CLOSED, the request path)', ({ table, field, closed, open }) => {
    beforeEach(() => {
      for (const deliveryId of ['d-1', 'd-2']) {
        db.add(table, {
          id: `closed-${table}-${deliveryId}`,
          deliveryId,
          [field]: 'closed words',
          textErasedAt: null,
          ...closed,
        })
        db.add(table, {
          id: `open-${table}-${deliveryId}`,
          deliveryId,
          [field]: 'open words',
          textErasedAt: null,
          ...open,
        })
      }
    })

    test('a closed one loses its words, an open one keeps them, and another delivery is untouched', async () => {
      await eraseCaseWordsOfDelivery(texts, photoStorage, 'd-1', NOW, 'CLOSED')

      expect(db.get(table, `closed-${table}-d-1`)[field]).not.toBe('closed words')
      expect(db.get(table, `closed-${table}-d-1`).textErasedAt).toEqual(NOW)
      expect(db.get(table, `open-${table}-d-1`)).toMatchObject({ [field]: 'open words', textErasedAt: null })
      expect(db.get(table, `closed-${table}-d-2`)).toMatchObject({ [field]: 'closed words', textErasedAt: null })
    })

    test('EVERY erases the open one too', async () => {
      await eraseCaseWordsOfDelivery(texts, photoStorage, 'd-1', NOW, 'EVERY')

      expect(db.get(table, `open-${table}-d-1`)[field]).not.toBe('open words')
      expect(db.get(table, `open-${table}-d-1`).textErasedAt).toEqual(NOW)
    })
  })
})
