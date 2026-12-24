import PDFDocument from 'pdfkit'
import { STATEMENT_LABELS } from 'src/domains/statement/statement-labels'
import { EnumJobEndLabel } from 'src/domains/time-worked/worked-shifts'
import { COPY_LABELS, copyJson, DataCopy } from './data-copy'
import { dataCopyPdf } from './data-copy-pdf'

// Spec 0078 (AC-16): the copy as a PDF, in Greek or English. "A rider's ... PDF shows monthly totals and the cases; the
// JSON holds every row." The page text is compressed in the file, so the words are read as they are written onto the
// page (`text`), which is all the PDF holds.

const at = (iso: string) => new Date(iso)

const riderCopy = (): DataCopy => ({
  subjectKind: 'RIDER',
  language: 'el',
  sections: [
    { key: 'profile', rows: [{ firstName: 'Nikos', lastName: 'Pappas' }] },
    {
      key: 'deliveries',
      rows: [
        {
          date: at('2026-11-03T10:00:00Z'),
          accepted: at('2026-11-03T10:05:00Z'),
          restaurant: 'Nosh',
          area: 'Κέντρο',
          status: 'DROPPED_OFF',
          total: 450,
          currency: 'EUR',
        },
        {
          date: at('2026-11-20T10:00:00Z'),
          accepted: at('2026-11-20T10:05:00Z'),
          restaurant: 'Grill House',
          area: 'Νέα Ιωνία',
          status: 'DROPPED_OFF',
          total: 300,
          currency: 'EUR',
        },
        // 23:30 UTC on 31 October is 1 November in Athens.
        {
          date: at('2026-10-31T23:30:00Z'),
          accepted: at('2026-10-31T23:30:00Z'),
          restaurant: 'Souvlaki Bar',
          area: 'Κέντρο',
          status: 'DROPPED_OFF',
          total: 100,
          currency: 'EUR',
        },
      ],
    },
    { key: 'pay', rows: [] },
    { key: 'complaints', rows: [{ date: at('2026-11-06T10:00:00Z'), text: 'He took my offer', filedByThem: false }] },
    { key: 'chat', rows: [] },
  ],
})

describe('dataCopyPdf (spec 0078, AC-16)', () => {
  let written: string[]

  beforeEach(() => {
    written = []
    const original = PDFDocument.prototype.text
    jest
      .spyOn(PDFDocument.prototype, 'text')
      .mockImplementation(function (this: PDFKit.PDFDocument, ...args: unknown[]) {
        if (typeof args[0] === 'string') written.push(args[0])
        return (original as (...a: unknown[]) => PDFKit.PDFDocument).apply(this, args)
      })
  })

  afterEach(() => jest.restoreAllMocks())

  test("a rider's deliveries are monthly totals by Athens month, never one row per delivery", async () => {
    const pdf = await dataCopyPdf(riderCopy(), 'en', 'Volos Riders Co-op', at('2026-12-17T08:00:00Z'))
    expect(pdf.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    const page = written.join('\n')
    expect(page).toContain(COPY_LABELS.en.deliveriesByMonth)
    expect(page).toContain(COPY_LABELS.en.payByMonth)
    // Row 295: Deliveries lists how many were delivered; Pay lists delivery pay, other pay, and both together.
    expect(page).toContain('Month: November 2026 · Delivered: 3')
    expect(page).toMatch(/Month: November 2026 · For deliveries: .*8\.50 · Other pay: .*0\.00 · Total: .*8\.50/)
    expect(page).not.toContain('October 2026')
    for (const restaurant of ['Nosh', 'Grill House', 'Souvlaki Bar']) expect(page).not.toContain(restaurant)
    // The cases are shown row by row, and the file says the data file holds every row.
    expect(page).toContain('He took my offer')
    expect(page).toContain(COPY_LABELS.en.fullListInFile)
  })

  test('Deliveries and Pay each have their own monthly sub-heading in English and Greek', async () => {
    // Slices the lines written inside a given section so swapping or sharing the two headings fails.
    const sectionLines = (lines: string[], startHeading: string, nextHeading: string) => {
      const start = lines.indexOf(startHeading)
      const end = lines.indexOf(nextHeading)
      expect(start).toBeGreaterThan(-1)
      expect(end).toBeGreaterThan(start)
      return lines.slice(start + 1, end)
    }

    for (const lang of ['en', 'el'] as const) {
      written = []
      const labels = COPY_LABELS[lang]
      expect(labels.deliveriesByMonth).not.toBe(labels.payByMonth)
      await dataCopyPdf(riderCopy(), lang, 'Co-op', at('2026-12-19T08:00:00Z'))

      const deliveriesLines = sectionLines(written, labels.sections.deliveries, labels.sections.pay)
      const payLines = sectionLines(written, labels.sections.pay, labels.sections.complaints)

      expect(deliveriesLines).toContain(labels.deliveriesByMonth)
      expect(deliveriesLines).not.toContain(labels.payByMonth)
      expect(payLines).toContain(labels.payByMonth)
      expect(payLines).not.toContain(labels.deliveriesByMonth)
    }
  })

  test('is worded in the language picked: Greek headings and the co-op name in the title', async () => {
    await dataCopyPdf(riderCopy(), 'el', 'Συνεταιρισμός Βόλου', at('2026-12-17T08:00:00Z'))
    const page = written.join('\n')
    expect(page).toContain(`${COPY_LABELS.el.title.RIDER} · Συνεταιρισμός Βόλου`)
    expect(page).toContain(COPY_LABELS.el.sections.deliveries)
    expect(page).toContain(COPY_LABELS.el.intro)
    expect(page).toContain(COPY_LABELS.el.empty)
    expect(page).not.toContain(COPY_LABELS.en.sections.deliveries)
  })

  test("a customer's deliveries are listed row by row, with status codes worded", async () => {
    const copy: DataCopy = {
      subjectKind: 'CUSTOMER',
      sections: [
        { key: 'deliveries', rows: [{ date: at('2026-11-03T10:00:00Z'), restaurant: 'Nosh', status: 'DROPPED_OFF' }] },
      ],
    }
    await dataCopyPdf(copy, 'en', 'Co-op', at('2026-12-17T08:00:00Z'))
    const page = written.join('\n')
    expect(page).toContain('Restaurant: Nosh')
    expect(page).not.toContain('Status: DROPPED_OFF')
  })

  describe('row 295: monthly true pay, accept month boundaries, complaint photos and new sections', () => {
    test('clause (a): groups money by ACCEPTED month on Athens time (cross-month, near midnight, and fallback when no accept)', async () => {
      const copy: DataCopy = {
        subjectKind: 'RIDER',
        sections: [
          {
            key: 'deliveries',
            rows: [
              // Created in Sept, accepted in Oct (23:30 Athens on 31 Oct = 21:30 UTC), delivered in Nov -> lands in 2026-10.
              {
                date: at('2026-09-30T23:55:00Z'),
                accepted: at('2026-10-31T21:30:00Z'),
                status: 'DROPPED_OFF',
                total: 420,
                currency: 'EUR',
              },
              // Created in Oct, accepted 10 min after Athens midnight (22:10 UTC = 00:10 Athens 1 Nov) -> lands in 2026-11.
              {
                date: at('2026-10-31T21:50:00Z'),
                accepted: at('2026-10-31T22:10:00Z'),
                status: 'DROPPED_OFF',
                total: 350,
                currency: 'EUR',
              },
              // Summer time (UTC+3): 21:30 UTC on 30 June is 00:30 Athens on 1 July -> lands in 2026-07.
              {
                date: at('2026-06-30T21:20:00Z'),
                accepted: at('2026-06-30T21:30:00Z'),
                status: 'DROPPED_OFF',
                total: 250,
                currency: 'EUR',
              },
              // Delivered job with no accept on record: falls back to its own `date` (2026-08) and still counts.
              {
                date: at('2026-08-15T10:00:00Z'),
                accepted: null,
                status: 'DROPPED_OFF',
                total: 500,
                currency: 'EUR',
              },
            ],
          },
          { key: 'pay', rows: [] },
        ],
      }

      await dataCopyPdf(copy, 'en', 'Co-op', at('2026-12-19T08:00:00Z'))
      const page = written.join('\n')

      expect(page).toContain('Month: July 2026 · Delivered: 1')
      expect(page).toContain('Month: August 2026 · Delivered: 1')
      expect(page).toContain('Month: October 2026 · Delivered: 1')
      expect(page).toContain('Month: November 2026 · Delivered: 1')
      expect(page).not.toContain('Month: June 2026')
      expect(page).not.toContain('Month: September 2026')

      expect(page).toMatch(/Month: July 2026 · For deliveries: .*2\.50 · Other pay: .*0\.00 · Total: .*2\.50/)
      expect(page).toMatch(/Month: August 2026 · For deliveries: .*5\.00 · Other pay: .*0\.00 · Total: .*5\.00/)
      expect(page).toMatch(/Month: October 2026 · For deliveries: .*4\.20 · Other pay: .*0\.00 · Total: .*4\.20/)
      expect(page).toMatch(/Month: November 2026 · For deliveries: .*3\.50 · Other pay: .*0\.00 · Total: .*3\.50/)
    })

    test('clause (a): excludes cancelled/failed jobs from Delivered, ignores settled pay rows, and shows other pay and total in both EN and EL', async () => {
      const copy: DataCopy = {
        subjectKind: 'RIDER',
        sections: [
          {
            key: 'deliveries',
            rows: [
              {
                date: at('2026-11-02T10:00:00Z'),
                accepted: at('2026-11-02T10:01:00Z'),
                status: 'DROPPED_OFF',
                total: 450,
                currency: 'EUR',
              },
              {
                date: at('2026-11-03T10:00:00Z'),
                accepted: at('2026-11-03T10:01:00Z'),
                status: 'CANCELED',
                total: 0,
                currency: 'EUR',
              },
              {
                date: at('2026-11-04T10:00:00Z'),
                accepted: at('2026-11-04T10:01:00Z'),
                status: 'FAILED',
                total: 0,
                currency: 'EUR',
              },
              // December has only a cancelled delivery (0 delivered), plus a cancellation payout below.
              {
                date: at('2026-12-02T10:00:00Z'),
                accepted: at('2026-12-02T10:01:00Z'),
                status: 'CANCELED',
                total: 0,
                currency: 'EUR',
              },
            ],
          },
          {
            key: 'pay',
            rows: [
              // Settled pay row: amount is 150, but counted is 0 so it must NOT add to Other pay.
              {
                date: at('2026-11-02T10:20:00Z'),
                accepted: at('2026-11-02T10:01:00Z'),
                amount: 150,
                counted: 0,
                currency: 'EUR',
              },
              // Unsettled wait pay in November: counts 125.
              {
                date: at('2026-11-05T10:20:00Z'),
                accepted: at('2026-11-05T10:01:00Z'),
                amount: 125,
                counted: 125,
                currency: 'EUR',
              },
              // Unsettled cancellation pay in December: 0 delivered, 200 other pay.
              {
                date: at('2026-12-02T10:15:00Z'),
                accepted: at('2026-12-02T10:01:00Z'),
                amount: 200,
                counted: 200,
                currency: 'EUR',
              },
            ],
          },
        ],
      }

      await dataCopyPdf(copy, 'en', 'Co-op', at('2026-12-19T08:00:00Z'))
      const enPage = written.join('\n')
      expect(enPage).toContain('Month: November 2026 · Delivered: 1')
      expect(enPage).not.toContain('Month: December 2026 · Delivered:')
      expect(enPage).toMatch(/Month: November 2026 · For deliveries: .*4\.50 · Other pay: .*1\.25 · Total: .*5\.75/)
      expect(enPage).toMatch(/Month: December 2026 · For deliveries: .*0\.00 · Other pay: .*2\.00 · Total: .*2\.00/)

      written = []
      await dataCopyPdf(copy, 'el', 'Συνεταιρισμός', at('2026-12-19T08:00:00Z'))
      const elPage = written.join('\n')
      expect(elPage).toContain('Μήνας: Νοέμβριος 2026 · Παραδόθηκαν: 1')
      expect(elPage).toMatch(/Μήνας: Νοέμβριος 2026 · Για παραδόσεις: 4,50 € · Άλλες πληρωμές: 1,25 € · Σύνολο: 5,75 €/)
      expect(elPage).toMatch(
        /Μήνας: Δεκέμβριος 2026 · Για παραδόσεις: 0,00 € · Άλλες πληρωμές: 2,00 € · Σύνολο: 2,00 €/
      )
    })

    test('clause (a): a rider with only cancelled deliveries and no pay prints Nothing held in both sections', async () => {
      const copy: DataCopy = {
        subjectKind: 'RIDER',
        sections: [
          {
            key: 'deliveries',
            rows: [
              {
                date: at('2026-11-03T10:00:00Z'),
                accepted: at('2026-11-03T10:01:00Z'),
                status: 'CANCELED',
                total: 0,
                currency: 'EUR',
              },
            ],
          },
          { key: 'pay', rows: [] },
        ],
      }

      await dataCopyPdf(copy, 'en', 'Co-op', at('2026-12-19T08:00:00Z'))
      const page = written.join('\n')
      expect(page).not.toContain('Month: November 2026')
      expect(written.filter((line) => line === COPY_LABELS.en.empty)).toHaveLength(2)
    })

    test('clause (a): a delivered month that paid 0 cents shows under both Deliveries and Pay, while a cancelled-only month shows in neither', async () => {
      const copy: DataCopy = {
        subjectKind: 'RIDER',
        sections: [
          {
            key: 'deliveries',
            rows: [
              // Row 49 allows 0-cent quotes: delivered in October for 0 cents must appear in both Deliveries and Pay.
              {
                date: at('2026-10-10T10:00:00Z'),
                accepted: at('2026-10-10T10:01:00Z'),
                status: 'DROPPED_OFF',
                total: 0,
                currency: 'EUR',
              },
              // November has only a cancelled delivery (and no counted pay): must appear in neither Deliveries nor Pay.
              {
                date: at('2026-11-10T10:00:00Z'),
                accepted: at('2026-11-10T10:01:00Z'),
                status: 'CANCELED',
                total: 0,
                currency: 'EUR',
              },
            ],
          },
          { key: 'pay', rows: [] },
        ],
      }

      await dataCopyPdf(copy, 'en', 'Co-op', at('2026-12-19T08:00:00Z'))
      const enPage = written.join('\n')
      expect(enPage).toContain('Month: October 2026 · Delivered: 1')
      expect(enPage).toMatch(/Month: October 2026 · For deliveries: .*0\.00 · Other pay: .*0\.00 · Total: .*0\.00/)
      expect(enPage).not.toContain('November 2026')
      expect(enPage).not.toContain(COPY_LABELS.en.empty)

      written = []
      await dataCopyPdf(copy, 'el', 'Συνεταιρισμός', at('2026-12-19T08:00:00Z'))
      const elPage = written.join('\n')
      expect(elPage).toContain('Μήνας: Οκτώβριος 2026 · Παραδόθηκαν: 1')
      expect(elPage).toMatch(/Μήνας: Οκτώβριος 2026 · Για παραδόσεις: 0,00 € · Άλλες πληρωμές: 0,00 € · Σύνολο: 0,00 €/)
      expect(elPage).not.toContain('Νοέμβριος 2026')
      expect(elPage).not.toContain(COPY_LABELS.el.empty)
    })

    test('clause (b): complaints show whether a photo is held in both English and Greek', async () => {
      const copy: DataCopy = {
        subjectKind: 'CUSTOMER',
        sections: [
          {
            key: 'complaintsAboutThem',
            rows: [
              { date: at('2026-11-06T10:00:00Z'), text: 'Has photo', photoHeld: true },
              { date: at('2026-11-07T10:00:00Z'), text: 'No photo', photoHeld: false },
            ],
          },
        ],
      }

      await dataCopyPdf(copy, 'en', 'Co-op', at('2026-12-19T08:00:00Z'))
      const enWithPhoto = written.find((line) => line.includes('Has photo')) ?? ''
      const enWithoutPhoto = written.find((line) => line.includes('No photo')) ?? ''
      expect(enWithPhoto).toContain('A photo is held: yes')
      expect(enWithoutPhoto).toContain('A photo is held: no')
      expect(enWithoutPhoto).not.toContain('A photo is held: yes')

      written = []
      await dataCopyPdf(copy, 'el', 'Συνεταιρισμός', at('2026-12-19T08:00:00Z'))
      const elWithPhoto = written.find((line) => line.includes('Has photo')) ?? ''
      const elWithoutPhoto = written.find((line) => line.includes('No photo')) ?? ''
      expect(elWithPhoto).toContain('Κρατείται φωτογραφία: ναι')
      expect(elWithoutPhoto).toContain('Κρατείται φωτογραφία: όχι')
      expect(elWithoutPhoto).not.toContain('Κρατείται φωτογραφία: ναι')
    })

    test('clause (f): product reports translate kind codes and address note flags print with Greek and English headings', async () => {
      const copy: DataCopy = {
        subjectKind: 'RIDER',
        sections: [
          {
            key: 'productReports',
            rows: [{ date: at('2026-11-11T10:00:00Z'), kind: 'MISSING_ITEM', item: 'Salad', note: 'Missing' }],
          },
          {
            key: 'addressNoteFlags',
            rows: [{ date: at('2026-11-12T10:00:00Z'), reason: 'Outdated note' }],
          },
        ],
      }

      await dataCopyPdf(copy, 'en', 'Co-op', at('2026-12-19T08:00:00Z'))
      const enPage = written.join('\n')
      expect(enPage).toContain(COPY_LABELS.en.sections.productReports)
      expect(enPage).toContain('Kind: a missing item')
      expect(enPage).not.toContain('MISSING_ITEM')
      expect(enPage).toContain(COPY_LABELS.en.sections.addressNoteFlags)
      expect(enPage).toContain('Reason: Outdated note')

      written = []
      await dataCopyPdf(copy, 'el', 'Συνεταιρισμός', at('2026-12-19T08:00:00Z'))
      const elPage = written.join('\n')
      expect(elPage).toContain(COPY_LABELS.el.sections.productReports)
      expect(elPage).toContain('Είδος: προϊόν που λείπει')
      expect(elPage).not.toContain('MISSING_ITEM')
      expect(elPage).toContain(COPY_LABELS.el.sections.addressNoteFlags)
      expect(elPage).toContain('Λόγος: Outdated note')
    })
  })

  describe('row 298: the jobs the rider no longer holds', () => {
    const codes = Object.values(EnumJobEndLabel)
    const jobsCopy = (howEnded: string[]): DataCopy => ({
      subjectKind: 'RIDER',
      sections: [
        {
          key: 'jobsNotHeld',
          rows: howEnded.map((code, index) => ({
            date: at('2026-11-12T08:00:00Z'),
            restaurant: `Shop ${index}.`,
            area: 'Κέντρο',
            accepted: at('2026-11-12T08:05:00Z'),
            ended: at('2026-11-12T08:15:00Z'),
            howEnded: code,
          })),
        },
      ],
    })

    test('clause (g): the heading, both fields and every ending are words in English and Greek, as on the monthly statement', async () => {
      const headings = {
        en: { section: 'Jobs you took and no longer hold', ended: 'Ended for you', howEnded: 'How it ended for you' },
        el: {
          section: 'Παραγγελίες που αναλάβατε και δεν έχετε πια',
          ended: COPY_LABELS.el.fields.ended ?? '',
          howEnded: 'Πώς τελείωσε για εσάς',
        },
      }
      expect(headings.el.ended).toMatch(/^[Α-Ωα-ωά-ώΆ-Ώ ]+$/)
      for (const lang of ['en', 'el'] as const) {
        written = []
        await dataCopyPdf(jobsCopy(codes), lang, 'Co-op', at('2026-12-19T08:00:00Z'))
        expect(written).toContain(headings[lang].section)
        codes.forEach((code, index) => {
          const line = written.find((one) => one.includes(`Shop ${index}.`)) ?? ''
          // 08:15 UTC is 10:15 in Athens in November.
          expect(line).toContain(`${headings[lang].ended}: 12/11/2026 10:15`)
          // The last field of the row, so the whole ending is compared: "Cancelled" is not "Cancelled after pickup".
          expect(line.split(' · ').pop()).toBe(`${headings[lang].howEnded}: ${STATEMENT_LABELS[lang].ends[code]}`)
        })
        const page = written.join('\n')
        for (const code of codes) expect(page).not.toContain(code)
        expect(page).not.toContain('howEnded')
      }
    })

    test('clause (g): the data file keeps the code, and a code with no words reads as itself in the PDF', async () => {
      const file = JSON.parse(copyJson(jobsCopy(codes), at('2026-12-19T08:00:00Z')).toString('utf8'))
      expect(file.sections[0].rows.map((row: { howEnded: string }) => row.howEnded)).toEqual(codes)

      await dataCopyPdf(jobsCopy(['A_NEW_ENDING']), 'el', 'Co-op', at('2026-12-19T08:00:00Z'))
      expect(written.join('\n')).toContain('Πώς τελείωσε για εσάς: A_NEW_ENDING')
    })

    test('row 299: PDF words BACK_TO_WAITING, REASSIGNED and ENDED in both languages, and omits end time when ended is null', async () => {
      const copy: DataCopy = {
        subjectKind: 'RIDER',
        sections: [
          {
            key: 'jobsNotHeld',
            rows: [
              {
                date: at('2026-11-12T08:00:00Z'),
                restaurant: 'Stop Cafe',
                area: 'Κέντρο',
                accepted: at('2026-11-12T08:05:00Z'),
                ended: at('2026-11-12T08:15:00Z'),
                howEnded: EnumJobEndLabel.BACK_TO_WAITING,
              },
              {
                date: at('2026-11-12T09:00:00Z'),
                restaurant: 'Moved Shop',
                area: 'Κέντρο',
                accepted: at('2026-11-12T09:05:00Z'),
                ended: at('2026-11-12T09:15:00Z'),
                howEnded: EnumJobEndLabel.REASSIGNED,
              },
              {
                date: at('2026-11-12T10:00:00Z'),
                restaurant: 'Own Accept Only',
                area: 'Κέντρο',
                accepted: at('2026-11-12T10:05:00Z'),
                ended: null,
                howEnded: EnumJobEndLabel.ENDED,
              },
            ],
          },
        ],
      }

      written = []
      await dataCopyPdf(copy, 'en', 'Co-op', at('2026-12-19T08:00:00Z'))
      expect(written.find((l) => l.includes('Stop Cafe'))).toContain('How it ended for you: Back to waiting')
      expect(written.find((l) => l.includes('Moved Shop'))).toContain('How it ended for you: Reassigned')
      const enEnded = written.find((l) => l.includes('Own Accept Only')) ?? ''
      expect(enEnded).toContain('How it ended for you: Ended')
      expect(enEnded).not.toContain('Ended for you:')

      written = []
      await dataCopyPdf(copy, 'el', 'Συνεταιρισμός', at('2026-12-19T08:00:00Z'))
      expect(written.find((l) => l.includes('Stop Cafe'))).toContain('Πώς τελείωσε για εσάς: Ξανά σε αναμονή')
      expect(written.find((l) => l.includes('Moved Shop'))).toContain('Πώς τελείωσε για εσάς: Ανατέθηκε αλλού')
      const elEnded = written.find((l) => l.includes('Own Accept Only')) ?? ''
      expect(elEnded).toContain('Πώς τελείωσε για εσάς: Τελείωσε')
      expect(elEnded).not.toContain(`${COPY_LABELS.el.fields.ended}:`)
    })

    test('clause (d): such a job adds nothing to the monthly totals, not even a month of its own', async () => {
      const pages: string[][] = []
      const totals = riderCopy()
      const withJobs: DataCopy = { ...totals, sections: [...totals.sections, ...jobsCopy(codes).sections] }
      for (const copy of [totals, withJobs]) {
        written = []
        await dataCopyPdf(copy, 'en', 'Co-op', at('2026-12-19T08:00:00Z'))
        pages.push(written.filter((line) => line.startsWith('Month:')))
      }
      expect(pages[0]).toHaveLength(2)
      expect(pages[1]).toEqual(pages[0])

      written = []
      await dataCopyPdf(
        {
          subjectKind: 'RIDER',
          sections: [{ key: 'deliveries', rows: [] }, { key: 'pay', rows: [] }, ...jobsCopy(codes).sections],
        },
        'en',
        'Co-op',
        at('2026-12-19T08:00:00Z')
      )
      expect(written.filter((line) => line.startsWith('Month:'))).toEqual([])
      expect(written.filter((line) => line === COPY_LABELS.en.empty)).toHaveLength(2)
    })
  })
})
