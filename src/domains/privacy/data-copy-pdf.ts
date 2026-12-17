import * as path from 'path'
import PDFDocument from 'pdfkit'
import { INSTANCE_TIMEZONE } from 'src/constants'
import { dayjs } from 'src/core/utils/time'
import { FONT_DIR } from 'src/domains/statement/statement-pdf'
import { formatMoney } from 'src/domains/statement/statement-labels'
import { translate } from 'src/localization/translate'
import { CODE_LABELS, COPY_LABELS, CopyLanguage, CopyRow, CopySection, CopyValue, DataCopy, MONEY_FIELDS } from './data-copy'

const REGULAR = 'NotoSans'
const BOLD = 'NotoSans-Bold'
const MARGIN = 40

// A rider's deliveries and pay are shown as monthly totals in the PDF; the data file holds every row (spec 0078).
const RIDER_TOTALS_ONLY = new Set<CopySection['key']>(['deliveries', 'pay'])

// Spec 0078 (AC-16): the copy as a PDF, in the language the admin picked. Each section is a heading and one paragraph
// per row, "Label: value · Label: value", flowing over as many A4 pages as it needs. Noto Sans is embedded so Greek
// prints, as in the statements.
export function dataCopyPdf(copy: DataCopy, language: CopyLanguage, coopName: string, madeAt: Date): Promise<Buffer> {
  const labels = COPY_LABELS[language]
  const doc = new PDFDocument({ size: 'A4', margin: MARGIN })
  doc.registerFont(REGULAR, path.join(FONT_DIR, 'NotoSans-Regular.ttf'))
  doc.registerFont(BOLD, path.join(FONT_DIR, 'NotoSans-Bold.ttf'))
  const chunks: Buffer[] = []
  doc.on('data', (chunk: Buffer) => chunks.push(chunk))
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)
  })

  doc.font(BOLD).fontSize(15).text(`${labels.title[copy.subjectKind]} · ${coopName}`)
  doc.font(REGULAR).fontSize(9).text(`${labels.madeAt} ${day(madeAt, 'DD/MM/YYYY HH:mm')}`)
  doc.moveDown(0.3).text(labels.intro)

  for (const section of copy.sections) {
    doc.moveDown(1).font(BOLD).fontSize(11).text(labels.sections[section.key])
    doc.font(REGULAR).fontSize(9)
    if (copy.subjectKind === 'RIDER' && RIDER_TOTALS_ONLY.has(section.key)) {
      writeMonthlyTotals(doc, section, language)
      continue
    }
    if (section.rows.length === 0) {
      doc.text(labels.empty)
      continue
    }
    for (const row of section.rows) {
      doc.moveDown(0.3).text(rowText(section, row, language))
    }
  }
  if (copy.subjectKind === 'RIDER') doc.moveDown(1).fontSize(9).text(labels.fullListInFile)

  doc.end()
  return done
}

// "Label: value · Label: value", leaving out what is empty.
function rowText(section: CopySection, row: CopyRow, language: CopyLanguage): string {
  const labels = COPY_LABELS[language]
  return Object.entries(row)
    .filter(([, value]) => value !== null && value !== '')
    .map(([field, value]) => `${labels.fields[field] ?? field}: ${valueText(section, field, value, row, language)}`)
    .join(' · ')
}

function valueText(section: CopySection, field: string, value: CopyValue, row: CopyRow, language: CopyLanguage): string {
  const labels = COPY_LABELS[language]
  if (value instanceof Date) return day(value, 'DD/MM/YYYY HH:mm')
  if (typeof value === 'boolean') return value ? labels.yes : labels.no
  if (typeof value === 'number' && MONEY_FIELDS.has(field)) {
    return formatMoney(value, typeof row.currency === 'string' ? row.currency : 'EUR', language)
  }
  const group = CODE_LABELS[section.key]?.[field]
  if (group && typeof value === 'string') {
    const key = `server.enum.${group}.${value}`
    const worded = translate(language, key)
    // A code the server has no words for reads as itself.
    return worded === key ? value : worded
  }
  return String(value)
}

// Per calendar month in Athens: how many deliveries, and the pay (deliveries' total, or the pay rows' amounts).
function writeMonthlyTotals(doc: PDFKit.PDFDocument, section: CopySection, language: CopyLanguage): void {
  const labels = COPY_LABELS[language]
  const months = new Map<string, { count: number; cents: number; currency: string }>()
  for (const row of section.rows) {
    if (!(row.date instanceof Date)) continue
    const month = day(row.date, 'YYYY-MM')
    const cents = numberOf(row.total ?? row.amount)
    const total = months.get(month) ?? { count: 0, cents: 0, currency: typeof row.currency === 'string' ? row.currency : 'EUR' }
    total.count += 1
    total.cents += cents
    months.set(month, total)
  }
  if (months.size === 0) {
    doc.text(labels.empty)
    return
  }
  doc.text(labels.monthlyTotals)
  for (const [month, total] of [...months.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const money = formatMoney(total.cents, total.currency, language)
    // How many is said for deliveries only; for pay rows the amount is what counts.
    const count = section.key === 'deliveries' ? ` · ${labels.count}: ${total.count}` : ''
    doc.text(`${labels.month}: ${month}${count} · ${labels.fields.total}: ${money}`)
  }
}

function numberOf(value: CopyValue | undefined): number {
  return typeof value === 'number' ? value : 0
}

function day(at: Date, format: string): string {
  return dayjs(at).tz(INSTANCE_TIMEZONE).format(format)
}
