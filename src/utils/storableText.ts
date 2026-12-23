// What Postgres can't keep in a text column: the NUL character, and half of a character that JavaScript stores as two
// halves (an emoji cut in the middle). Saving either is a database error, so a text is checked or cleaned first.
const UNSTORABLE = /\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

// The text without the characters that can't be stored.
export function withoutUnstorable(text: string): string {
  return text.replace(UNSTORABLE, '')
}
