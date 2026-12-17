import PDFDocument from 'pdfkit'
import { COPY_LABELS, DataCopy } from './data-copy'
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
          restaurant: 'Nosh',
          area: 'Κέντρο',
          status: 'DROPPED_OFF',
          total: 450,
          currency: 'EUR',
        },
        {
          date: at('2026-11-20T10:00:00Z'),
          restaurant: 'Grill House',
          area: 'Νέα Ιωνία',
          status: 'DROPPED_OFF',
          total: 300,
          currency: 'EUR',
        },
        // 23:30 UTC on 31 October is 1 November in Athens.
        {
          date: at('2026-10-31T23:30:00Z'),
          restaurant: 'Souvlaki Bar',
          area: 'Κέντρο',
          status: 'DROPPED_OFF',
          total: 100,
          currency: 'EUR',
        },
      ],
    },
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
    expect(page).toContain(COPY_LABELS.en.monthlyTotals)
    expect(page).toMatch(/Month: 2026-11 · Deliveries: 3 · Total: .*8\.50/)
    expect(page).not.toContain('2026-10')
    for (const restaurant of ['Nosh', 'Grill House', 'Souvlaki Bar']) expect(page).not.toContain(restaurant)
    // The cases are shown row by row, and the file says the data file holds every row.
    expect(page).toContain('He took my offer')
    expect(page).toContain(COPY_LABELS.en.fullListInFile)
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
})
