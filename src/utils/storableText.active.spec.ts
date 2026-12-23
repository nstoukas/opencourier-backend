import { withoutUnstorable } from './storableText'

// Row 332: Postgres refuses the NUL character and half of an emoji in a text column.
describe('withoutUnstorable', () => {
  it.each([
    ['the NUL character', 'Κο\u0000ραή\u0000', 'Κοραή'],
    ['the first half of a cut emoji', 'Κοραή \uD83D', 'Κοραή '],
    ['the second half of a cut emoji', '\uDE00 Κοραή', ' Κοραή'],
    ['a first half before a whole emoji', '\uD83D\uD83D\uDE00', '\uD83D\uDE00'],
    ['two halves in the wrong order', 'a\uDE00\uD83Db', 'ab'],
  ])('removes %s', (_label, text, cleaned) => {
    expect(withoutUnstorable(text)).toBe(cleaned)
  })

  it('leaves Greek, whole emoji, tabs and line breaks as they are', () => {
    const text = 'Κοραή 5\t\n\uD83D\uDE00\uD83D\uDEF5'

    expect(withoutUnstorable(text)).toBe(text)
  })
})
