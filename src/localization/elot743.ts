// Spec 0072 (AC-5): Greek text in Latin letters by ELOT 743, the Greek state's own standard (what road signs use),
// so a rider reading the app in English sees "Neapoli" for «Νεάπολη». A pure function: the same text always gives the
// same Latin text. Only the rules the spec lists are applied; text with no Greek letters comes back unchanged.

// One Greek letter as the rules see it: its lower case base letter with no marks, and its marks and case.
interface GreekLetter {
  kind: 'greek'
  base: string
  upper: boolean
  accent: boolean
  diaeresis: boolean
}

// Anything that is not a Greek letter (a space, a dash, a Latin letter, a digit) is copied as it was.
interface OtherText {
  kind: 'other'
  text: string
}

type Token = GreekLetter | OtherText

// The single letters. Pairs (ου, μπ, ντ, γγ and so on) are handled before this table is read.
const SINGLE: Record<string, string> = {
  α: 'a',
  β: 'v',
  γ: 'g',
  δ: 'd',
  ε: 'e',
  ζ: 'z',
  η: 'i',
  θ: 'th',
  ι: 'i',
  κ: 'k',
  λ: 'l',
  μ: 'm',
  ν: 'n',
  ξ: 'x',
  ο: 'o',
  π: 'p',
  ρ: 'r',
  σ: 's',
  ς: 's',
  τ: 't',
  υ: 'y',
  φ: 'f',
  χ: 'ch',
  ψ: 'ps',
  ω: 'o',
}

// Two letters that are written together, always the same way (μπ is not here: it depends on where it stands).
const PAIRS: Record<string, string> = {
  ου: 'ou',
  ντ: 'nt',
  γγ: 'ng',
  γκ: 'gk',
  γξ: 'nx',
  γχ: 'nch',
}

const VOWELS = new Set(['α', 'ε', 'η', 'ι', 'ο', 'υ', 'ω'])
// After αυ, ευ, ηυ: a vowel or one of these makes υ a "v"; anything else (or the word's end) makes it an "f".
const VOICED = new Set(['β', 'γ', 'δ', 'ζ', 'λ', 'μ', 'ν', 'ρ'])
// The marks NFD splits off a letter, written as escapes because the characters themselves are invisible in an
// editor and in a review. '\u0301' is the acute accent (the tonos of ά), '\u0300' the grave and '\u0342' the
// circumflex (perispomeni) of older polytonic text; '\u0308' is the diaeresis (the two dots of ϊ, ϋ).
const ACCENT_MARKS = new Set(['\u0301', '\u0300', '\u0342'])
const DIAERESIS_MARK = '\u0308'

function isGreekBase(char: string): boolean {
  return SINGLE[char] !== undefined
}

// Splits the text into Greek letters (with their marks read off) and everything else. NFD splits «ά» into «α» and
// its accent, so the marks can be read without a table of every accented letter.
function tokensOf(text: string): Token[] {
  const tokens: Token[] = []
  for (const char of text) {
    const [first = '', ...marks] = [...char.normalize('NFD')]
    const lower = first.toLowerCase()
    const previous = tokens[tokens.length - 1]
    if (isGreekBase(lower)) {
      tokens.push({
        kind: 'greek',
        base: lower,
        upper: first !== lower,
        accent: marks.some((mark) => ACCENT_MARKS.has(mark)),
        diaeresis: marks.includes(DIAERESIS_MARK),
      })
    } else if (previous?.kind === 'greek' && (ACCENT_MARKS.has(char) || char === DIAERESIS_MARK)) {
      // A loose mark typed after its letter belongs to that letter.
      if (char === DIAERESIS_MARK) previous.diaeresis = true
      else previous.accent = true
    } else {
      tokens.push({ kind: 'other', text: char })
    }
  }
  return tokens
}

function greekAt(tokens: Token[], index: number): GreekLetter | null {
  const token = tokens[index]
  return token?.kind === 'greek' ? token : null
}

// True when every Greek letter of the word around `index` is a capital and there is more than one ("ΒΟΛΟΣ"):
// then the Latin is all capitals too ("VOLOS"). Otherwise a capital gives one capital ("Θ" → "Th").
function wordIsAllCapitals(tokens: Token[], index: number): boolean {
  let start = index
  while (greekAt(tokens, start - 1)) start--
  let end = index
  while (greekAt(tokens, end + 1)) end++
  if (end === start) return false
  for (let i = start; i <= end; i++) {
    if (!greekAt(tokens, i)?.upper) return false
  }
  return true
}

function withCase(latin: string, letter: GreekLetter, allCapitals: boolean): string {
  if (!letter.upper) return latin
  if (allCapitals) return latin.toUpperCase()
  return latin.charAt(0).toUpperCase() + latin.slice(1)
}

// ELOT 743 for the rules spec 0072 lists. Text with no Greek letters is returned exactly as it was.
export function toLatin(text: string): string {
  const tokens = tokensOf(text)
  if (!tokens.some((token) => token.kind === 'greek')) return text

  let out = ''
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i] as Token
    if (token.kind === 'other') {
      out += token.text
      i++
      continue
    }
    const next = greekAt(tokens, i + 1)
    const allCapitals = wordIsAllCapitals(tokens, i)
    // A diaeresis on the second letter, or an accent on the first, means the two are read apart (Αϊδίνι → Aidini).
    const joined = next !== null && !next.diaeresis && !token.accent && !token.diaeresis

    // αυ, ευ, ηυ: v before a vowel or a voiced consonant, f otherwise.
    if (joined && next.base === 'υ' && (token.base === 'α' || token.base === 'ε' || token.base === 'η')) {
      const after = greekAt(tokens, i + 2)
      const voiced = after !== null && (VOWELS.has(after.base) || VOICED.has(after.base))
      out += withCase(`${SINGLE[token.base]}${voiced ? 'v' : 'f'}`, token, allCapitals)
      i += 2
      continue
    }
    // μπ: b at the start or the end of a word, mp inside it.
    if (next !== null && token.base === 'μ' && next.base === 'π') {
      const atStart = greekAt(tokens, i - 1) === null
      const atEnd = greekAt(tokens, i + 2) === null
      out += withCase(atStart || atEnd ? 'b' : 'mp', token, allCapitals)
      i += 2
      continue
    }
    const pair = next !== null ? PAIRS[token.base + next.base] : undefined
    // ου is a vowel pair, so a diaeresis or a first accent splits it; the consonant pairs are never split.
    if (pair !== undefined && (token.base !== 'ο' || joined)) {
      out += withCase(pair, token, allCapitals)
      i += 2
      continue
    }
    out += withCase(SINGLE[token.base] ?? '', token, allCapitals)
    i++
  }
  return out
}
