import { dropoffAreaFor } from './dropoff-area'

// Spec 0072 (AC-4, AC-5): one rule for every reader (push, courier API, Earnings, statements, admin time worked).
describe('dropoffAreaFor (Spec 0072 AC-4, AC-5)', () => {
  test('returns stored area in Greek for el and ELOT 743 Latin for en, preferring area over townName', () => {
    expect(dropoffAreaFor('Νεάπολη', 'Βόλος', 'el')).toBe('Νεάπολη')
    expect(dropoffAreaFor('Νεάπολη', 'Βόλος', 'en')).toBe('Neapoli')
  })

  test('falls back to townName when area is null, undefined or blank', () => {
    expect(dropoffAreaFor(null, 'Βόλος', 'el')).toBe('Βόλος')
    expect(dropoffAreaFor(null, 'Βόλος', 'en')).toBe('Volos')
    expect(dropoffAreaFor(undefined, 'Βόλος', 'el')).toBe('Βόλος')
    expect(dropoffAreaFor('   ', 'Βόλος', 'en')).toBe('Volos')
  })

  test('returns empty string when neither area nor townName is set', () => {
    expect(dropoffAreaFor(null, '', 'el')).toBe('')
    expect(dropoffAreaFor(null, '', 'en')).toBe('')
    expect(dropoffAreaFor(undefined, null, 'el')).toBe('')
    expect(dropoffAreaFor('  ', '  ', 'en')).toBe('')
  })

  test('trims whitespace around stored area and townName', () => {
    expect(dropoffAreaFor('  Ανάληψη  ', 'Βόλος', 'el')).toBe('Ανάληψη')
    expect(dropoffAreaFor(null, '  Βόλος  ', 'en')).toBe('Volos')
  })
})
