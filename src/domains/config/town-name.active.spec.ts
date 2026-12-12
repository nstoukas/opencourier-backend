import { TOWN_NAME_MAX_LENGTH, TOWN_NAME_TOO_LONG_MESSAGE, normalizeTownName } from './town-name'

// Spec 0072 (AC-6) and row 236 review: townName normalization, length bound, and line break collapsing.
describe('normalizeTownName (Spec 0072 AC-6)', () => {
  test('trims leading and trailing spaces and keeps Greek text intact', () => {
    expect(normalizeTownName('  Βόλος  ')).toBe('Βόλος')
  })

  test('accepts empty string and whitespace-only string as "" (clears the fallback)', () => {
    expect(normalizeTownName('')).toBe('')
    expect(normalizeTownName('   ')).toBe('')
  })

  test('accepts exactly 60 Greek characters and refuses 61 characters with null', () => {
    expect(TOWN_NAME_MAX_LENGTH).toBe(60)
    const sixty = 'α'.repeat(60)
    const sixtyOne = 'α'.repeat(61)

    expect(normalizeTownName(sixty)).toBe(sixty)
    expect(normalizeTownName(sixtyOne)).toBeNull()
    expect(TOWN_NAME_TOO_LONG_MESSAGE).toBe('The town name can be at most 60 characters.')
  })

  test('collapses internal line breaks (\\n, \\r\\n, \\u2028, \\u2029) and surrounding spaces into a single space', () => {
    expect(normalizeTownName('Βόλος\nΜαγνησίας')).toBe('Βόλος Μαγνησίας')
    expect(normalizeTownName('Βόλος  \r\n  Μαγνησίας')).toBe('Βόλος Μαγνησίας')
    expect(normalizeTownName('Βόλος\u2028Μαγνησίας\u2029Ελλάδα')).toBe('Βόλος Μαγνησίας Ελλάδα')
    expect(normalizeTownName('\n\nΒόλος\n\n')).toBe('Βόλος')
  })
})
