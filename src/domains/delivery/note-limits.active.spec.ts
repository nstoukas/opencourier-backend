import { DROPOFF_NOTE_LENGTH_SENTENCE, noteLengthRefusal, PICKUP_NOTE_LENGTH_SENTENCE } from './note-limits'

// Row 281: the three note columns are VarChar(255). The numbers and sentences are written out here on purpose:
// a test that borrowed them from the source would still pass if the source changed them by mistake.
const PICKUP_SENTENCE = 'Write the pickup note in 255 characters or fewer.'
const DROPOFF_SENTENCE = 'Write the drop off note in 255 characters or fewer.'

describe('noteLengthRefusal (Row 281)', () => {
  it('exports the exact English sentence for each kind of note', () => {
    expect(PICKUP_NOTE_LENGTH_SENTENCE).toBe(PICKUP_SENTENCE)
    expect(DROPOFF_NOTE_LENGTH_SENTENCE).toBe(DROPOFF_SENTENCE)
  })

  // Both drop off columns are one note to the restaurant, so they share a sentence.
  describe.each([
    ['pickupNotes', PICKUP_SENTENCE],
    ['dropoffNotes', DROPOFF_SENTENCE],
    ['dropoffSellerNotes', DROPOFF_SENTENCE],
  ] as const)('%s', (field, sentence) => {
    it.each([
      ['Latin letters', 'a'],
      ['Greek letters', 'α'],
      // One character to Postgres, but `'🔔'.length` is 2 in JavaScript.
      ['emoji', '🔔'],
    ])('fits at 255 %s and is refused at 256', (_name, character) => {
      expect(noteLengthRefusal({ [field]: character.repeat(255) })).toBeNull()
      expect(noteLengthRefusal({ [field]: character.repeat(256) })).toBe(sentence)
    })
  })

  // This emoji is drawn as one picture but stored as 5 characters, and Postgres counts all 5. Counting pictures
  // would let 52 of them (260 characters) through to the database and bring the 500 back.
  it('counts a joined emoji as the characters Postgres stores, not as one picture', () => {
    const family = '👨‍👩‍👧'
    expect(noteLengthRefusal({ pickupNotes: family.repeat(51) })).toBeNull()
    expect(noteLengthRefusal({ pickupNotes: family.repeat(52) })).toBe(PICKUP_SENTENCE)
  })

  // Trimming first would accept this text, and the database would then shorten it.
  it('counts spaces and line breaks at the end', () => {
    expect(noteLengthRefusal({ pickupNotes: `${'a'.repeat(255)} ` })).toBe(PICKUP_SENTENCE)
    expect(noteLengthRefusal({ dropoffNotes: `${'a'.repeat(255)}\n` })).toBe(DROPOFF_SENTENCE)
  })

  it('accepts notes that are left out, null or empty', () => {
    expect(noteLengthRefusal({})).toBeNull()
    expect(noteLengthRefusal({ pickupNotes: undefined, dropoffNotes: null, dropoffSellerNotes: '' })).toBeNull()
  })

  // The limit is for each note, never for the three together.
  it('accepts all three notes at 255 characters at once', () => {
    const note = 'a'.repeat(255)
    expect(noteLengthRefusal({ pickupNotes: note, dropoffNotes: note, dropoffSellerNotes: note })).toBeNull()
  })
})
