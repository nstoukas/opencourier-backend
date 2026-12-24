import { addressLine } from './address-line'

// Row 364: a whole address on one line, for dispatch.

type Place = Parameters<typeof addressLine>[0]

// A place nothing is known about; each test names only what it is about.
const place = (fields: Partial<Place> = {}): Place => ({
  street: null,
  houseNumber: null,
  addressLine1: null,
  addressLine2: null,
  formattedAddress: null,
  area: null,
  city: null,
  ...fields,
})

describe('addressLine (row 364)', () => {
  test('street with its number, second line, neighbourhood and town, in that order', () => {
    expect(
      addressLine(
        place({
          street: 'Κουμουνδούρου',
          houseNumber: '20',
          addressLine2: 'δίπλα στο φαρμακείο',
          area: 'Μεταμόρφωση',
          city: 'Βόλος',
        })
      )
    ).toBe('Κουμουνδούρου 20, δίπλα στο φαρμακείο, Μεταμόρφωση, Βόλος')
  })

  // The operator's rule: twice is better than missing.
  test.each([
    ['in its own field', { street: 'Ερμού', houseNumber: '5' }, 'Ερμού 5, Βόλος'],
    ['inside the street', { street: 'Ερμού 5', houseNumber: null }, 'Ερμού 5, Βόλος'],
    ['in both, so it shows twice', { street: 'Ερμού 5', houseNumber: '5' }, 'Ερμού 5 5, Βόλος'],
    ['the same as a number in the street name', { street: 'Πάροδος 3', houseNumber: '3' }, 'Πάροδος 3 3, Βόλος'],
  ])('the house number is never dropped: %s', (_where, fields, line) => {
    expect(addressLine(place({ ...fields, city: 'Βόλος', formattedAddress: 'Βόλος' }))).toBe(line)
  })

  test.each([null, '', '  '])('no street (%j): shows the whole address it was saved with', (street) => {
    const saved = place({ street, formattedAddress: ' Ερμού 5, Βόλος 382 21 ', city: 'Βόλος' })
    expect(addressLine(saved)).toBe('Ερμού 5, Βόλος 382 21')
  })

  // The number may show twice: no check of the saved text can tell a house number from another number in it.
  test.each([
    ['holds it later on', '5', 'Ερμού 5, Βόλος', '5, Ερμού 5, Βόλος'],
    ['holds it before a comma', '5', 'Βόλος, Ερμού 5,Κέντρο', '5, Βόλος, Ερμού 5,Κέντρο'],
    ['begins with it', '5', '5 Ερμού, Βόλος', '5, 5 Ερμού, Βόλος'],
    ['lacks it', '5', 'Ερμού, Βόλος', '5, Ερμού, Βόλος'],
    ['begins with a longer number', '5', '50 Ερμού, Βόλος', '5, 50 Ερμού, Βόλος'],
    ['ends with it only as part of a spaced postcode', '21', 'Ερμού, Βόλος 382 21', '21, Ερμού, Βόλος 382 21'],
  ])('no street but a number, and the saved whole address %s', (_what, houseNumber, formattedAddress, line) => {
    expect(addressLine(place({ houseNumber: ` ${houseNumber} `, formattedAddress, city: 'Βόλος' }))).toBe(line)
  })

  test('no street and no saved whole address, but a number: the number and the first line both show', () => {
    expect(addressLine(place({ houseNumber: '5', addressLine1: 'Ερμού', city: 'Βόλος' }))).toBe('5, Ερμού, Βόλος')
  })

  test.each([
    ['a street named after a day', { houseNumber: '25', addressLine1: '25 Μαρτίου' }, '25, 25 Μαρτίου, Βόλος'],
    ['a floor', { houseNumber: '5', addressLine1: 'Ερμού', addressLine2: '5 όροφος' }, '5, Ερμού, 5 όροφος, Βόλος'],
    ['the same number alone', { houseNumber: '5', addressLine2: '5' }, '5, 5, Βόλος'],
  ])('a number with no street stands first by itself, never taken for the number of %s', (_what, fields, line) => {
    expect(addressLine(place({ ...fields, city: 'Βόλος' }))).toBe(line)
  })

  test.each([
    ['lacks it', 'Ερμού 5, Βόλος', 'Ερμού 5, Βόλος, Μεταμόρφωση'],
    ['holds it', 'Ερμού 5, Μεταμόρφωση, Βόλος', 'Ερμού 5, Μεταμόρφωση, Βόλος'],
  ])('the neighbourhood beside a saved whole address that %s', (_what, formattedAddress, line) => {
    expect(addressLine(place({ formattedAddress, area: 'Μεταμόρφωση', city: 'Βόλος' }))).toBe(line)
  })

  test.each([null, '', ' '])('a street with no number of its own (%j) gives way to a first line that begins with it', (houseNumber) => {
    const saved = place({ street: 'Ερμού', houseNumber, addressLine1: 'Ερμού 5', area: 'Κέντρο', city: 'Βόλος' })
    expect(addressLine(saved)).toBe('Ερμού 5, Κέντρο, Βόλος')
  })

  test('a street with no number, and the number only in the saved whole address: the saved address shows it', () => {
    const saved = place({ street: 'Ερμού', formattedAddress: 'Ερμού 5, Βόλος', city: 'Βόλος' })
    expect(addressLine(saved)).toBe('Ερμού 5, Βόλος')
  })

  test.each([
    ['the first line', { addressLine1: 'Ερμού 50' }],
    ['the saved whole address', { formattedAddress: 'Ερμού 50' }],
  ])('"Ερμού 5" is not taken for the beginning of "Ερμού 50" in %s', (_where, fields) => {
    expect(addressLine(place({ street: 'Ερμού 5', ...fields }))).toBe('Ερμού 5, Ερμού 50')
  })

  test('equal pieces show once, whichever they are', () => {
    const same = 'Ερμού 5'
    expect(addressLine(place({ street: same, addressLine1: same, addressLine2: same, formattedAddress: same }))).toBe(same)
    expect(addressLine(place({ addressLine1: 'Πάροδος', addressLine2: same, formattedAddress: same }))).toBe(
      'Πάροδος, Ερμού 5'
    )
  })

  test('the second line stays beside the saved whole address', () => {
    const saved = place({ street: 'Ερμού', addressLine2: 'κτίριο 3', formattedAddress: 'Ερμού 5, Βόλος' })
    expect(addressLine(saved)).toBe('κτίριο 3, Ερμού 5, Βόλος')
  })

  // Every mix of pieces that begin with, hold or repeat one another: whatever is known can be read in the line.
  test('without a street and a number of their own, no known piece is ever lost', () => {
    const texts = [null, 'Ερμού', 'Ερμού 5', 'Ερμού 50', '5', 'Ερμού 5, Βόλος', 'Ερμού, Βόλος 382 21']
    const starts = [...texts.map((street) => ({ street })), ...['5', '21', '50'].map((houseNumber) => ({ houseNumber }))]
    for (const start of starts) {
      for (const addressLine1 of texts) {
        for (const addressLine2 of texts) {
          for (const formattedAddress of texts) {
            const fields = { ...start, addressLine1, addressLine2, formattedAddress }
            // Between commas, so "Ερμού 5" is not read inside "Ερμού 50".
            const line = `${addressLine(place(fields)) ?? ''},`
            const lost = Object.values(fields).filter(
              (piece) => piece && ![`${piece},`, `${piece} `].some((words) => line.includes(words))
            )
            expect({ fields, line, lost }).toEqual({ fields, line, lost: [] })
            // A lone house number is a piece of its own, never just the start of another.
            if ('houseNumber' in start) expect(line.startsWith(`${start.houseNumber},`)).toBe(true)
          }
        }
      }
    }
  })

  test('a first line that only repeats the street shows once', () => {
    expect(addressLine(place({ street: 'Ερμού 5', addressLine1: ' Ερμού 5 ', city: 'Βόλος' }))).toBe('Ερμού 5, Βόλος')
  })

  test('a street with its number does not repeat the first line', () => {
    expect(
      addressLine(place({ street: 'Ερμού', houseNumber: '5', addressLine1: 'Ερμού 5', city: 'Βόλος' }))
    ).toBe('Ερμού 5, Βόλος')
  })

  test('no street and no saved whole address: shows the parts it has', () => {
    expect(addressLine(place({ addressLine1: 'Ερμού 5', city: 'Βόλος', formattedAddress: '' }))).toBe('Ερμού 5, Βόλος')
    expect(addressLine(place({ area: 'Μεταμόρφωση', city: 'Βόλος' }))).toBe('Μεταμόρφωση, Βόλος')
  })

  test('empty and blank parts leave no stray comma or space', () => {
    expect(addressLine(place({ street: 'Ερμού', houseNumber: '', addressLine2: ' ', area: '', city: ' Βόλος ' }))).toBe(
      'Ερμού, Βόλος'
    )
  })

  test('nothing known answers null, never an empty text', () => {
    expect(addressLine(place())).toBeNull()
    expect(
      addressLine(place({ street: ' ', houseNumber: '', addressLine1: '', formattedAddress: ' ', city: '' }))
    ).toBeNull()
  })
})
