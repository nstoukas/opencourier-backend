import * as path from 'path'
import PDFDocument from 'pdfkit'
import { EnumDeliveryStatus } from '@prisma/types'
import { INSTANCE_TIMEZONE } from 'src/constants'
import { dayjs } from 'src/core/utils/time'
import { FONT_DIR } from 'src/domains/statement/statement-pdf'
import { dayText, formatMoney, monthName, STATEMENT_LABELS } from 'src/domains/statement/statement-labels'
import { translate } from 'src/localization/translate'
import {
  CODE_LABELS,
  COPY_LABELS,
  CopyLanguage,
  CopyRow,
  CopySection,
  CopyValue,
  DataCopy,
  MONEY_FIELDS,
} from './data-copy'
import { jsonText } from './data-copy-json-text'
import { COPY_WORDS, DELIVERY_SETTING } from './data-copy-words'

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
  doc
    .font(REGULAR)
    .fontSize(9)
    .text(`${labels.madeAt} ${day(madeAt, 'DD/MM/YYYY HH:mm')}`)
  doc.moveDown(0.3).text(labels.intro)

  for (const section of copy.sections) {
    doc.moveDown(1).font(BOLD).fontSize(11).text(labels.sections[section.key])
    doc.font(REGULAR).fontSize(9)
    if (copy.subjectKind === 'RIDER' && RIDER_TOTALS_ONLY.has(section.key)) {
      writeMonthlyTotals(doc, copy, section, language)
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

// "Label: value · Label: value", leaving out what reads as nothing (an empty list too).
function rowText(section: CopySection, row: CopyRow, language: CopyLanguage): string {
  const labels = COPY_LABELS[language]
  return Object.entries(row)
    .map(([field, value]) => ({ field, text: valueText(section, field, value, row, language) }))
    .filter(({ text }) => text !== '')
    .map(({ field, text }) => `${labels.fields[field] ?? field}: ${text}`)
    .join(' · ')
}

function valueText(
  section: CopySection,
  field: string,
  value: CopyValue,
  row: CopyRow,
  language: CopyLanguage
): string {
  const labels = COPY_LABELS[language]
  if (value === null) return ''
  if (value instanceof Date) return day(value, 'DD/MM/YYYY HH:mm')
  if (typeof value === 'boolean') return value ? labels.yes : labels.no
  if (typeof value === 'number' && MONEY_FIELDS.has(field)) {
    return formatMoney(value, typeof row.currency === 'string' ? row.currency : 'EUR', language)
  }
  return typeof value === 'string' ? codeText(section, field, value, row, language) : String(value)
}

// A code in words, or the text as it is. Picked by section and field only, never by what the text looks like, so a
// person's own words are printed as they wrote them.
function codeText(section: CopySection, field: string, value: string, row: CopyRow, language: CopyLanguage): string {
  const special = specialText(section.key, field, value, row, language)
  if (special !== null) return special
  const list = jsonText(section.key, field, value, language)
  if (list !== null) return list
  const word = COPY_WORDS[section.key]?.[field]?.[value]?.[language]
  if (word) return word
  // How a job ended is worded as on the rider's monthly statement.
  if (section.key === 'jobsNotHeld' && field === 'howEnded') {
    const words: Record<string, string> = STATEMENT_LABELS[language].ends
    return words[value] ?? value
  }
  const group = CODE_LABELS[section.key]?.[field]
  if (!group) return value
  const key = `server.enum.${group}.${value}`
  const worded = translate(language, key)
  // A code the server has no words for reads as itself.
  return worded === key ? value : worded
}

// The fields worded by a rule of their own instead of a list of words. Null: not one of them.
function specialText(
  key: CopySection['key'],
  field: string,
  value: string,
  row: CopyRow,
  language: CopyLanguage
): string | null {
  switch (`${key}.${field}`) {
    // A calendar day or month, not a moment.
    case 'shifts.date':
      return dayText(value)
    case 'bills.month':
      return monthName(value, language)
    case 'removalRequests.reason':
      return removalReasonText(value, row, language)
    case 'removalRequests.reasonEl':
      return ''
    case 'accountChanges.from':
    case 'accountChanges.to':
      return accountValueText(value, row, language)
    default:
      return null
  }
}

// The reason in the reader's language, so the Greek one never has a line of its own. With no Greek one, the English.
function removalReasonText(reason: string, row: CopyRow, language: CopyLanguage): string {
  return language === 'el' && typeof row.reasonEl === 'string' && row.reasonEl !== '' ? row.reasonEl : reason
}

// An account change's old or new value: a code only for the offers setting, a month for a statement ("2026-10 PDF").
// Everything else is the person's own data (a name, a phone, an email) and stays as it is.
function accountValueText(value: string, row: CopyRow, language: CopyLanguage): string {
  if (row.field === 'deliverySetting') return DELIVERY_SETTING[value]?.[language] ?? value
  if (row.kind === 'STATEMENT_DOWNLOADED') {
    return value.replace(/^\d{4}-\d{2}/, (month) => monthName(month, language))
  }
  return value
}

interface MonthTotals {
  delivered: number
  forDeliveries: number
  extraPay: number
}

// Per calendar month in Athens, the month the rider accepted the job, as Earnings counts it (row 295). The Deliveries
// section says how many were delivered; the Pay section says the money: for deliveries, other pay, and both together.
function writeMonthlyTotals(
  doc: PDFKit.PDFDocument,
  copy: DataCopy,
  section: CopySection,
  language: CopyLanguage
): void {
  const labels = COPY_LABELS[language]
  const isCount = section.key === 'deliveries'
  const months = [...monthlyTotals(copy).entries()]
    // A month with a delivery is in both sections, even one that paid nothing.
    .filter(([, month]) => month.delivered > 0 || (!isCount && (month.forDeliveries !== 0 || month.extraPay !== 0)))
    .sort(([a], [b]) => a.localeCompare(b))
  if (months.length === 0) {
    doc.text(labels.empty)
    return
  }
  const money = (cents: number) => formatMoney(cents, currencyOf(copy), language)
  doc.text(isCount ? labels.deliveriesByMonth : labels.payByMonth)
  for (const [month, { delivered, forDeliveries, extraPay }] of months) {
    const figures = isCount
      ? [`${labels.count}: ${delivered}`]
      : [
          `${labels.forDeliveries}: ${money(forDeliveries)}`,
          `${labels.extraPay}: ${money(extraPay)}`,
          `${labels.fields.total}: ${money(forDeliveries + extraPay)}`,
        ]
    doc.text([`${labels.month}: ${monthName(month, language)}`, ...figures].join(' · '))
  }
}

// The rows say what counts (`total` on a delivery, `counted` on a pay row); this only adds it up.
function monthlyTotals(copy: DataCopy): Map<string, MonthTotals> {
  const months = new Map<string, MonthTotals>()
  const monthOf = (row: CopyRow): MonthTotals | null => {
    const at = row.accepted ?? row.date
    if (!(at instanceof Date)) return null
    const key = day(at, 'YYYY-MM')
    const month = months.get(key) ?? { delivered: 0, forDeliveries: 0, extraPay: 0 }
    months.set(key, month)
    return month
  }
  for (const row of rowsOf(copy, 'deliveries')) {
    const month = monthOf(row)
    if (!month) continue
    if (row.status === EnumDeliveryStatus.DROPPED_OFF) month.delivered += 1
    month.forDeliveries += numberOf(row.total)
  }
  for (const row of rowsOf(copy, 'pay')) {
    const month = monthOf(row)
    if (month) month.extraPay += numberOf(row.counted)
  }
  return months
}

function rowsOf(copy: DataCopy, key: CopySection['key']): CopyRow[] {
  return copy.sections.find((section) => section.key === key)?.rows ?? []
}

// The co-op pays in one currency; the first row that names it says which.
function currencyOf(copy: DataCopy): string {
  const named = [...rowsOf(copy, 'deliveries'), ...rowsOf(copy, 'pay')].find((row) => typeof row.currency === 'string')
  return typeof named?.currency === 'string' ? named.currency : 'EUR'
}

function numberOf(value: CopyValue | undefined): number {
  return typeof value === 'number' ? value : 0
}

function day(at: Date, format: string): string {
  return dayjs(at).tz(INSTANCE_TIMEZONE).format(format)
}
