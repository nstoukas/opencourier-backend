import { renderEventMessage } from 'src/localization/translate'
import { EVENT_MESSAGE_CODES, EVENT_PART_CODES, EventMessageParams } from 'src/shared-types/event-messages'
import { erasedNoteText } from './event-notes'

// Spec 0078 (AC-7): the events that quote someone lose the words and nothing else.
const WORDS = 'he shouted at Maria on the stairs'

// One value for every name a `note` event carries, and how that value reads in a sentence. A new code with a new value
// fails the test below until it is added here.
const VALUES: Record<string, string | number> = {
  courierId: 'rider-7',
  droppedCourierId: 'rider-7',
  newCourierId: 'rider-8',
  admin: 'admin@coop.example',
  cancelledBy: 'ADMIN',
  amount: 307,
  currency: 'EUR',
  policy: 'FULL_COMPENSATION',
  waitOf: 'wait-3',
  awardId: 'award-5',
  from: 'RESTAURANT',
  to: 'CUSTOMER',
  chargeReason: 'CANCELLATION',
  chargeId: 'charge-9',
  note: WORDS,
}

const CODES = Object.entries(EVENT_MESSAGE_CODES)
  .filter(([, names]) => (names as readonly string[]).includes('note'))
  .map(([code, names]) => [code, names as readonly string[]] as const)

describe('the note of an event, erased (spec 0078, AC-7)', () => {
  test('every code that carries a note is covered', () => {
    // Written out, so a list that came back empty or short can't pass.
    expect(CODES.map(([code]) => code).sort()).toEqual([
      'ADMIN_NOTE',
      'ADMIN_OFFERED_WITH_NOTE',
      'CANCELED_BY_ADMIN_WITH_NOTE',
      'CANCELLATION_CORRECTED',
      'CANCELLATION_CORRECTED_CHARGE_ADDED',
      'CANCELLATION_CORRECTED_CHARGE_PUT_BACK',
      'CANCELLATION_CORRECTED_CHARGE_WAIVED',
      'COURIER_PAID_FOR_WAIT_NOTE',
      'DROPPED_OFF_BY_ADMIN',
      'FOOD_NOT_RETURNED_BY_ADMIN',
      'FOOD_RETURNED_BY_ADMIN',
      'OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON',
      'PARTNER_CHARGE_PUT_BACK',
      'PARTNER_CHARGE_WAIVED',
      'REASSIGNED_WITH_NOTE',
      'RIDER_NOTE',
      'TRANSITION_FAILED',
    ])
    const unknown = CODES.flatMap(([, names]) => names).filter((name) => !(name in VALUES))
    expect(unknown).toEqual([])
  })

  test('no piece inside a message carries a note of its own, which the job would not find', () => {
    const withNote = Object.entries(EVENT_PART_CODES).filter(([, names]) =>
      (names as readonly string[]).includes('note')
    )
    expect(withNote).toEqual([])
  })

  describe.each(CODES)('%s', (code, names) => {
    const params = Object.fromEntries(names.map((name) => [name, VALUES[name] ?? null])) as EventMessageParams
    const erased = erasedNoteText(code, params)

    test('keeps every other value', () => {
      const { note: _note, ...others } = params
      expect(erased.messageParams).toEqual({ ...others, note: '', noteErased: true })
    })

    test.each([
      ['el', '(το κείμενο διαγράφηκε)'],
      ['en', '(text erased)'],
    ] as const)('in %s it says so where the words were, and the rest of the sentence is the same', (language, mark) => {
      const before = renderEventMessage(language, code, params)
      const after = renderEventMessage(language, code, erased.messageParams)
      expect(before).toContain(WORDS)
      expect(after).toBe(before.replace(WORDS, mark))
      expect(after).not.toContain(WORDS)
    })

    test('the stored sentence is the English one, built again from what is left', () => {
      expect(erased.message).toBe(renderEventMessage('en', code, erased.messageParams))
      expect(erased.message).not.toContain(WORDS)
    })

    test('erasing it twice gives the same', () => {
      expect(erasedNoteText(code, erased.messageParams)).toEqual(erased)
    })
  })

  test('an amount still reads the same after the note is gone', () => {
    const { message } = erasedNoteText('REASSIGNED_WITH_NOTE', { ...VALUES })
    expect(message).toContain('307')
    expect(message).toContain('FULL_COMPENSATION')
    expect(message).toContain('award-5')
  })

  test('an event whose note was never erased does not read as erased, nor does one with an empty note', () => {
    expect(renderEventMessage('en', 'ADMIN_NOTE', { note: WORDS })).toBe(WORDS)
    expect(renderEventMessage('en', 'ADMIN_NOTE', { note: '' })).toBe('')
  })
})
