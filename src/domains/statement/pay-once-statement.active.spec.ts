import { EnumCourierCompensationReason } from '@prisma/types'
import { eventText } from 'src/domains/delivery-event/event-text'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { statementCsv } from './statement-csv'
import { STATEMENT_LABELS } from './statement-labels'
import { buildStatement, jobRow, otherNote } from './statement-model'
import { statementPdf } from './statement-pdf'
import { compensation, day, statementModel, statementRow, workedJob } from './statement-test-fixtures'

// Spec 0068 (AC-4, AC-5, AC-6): DISPATCH_STOP label, settled payout line at 0 with
// "(settled into the delivery)" / "(συμψηφίστηκε στη διανομή)" in statement model, CSV and PDF,
// and Greek/English event wording for the three new event types.

const R = EnumCourierCompensationReason
const NOW = new Date('2026-11-21T10:00:00Z')

function parseCsv(csv: string): string[][] {
  return csv
    .slice(1)
    .split('\r\n')
    .map((line) => {
      if (line === '') return []
      const cells: string[] = []
      const pattern = /"((?:[^"]|"")*)"(;|$)/y
      let match = pattern.exec(line)
      while (match) {
        cells.push((match[1] ?? '').replace(/""/g, '"'))
        if (match[2] === '') break
        match = pattern.exec(line)
      }
      return cells
    })
}

describe('Spec 0068 AC-4, AC-5, AC-6: Statement lines, labels, CSV, PDF and event wording', () => {
  describe('STATEMENT_LABELS & otherNote (AC-5)', () => {
    test('DISPATCH_STOP has its own Greek and English labels, never the Reassignment label', () => {
      expect(STATEMENT_LABELS.en.reasons.DISPATCH_STOP).toBe('Dispatch stop')
      expect(STATEMENT_LABELS.en.reasons.DISPATCH_STOP).not.toBe(STATEMENT_LABELS.en.reasons.REASSIGNMENT)
      expect(STATEMENT_LABELS.el.reasons.DISPATCH_STOP).toBe('Παύση διανομών')
      expect(STATEMENT_LABELS.el.reasons.DISPATCH_STOP).not.toBe(STATEMENT_LABELS.el.reasons.REASSIGNMENT)

      expect(STATEMENT_LABELS.en.settledIntoDelivery).toBe('settled into the delivery')
      expect(STATEMENT_LABELS.el.settledIntoDelivery).toBe('συμψηφίστηκε στη διανομή')
    })

    test('otherNote formats settled lines with "(settled into the delivery)" / "(συμψηφίστηκε στη διανομή)" and keeps unsettled plain', () => {
      const row = {
        otherReasons: [R.DISPATCH_STOP, R.REASSIGNMENT],
        otherLines: [
          { reason: R.DISPATCH_STOP, settled: true },
          { reason: R.REASSIGNMENT, settled: false },
        ],
      }

      expect(otherNote(row, STATEMENT_LABELS.en)).toBe('Dispatch stop (settled into the delivery), Reassignment')
      expect(otherNote(row, STATEMENT_LABELS.el)).toBe(
        'Παύση διανομών (συμψηφίστηκε στη διανομή), Αλλαγή διανομέα'
      )
    })

    test('otherNote falls back to otherReasons (all unsettled) when otherLines is empty', () => {
      expect(
        otherNote({ otherReasons: [R.DISPATCH_STOP], otherLines: [] }, STATEMENT_LABELS.en)
      ).toBe('Dispatch stop')
    })
  })

  describe('jobRow & buildStatement (AC-4, AC-5)', () => {
    test('unsettled DISPATCH_STOP lands in Other and adds to totalCents', () => {
      const row = jobRow(
        workedJob({
          droppedOff: false,
          deliveryMoneyCents: 0,
          compensations: [compensation(R.DISPATCH_STOP, 500)],
        }),
        0,
        NOW
      )

      expect(row.otherCents).toBe(500)
      expect(row.otherReasons).toEqual([R.DISPATCH_STOP])
      expect(row.otherLines).toEqual([{ reason: R.DISPATCH_STOP, settled: false }])
      expect(row.totalCents).toBe(500)
    })

    test('settled DISPATCH_STOP adds 0 to Other and totalCents, and records settled: true in otherLines', () => {
      const settledComp = {
        ...compensation(R.DISPATCH_STOP, 0),
        settledAmountCents: 500,
      }
      const row = jobRow(
        workedJob({
          droppedOff: true,
          deliveryMoneyCents: 500,
          compensations: [settledComp],
        }),
        0,
        NOW
      )

      expect(row.deliveryPayCents).toBe(500)
      expect(row.otherCents).toBe(0)
      expect(row.otherReasons).toEqual([R.DISPATCH_STOP])
      expect(row.otherLines).toEqual([{ reason: R.DISPATCH_STOP, settled: true }])
      expect(row.totalCents).toBe(500)
    })

    test('both an unsettled and a settled payout of the same reason appear as two distinct otherLines, summing only the unsettled one', () => {
      const row = jobRow(
        workedJob({
          droppedOff: true,
          deliveryMoneyCents: 500,
          compensations: [
            { ...compensation(R.DISPATCH_STOP, 0, '2026-10-05T07:40:00Z'), settledAmountCents: 500 },
            compensation(R.DISPATCH_STOP, 300, '2026-10-05T07:50:00Z'),
          ],
        }),
        0,
        NOW
      )

      expect(row.otherCents).toBe(300)
      expect(row.otherLines).toEqual([
        { reason: R.DISPATCH_STOP, settled: true },
        { reason: R.DISPATCH_STOP, settled: false },
      ])
      expect(row.totalCents).toBe(800)
    })

    test('buildStatement addedLaterCents counts a settled late payout as 0', () => {
      const monthStart = new Date('2026-09-30T21:00:00Z')
      const nextMonthStart = new Date('2026-10-31T22:00:00Z')
      const model = buildStatement({
        month: '2026-10',
        monthStart,
        monthEnd: '2026-10-31',
        nextMonthStart,
        lang: 'en',
        coopName: 'Volos Riders',
        riderName: 'Nikos Rider',
        madeAt: NOW,
        source: {
          days: [day('2026-10-31', { moneyCents: 500, dropOffCount: 1, paidKm: 2.5 })],
          jobsInShifts: [
            workedJob({
              deliveryMoneyCents: 500,
              compensations: [
                { ...compensation(R.DISPATCH_STOP, 0, '2026-11-01T01:00:00Z'), settledAmountCents: 500 },
              ],
            }),
          ],
          jobsInNoShift: [],
          recordedFrom: new Date('2026-01-01T00:00:00Z'),
          currencyCode: 'EUR',
        },
        tipsByDelivery: new Map(),
      })

      expect(model.addedLaterCents).toBe(0)
      expect(model.totals.moneyCents).toBe(500)
    })
  })

  describe('statementCsv & statementPdf with settled payouts (AC-4, AC-5)', () => {
    test('CSV shows 0.00 in Other, delivery pay alone in Total, and "(settled into the delivery)" / "(συμψηφίστηκε στη διανομή)" in Note', () => {
      const settledRow = statementRow({
        deliveryPayCents: 500,
        tipsCents: 0,
        waitingCents: 0,
        otherCents: 0,
        otherReasons: [R.DISPATCH_STOP],
        otherLines: [{ reason: R.DISPATCH_STOP, settled: true }],
        totalCents: 500,
      })

      const enRows = parseCsv(statementCsv(statementModel({ lang: 'en', jobs: [settledRow] })))
      // Column 13 (0-based) = Other, 14 = Total, 15 = Note
      expect(enRows[1]?.[13]).toBe('0.00')
      expect(enRows[1]?.[14]).toBe('5.00')
      expect(enRows[1]?.[15]).toBe('Dispatch stop (settled into the delivery)')

      const elRows = parseCsv(statementCsv(statementModel({ lang: 'el', jobs: [settledRow] })))
      expect(elRows[1]?.[13]).toBe('0,00')
      expect(elRows[1]?.[14]).toBe('5,00')
      expect(elRows[1]?.[15]).toBe('Παύση διανομών (συμψηφίστηκε στη διανομή)')
    })

    test('PDF renders cleanly with a settled DISPATCH_STOP note in both English and Greek', async () => {
      const settledRow = statementRow({
        deliveryPayCents: 500,
        tipsCents: 0,
        waitingCents: 0,
        otherCents: 0,
        otherReasons: [R.DISPATCH_STOP],
        otherLines: [{ reason: R.DISPATCH_STOP, settled: true }],
        totalCents: 500,
      })

      const enPdf = await statementPdf(statementModel({ lang: 'en', jobs: [settledRow] }))
      const elPdf = await statementPdf(statementModel({ lang: 'el', jobs: [settledRow] }))
      expect(enPdf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
      expect(elPdf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    })

    // Spec 0068 review (AC-5): the PDF body is compressed, so spy on PDFDocument.prototype.text
    // to verify the Other cell is starred ("€0.00*" / "0,00 €*") whenever the row has a settled Other footnote.
    test('PDF stars the Other cell for a job whose only Other payout is settled (English and Greek) and leaves rows without Other notes unstarred', async () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const PDFDocument = require('pdfkit')
      const captureTexts = async (model: Parameters<typeof statementPdf>[0]): Promise<string[]> => {
        const spy = jest.spyOn(PDFDocument.prototype, 'text')
        try {
          await statementPdf(model)
          return spy.mock.calls.map((call) => String(call[0]))
        } finally {
          spy.mockRestore()
        }
      }

      const settledOnlyRow = statementRow({
        pickupName: 'Nosh',
        deliveryPayCents: 500,
        tipsCents: 0,
        waitingCents: 0,
        otherCents: 0,
        otherReasons: [R.DISPATCH_STOP],
        otherLines: [{ reason: R.DISPATCH_STOP, settled: true }],
        totalCents: 500,
      })
      const plainRow = statementRow({
        deliveryId: 'del-plain',
        pickupName: 'Plain Grill',
        deliveryPayCents: 500,
        tipsCents: 0,
        waitingCents: 0,
        otherCents: 0,
        otherReasons: [],
        otherLines: [],
        totalCents: 500,
      })

      const enTexts = await captureTexts(statementModel({ lang: 'en', jobs: [settledOnlyRow] }))
      expect(enTexts).toContain('€0.00*')
      expect(enTexts.some((t) => t.startsWith('* ') && t.includes('Nosh: Dispatch stop (settled into the delivery)'))).toBe(true)

      const elTexts = await captureTexts(statementModel({ lang: 'el', jobs: [settledOnlyRow] }))
      expect(elTexts).toContain('0,00 €*')
      expect(
        elTexts.some((t) => t.startsWith('* ') && t.includes('Nosh: Παύση διανομών (συμψηφίστηκε στη διανομή)'))
      ).toBe(true)

      const plainEnTexts = await captureTexts(statementModel({ lang: 'en', jobs: [plainRow] }))
      expect(plainEnTexts).not.toContain('€0.00*')
      expect(plainEnTexts.some((t) => t.startsWith('* '))).toBe(false)
    })
  })

  describe('Event wording in en.ts and el.ts (AC-6)', () => {
    test('all three new pay event codes exist in en.ts and el.ts and interpolate every required parameter', () => {
      const stopText = eventText('COURIER_PAID_FOR_DISPATCH_STOP', {
        courierId: 'c-1',
        amount: 650,
        currency: 'EUR',
        policy: 'FULL_COMPENSATION',
        awardId: 'aw-1',
      })
      expect(stopText.messageCode).toBe('COURIER_PAID_FOR_DISPATCH_STOP')
      expect(stopText.message).toContain('c-1')
      expect(stopText.message).toContain('650')
      expect(stopText.message).toContain('EUR')
      expect(stopText.message).toContain('FULL_COMPENSATION')
      expect(stopText.message).toContain('aw-1')
      expect(en.server.event.COURIER_PAID_FOR_DISPATCH_STOP).toContain('{{awardId}}')
      expect(el.server.event.COURIER_PAID_FOR_DISPATCH_STOP).toContain('{{awardId}}')

      const reassignText = eventText('COURIER_PAID_FOR_REASSIGNMENT', {
        courierId: 'c-2',
        amount: 325,
        currency: 'EUR',
        policy: 'HALF_COMPENSATION',
        awardId: 'aw-2',
      })
      expect(reassignText.messageCode).toBe('COURIER_PAID_FOR_REASSIGNMENT')
      expect(reassignText.message).toContain('c-2')
      expect(reassignText.message).toContain('325')
      expect(reassignText.message).toContain('HALF_COMPENSATION')
      expect(reassignText.message).toContain('aw-2')
      expect(en.server.event.COURIER_PAID_FOR_REASSIGNMENT).toContain('{{policy}}')
      expect(el.server.event.COURIER_PAID_FOR_REASSIGNMENT).toContain('{{policy}}')

      const settledText = eventText('COURIER_PAY_SETTLED', {
        courierId: 'c-3',
        amount: 650,
        currency: 'EUR',
        awardId: 'aw-3',
      })
      expect(settledText.messageCode).toBe('COURIER_PAY_SETTLED')
      expect(settledText.message).toContain('c-3')
      expect(settledText.message).toContain('650')
      expect(settledText.message).toContain('aw-3')
      expect(en.server.event.COURIER_PAY_SETTLED).toContain('{{awardId}}')
      expect(el.server.event.COURIER_PAY_SETTLED).toContain('{{awardId}}')
    })
  })
})
