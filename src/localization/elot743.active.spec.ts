import { toLatin } from './elot743'

// Spec 0072 (AC-5): Greek text in Latin letters by ELOT 743 (the Greek state's standard).
describe('toLatin (ELOT 743, Spec 0072 AC-5)', () => {
  describe('the nine checked names of AC-5 map exactly as listed', () => {
    const AC5_NAMES: Array<[string, string]> = [
      ['Νεάπολη', 'Neapoli'],
      ['Καραγάτς', 'Karagats'],
      ['Νέα Δημητριάδα', 'Nea Dimitriada'],
      ['Αγία Κυριακή', 'Agia Kyriaki'],
      ['Ανάληψη', 'Analipsi'],
      ['Βόλος', 'Volos'],
      ['Αυλώνα', 'Avlona'],
      ['Μπουρμπουλήθρα', 'Bourmpoulithra'],
      ['Άγιος Ευστάθιος', 'Agios Efstathios'],
    ]

    test.each(AC5_NAMES)('%s → %s', (greek, expected) => {
      expect(toLatin(greek)).toBe(expected)
    })
  })

  describe('diphthongs, consonant pairs and position rules', () => {
    test('μπ becomes b at word start and word end, and mp inside a word', () => {
      expect(toLatin('Μπάλα')).toBe('Bala')
      expect(toLatin('μπαλκόνι')).toBe('balkoni')
      expect(toLatin('καμπ')).toBe('kab')
      expect(toLatin('λάμπα')).toBe('lampa')
      expect(toLatin('Μπουρμπουλήθρα')).toBe('Bourmpoulithra')
    })

    test('αυ, ευ, ηυ become av, ev, iv before a vowel or voiced consonant (β γ δ ζ λ μ ν ρ), else af, ef, if', () => {
      expect(toLatin('Αυλώνα')).toBe('Avlona')
      expect(toLatin('Εύβοια')).toBe('Evvoia')
      expect(toLatin('ηύρα')).toBe('ivra')
      expect(toLatin('Ναύπλιο')).toBe('Nafplio')
      expect(toLatin('Άγιος Ευστάθιος')).toBe('Agios Efstathios')
      expect(toLatin('αυτός')).toBe('aftos')
      // At the end of a word (no following letter), unvoiced -> f.
      expect(toLatin('αυ')).toBe('af')
    })

    test('ου, ντ, γγ, γκ, γξ, γχ follow the ELOT 743 pair rules', () => {
      expect(toLatin('Ουρανός')).toBe('Ouranos')
      expect(toLatin('Αντώνης')).toBe('Antonis')
      expect(toLatin('Αγγελική')).toBe('Angeliki')
      expect(toLatin('Γκάζι')).toBe('Gkazi')
      expect(toLatin('Λάρυγξ')).toBe('Larynx')
      expect(toLatin('Έλεγχος')).toBe('Elenchos')
    })

    test('single letters (θ, χ, ψ, ξ, φ, β, η, υ, ω, final ς) map per AC-5', () => {
      expect(toLatin('Θεσσαλία')).toBe('Thessalia')
      expect(toLatin('Χίος')).toBe('Chios')
      expect(toLatin('Ψαρά')).toBe('Psara')
      expect(toLatin('Ξάνθη')).toBe('Xanthi')
      expect(toLatin('Φάρσαλα')).toBe('Farsala')
      expect(toLatin('Βύρωνας')).toBe('Vyronas')
      expect(toLatin('Ωρωπός')).toBe('Oropos')
    })
  })

  describe('diaeresis, accents splitting vowel pairs, casing and non-Greek text', () => {
    test('diaeresis (ϊ, ϋ) breaks vowel pairs: Αϊδίνι → Aidini, Ταΰγετος → Taygetos', () => {
      expect(toLatin('Αϊδίνι')).toBe('Aidini')
      expect(toLatin('Ταΰγετος')).toBe('Taygetos')
      expect(toLatin('προϋπόθεση')).toBe('proypothesi')
    })

    test('accent on the first vowel of a pair breaks the pair (άυ, όυ)', () => {
      expect(toLatin('άυλος')).toBe('aylos')
      expect(toLatin('όυ')).toBe('oy')
    })

    test('already decomposed (NFD) Greek text gives the same output as composed (NFC)', () => {
      expect(toLatin('Νεάπολη'.normalize('NFD'))).toBe('Neapoli')
      expect(toLatin('Αϊδίνι'.normalize('NFD'))).toBe('Aidini')
      expect(toLatin('Ταΰγετος'.normalize('NFD'))).toBe('Taygetos')
    })

    test('all-capitals Greek word stays all capitals (ΒΟΛΟΣ → VOLOS); single capital digraph keeps one capital (Θ → Th, Ου → Ou)', () => {
      expect(toLatin('ΒΟΛΟΣ')).toBe('VOLOS')
      expect(toLatin('ΝΕΑΠΟΛΗ')).toBe('NEAPOLI')
      expect(toLatin('Θ')).toBe('Th')
      expect(toLatin('Ου')).toBe('Ou')
      expect(toLatin('Θεός')).toBe('Theos')
    })

    test('text with no Greek letters passes unchanged', () => {
      expect(toLatin('Neapoli')).toBe('Neapoli')
      expect(toLatin('Volos Center - Sector 3')).toBe('Volos Center - Sector 3')
      expect(toLatin('')).toBe('')
    })
  })
})
