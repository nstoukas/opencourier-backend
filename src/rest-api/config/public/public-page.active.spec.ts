import { markdownToSafeHtml, renderPublicPage } from './public-page'

// Row 357: the look of the pages the backend serves itself (terms, rules, privacy notices). Read from the page as it is
// sent: whether it really fits a phone was seen in a browser, and here the lines of CSS that make it fit are kept.
const COOP = { name: 'Co-op', imageUrl: '' }
const page = (content = '<p>Text</p>', details = COOP, language?: string) =>
  renderPublicPage('Rules', content, details, language)

// What the page's own CSS says about one selector, as "property: value" lines, comments left out.
function rulesOf(selector: string): string[] {
  const css = (/<style>([\s\S]*?)<\/style>/.exec(page())?.[1] ?? '').replace(/\/\*[\s\S]*?\*\//g, '')
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selectors]) => selectors?.split(',').some((one) => one.trim() === selector))
    .flatMap(([, , body]) => (body ?? '').split(';').map((line) => line.trim()))
    .filter((line) => line !== '')
}

// Jest has `test.failing`; the installed types don't know it yet.
const failing = (test as unknown as { failing: typeof test }).failing

describe('Row 357: the public page', () => {
  test('loads nothing for its look: no other file, no address in the CSS', () => {
    const html = page()

    expect(html).toContain('<style>')
    expect(html).not.toMatch(/url\(|@import|@font-face|<link|<script|<iframe|\ssrc=|https?:\/\//i)
  })

  test("the co-op's own logo is the one picture, and only when it is set", () => {
    const html = page('', { ...COOP, imageUrl: 'https://coop.example/logo.png' })

    expect(html.match(/\ssrc="[^"]*"/g)).toEqual([' src="https://coop.example/logo.png"'])
    expect(page()).not.toContain('<img')
  })

  test('is as wide as the phone, and nothing in it can be wider', () => {
    expect(page()).toContain('<meta name="viewport" content="width=device-width, initial-scale=1.0">')
    expect(rulesOf('*')).toContain('box-sizing: border-box')
    // A long word breaks, also in the name beside the logo.
    expect(rulesOf('body')).toContain('overflow-wrap: break-word')
    expect(rulesOf('.header-text')).toContain('min-width: 0')
    // A wide table scrolls by itself; a big picture shrinks.
    expect(rulesOf('.content table')).toEqual(
      expect.arrayContaining(['display: block', 'max-width: 100%', 'overflow-x: auto'])
    )
    expect(rulesOf('.content img')).toContain('max-width: 100%')
    // No box has a fixed width wider than a small phone.
    const fixed = [...page().matchAll(/[\s;{](?:min-)?width:\s*(\d+)px/g)].map((match) => Number(match[1]))
    expect(fixed.filter((width) => width > 320)).toEqual([])
  })

  // A bug found writing this. Markdown turns a line that starts with four spaces, as a pasted text often has, into <pre>,
  // which never wraps: seen in Chrome, the page grows to 1859 px in a 600 px window. `test.failing` passes while the bug
  // is there; once it is fixed Jest reports it, and this becomes a plain `test`.
  failing('an indented paragraph cannot widen the page either', async () => {
    const fits = /overflow(-x)?: (auto|scroll)|white-space: (pre-wrap|pre-line|normal)/
    const html = await markdownToSafeHtml('Text\n\n    indented')

    expect(!html.includes('<pre') || rulesOf('.content pre').some((line) => fits.test(line))).toBe(true)
  })

  test('a name, a title and a logo address stay text', () => {
    const bad = '"><script>alert(1)</script>'
    const html = renderPublicPage(bad, '', { name: bad, imageUrl: bad }, bad)

    expect(html).not.toContain('<script')
    expect(html).toContain('<h1>&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;</h1>')
    expect(html).toContain('<p>&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;</p>')
  })

  test('says its language, English when none is given', () => {
    expect(page('', COOP, 'el')).toContain('<html lang="el">')
    expect(page()).toContain('<html lang="en">')
  })
})
