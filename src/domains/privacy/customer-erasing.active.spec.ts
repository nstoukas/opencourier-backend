import { el } from 'src/localization/el'
import { renderEventMessage } from 'src/localization/translate'
import {
  areaToKeep,
  ERASED_DELIVERY_VALUES,
  ERASED_QUOTE_VALUES,
  erasedPointText,
  roundedToArea,
} from './customer-erasing'
import { PERSONAL_DATA_REGISTER } from './personal-data-register'
import { Prisma } from '@prisma/types'

// Spec 0078, "What is erased": the table's own words, written out here and not read from the code, so a column taken
// out of both the eraser and the register at once still fails.
const DELIVERY_COLUMNS_IN_THE_SPEC = [
  'dropoffName',
  'dropoffPhoneNumber',
  'dropoffBusinessName',
  'dropoffNotes',
  'dropoffSellerNotes',
  'dropoffVerification',
  'dropoffFloor',
  'dropoffDoorbell',
  'dropoffCorrectedLatitude',
  'dropoffCorrectedLongitude',
  'customerNotes',
  'undeliverableReason',
  'pickupNotes',
  'pickupVerification',
  'returnVerification',
  'externalUserInfo',
  'orderItems',
  'imageType',
  'imageName',
  'imageData',
]

describe('What erasing a customer writes (spec 0078, AC-1)', () => {
  test('a delivery loses exactly the columns the spec lists', () => {
    expect(Object.keys(ERASED_DELIVERY_VALUES).sort()).toEqual([...DELIVERY_COLUMNS_IN_THE_SPEC].sort())
    expect(Object.keys(ERASED_QUOTE_VALUES).sort()).toEqual(['dropoffName', 'dropoffPhoneNumber'])
  })

  test("the register calls the same columns the customer's, with the address that is replaced (AC-29)", () => {
    const { Delivery, DeliveryQuote } = PERSONAL_DATA_REGISTER
    expect([...(Delivery?.CUSTOMER ?? [])].sort()).toEqual(
      [...DELIVERY_COLUMNS_IN_THE_SPEC, 'dropoffLocationId'].sort()
    )
    expect([...(DeliveryQuote?.CUSTOMER ?? [])].sort()).toEqual([
      'dropoffLocationId',
      'dropoffName',
      'dropoffPhoneNumber',
    ])
  })

  test('every value is empty: an empty text, an empty list or a database null, never a word', () => {
    const values: Record<string, unknown> = { ...ERASED_DELIVERY_VALUES, ...ERASED_QUOTE_VALUES }
    for (const [column, value] of Object.entries(values)) {
      const isEmpty =
        value === null || value === '' || value === Prisma.DbNull || (Array.isArray(value) && !value.length)
      expect(`${column} ${isEmpty}`).toBe(`${column} true`)
    }
  })

  test('the two text columns that may not be null become an empty text', () => {
    expect(ERASED_DELIVERY_VALUES.dropoffName).toBe('')
    expect(ERASED_DELIVERY_VALUES.dropoffPhoneNumber).toBe('')
  })
})

describe('What is kept of an address (spec 0078, AC-2)', () => {
  test.each([
    [39.361234, 39.36],
    [22.944321, 22.94],
    [22.945001, 22.95],
    [-0.126, -0.13],
    [39, 39],
  ])('%d is kept as %d, two decimals', (exact, kept) => {
    expect(roundedToArea(exact)).toBe(kept)
  })

  test("the stored neighbourhood first, then the co-op's town, then the address's city, then nothing", () => {
    expect(areaToKeep({ area: ' Νέα Ιωνία ', city: 'Volos' }, 'Βόλος')).toBe('Νέα Ιωνία')
    expect(areaToKeep({ area: null, city: 'Volos' }, 'Βόλος')).toBe('Βόλος')
    expect(areaToKeep({ area: '  ', city: 'Volos' }, '  ')).toBe('Volos')
    expect(areaToKeep({ area: null, city: null }, '')).toBeNull()
  })

  test('a long city fits the 120 characters of the area column', () => {
    expect(areaToKeep({ area: null, city: 'x'.repeat(255) }, '')).toHaveLength(120)
  })
})

describe("A moved pin's record after erasing (spec 0078, AC-1)", () => {
  const FROM = '39.361234, 22.944321'
  const TO = '39.365678, 22.948765'

  test.each([
    ['DROPOFF_MOVED_BY_RIDER', { metres: 120, from: FROM, to: TO, outcome: 'UPDATED' }],
    ['DROPOFF_MOVED_BY_RESTAURANT', { metres: 120, from: FROM, to: TO }],
  ])('%s: both points go, the metres and the outcome stay', (code, params) => {
    const { messageParams, message } = erasedPointText(code, params)

    expect(messageParams).toEqual({ ...params, from: '', to: '', pointErased: true })
    expect(message).toContain('120 m')
    expect(message).toContain('from (erased) to (erased)')
    expect(JSON.stringify({ messageParams, message })).not.toMatch(/39\.36|22\.94/)
  })

  test('the Greek sentence says it in Greek, and does not leave a gap', () => {
    const { messageParams } = erasedPointText('DROPOFF_MOVED_BY_RIDER', {
      metres: 120,
      from: FROM,
      to: TO,
      outcome: 'NONE',
    })
    const sentence = renderEventMessage('el', 'DROPOFF_MOVED_BY_RIDER', messageParams)

    expect(el.server.event.DROPOFF_MOVED_BY_RIDER).toContain('{{from}}')
    expect(sentence.match(/\(διαγράφηκε\)/g)).toHaveLength(2)
  })

  test('a moved pin that was not erased still shows both points', () => {
    const sentence = renderEventMessage('en', 'DROPOFF_MOVED_BY_RESTAURANT', { metres: 120, from: FROM, to: TO })
    expect(sentence).toContain(FROM)
    expect(sentence).toContain(TO)
    expect(sentence).not.toContain('erased')
  })
})
