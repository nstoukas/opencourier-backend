import { createHash, createHmac } from 'crypto'
import { ConfigKey } from 'src/shared-types/config'
import {
  cleanSetting,
  CODE_SETTINGS,
  POLICY_CODE_COLUMNS,
  policyCodesToReplace,
  SEARCHED_SETTINGS,
  StoredSetting,
  TEXT_SETTINGS,
} from './kept-settings'
import { CustomerRow, knownCustomers } from './kept-text'

// Spec 0114 (row 424) & spec 0116 (row 425): pure rules for payout policy names, chat quick replies and payout policy
// codes in the cleaned copy. Written from the specs' acceptance criteria, example tables, and critical scenarios.
// No database is touched here.

const ELENI: CustomerRow = { name: 'Ελένη Παπαδάκη', phone: '+306912345678' }
const JOHN: CustomerRow = { name: 'John Smith', phone: '2421012345' }
const known = knownCustomers([ELENI, JOHN])
const nobodyKnown = knownCustomers([])

const NO_CODES = new Map<string, string>()
const SECRET = Buffer.from('01'.repeat(32), 'hex')
const OTHER_SECRET = Buffer.from('02'.repeat(32), 'hex')

// Independent reference HMACs computed directly with Node crypto (never calling textCode or secretCode).
function expectedRef(text: string, secret: Buffer = SECRET): string {
  return `Ref ${createHmac('sha256', secret).update(`Ref:${text}`, 'utf8').digest('hex').slice(0, 8)}`
}

function expectedPolicy(code: string, secret: Buffer = SECRET): string {
  return `POLICY_${createHmac('sha256', secret).update(`POLICY:${code}`, 'utf8').digest('hex').slice(0, 8).toUpperCase()}`
}

// Helper for a Config row holding JSON text, as Postgres stores Config.value.
function configJson(key: string, value: unknown): StoredSetting {
  return { table: 'Config', id: key, key, column: 'value', value: JSON.stringify(value) }
}

// Helper for a Config row holding plain text (default and cancellation policies, or corrupt non-JSON text).
function configPlain(key: string, value: string): StoredSetting {
  return { table: 'Config', id: key, key, column: 'value', value }
}

// Helper for a SettingChange row holding an already-parsed JSON value in oldValue or newValue.
function historySetting(
  key: string,
  value: unknown,
  column: 'oldValue' | 'newValue' = 'oldValue',
  id = 'sc-1'
): StoredSetting {
  return { table: 'SettingChange', id, key, column, value }
}

describe('Which settings and policy-code places are searched (spec 0114)', () => {
  test('TEXT_SETTINGS lists the policy names and the three chat reply lists in the spec order', () => {
    expect(TEXT_SETTINGS).toEqual([
      ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
      ConfigKey.CHAT_QUICK_REPLIES_DISPATCH,
      ConfigKey.CHAT_QUICK_REPLIES_DISPATCH_PARTNER,
      ConfigKey.CHAT_QUICK_REPLIES_COURIER,
    ])
  })

  test('CODE_SETTINGS lists the four payout policy settings in the spec order', () => {
    expect(CODE_SETTINGS).toEqual([
      ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
      ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
      ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
      ConfigKey.CANCELLATION_PAYOUT_POLICY,
    ])
  })

  test('SEARCHED_SETTINGS holds every unique key from TEXT_SETTINGS and CODE_SETTINGS', () => {
    expect(SEARCHED_SETTINGS).toEqual([
      ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
      ConfigKey.CHAT_QUICK_REPLIES_DISPATCH,
      ConfigKey.CHAT_QUICK_REPLIES_DISPATCH_PARTNER,
      ConfigKey.CHAT_QUICK_REPLIES_COURIER,
      ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
      ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
      ConfigKey.CANCELLATION_PAYOUT_POLICY,
    ])
  })

  test('POLICY_CODE_COLUMNS lists the four non-settings places in the spec order', () => {
    expect(POLICY_CODE_COLUMNS).toEqual([
      { table: 'Delivery', column: 'cancellationPayoutPolicy' },
      { table: 'DeliveryRemovalRequest', column: 'payPolicy' },
      { table: 'CourierCompensation', column: 'policy' },
      { table: 'DeliveryEvent', column: 'messageParams', param: 'policy' },
    ])
  })
})

describe('How a text is judged: as typed and in its code form (AC-1, AC-4)', () => {
  // Every example from the spec's "Context" and "How a text is judged" tables that must be replaced.
  test.each([
    ['mobile written together (Context table)', 'Bonus 6941234567'],
    ['mobile with spaces (Context table)', 'Bonus 694 123 4567'],
    ['email address (Context & How a text is judged tables)', 'nikos@example.gr'],
    ['mobile with slash (How a text is judged table)', 'Bonus 694/1234567'],
    ['mobile with parentheses (How a text is judged table)', 'Bonus (694) 1234567'],
    ['mobile with dot (How a text is judged table)', 'Bonus 694.1234567'],
    ['mobile glued to a Greek word (How a text is judged table)', 'Νίκος6941234567'],
    ['Greek mobile in Greek policy name', 'Μπόνους 6941234567'],
    ['known customer full name in Greek', 'Μπόνους για Ελένη Παπαδάκη'],
    ['known customer full name in Latin', 'Bonus for John Smith'],
    ['known customer landline', 'Κάλεσε 24210 12345'],
  ])('replaces %s ("%s") with its Ref code', (_kind, text) => {
    const setting = configJson(ConfigKey.CHAT_QUICK_REPLIES_DISPATCH, [{ el: text, en: 'On my way' }])
    const result = cleanSetting(setting, known, NO_CODES, SECRET)

    expect(JSON.parse(result.setting.value as string)).toEqual([{ el: expectedRef(text), en: 'On my way' }])
    expect([...result.texts]).toEqual([text])
    expect(result.codes.size).toBe(0)
  })

  // Examples from the spec's "How a text is judged" table and harmless texts that must stay.
  test.each([
    ['date (How a text is judged table)', 'Κλειστά 25-12-2026'],
    ['price with 69 (How a text is judged table)', 'Έκπτωση 69,50 ευρώ'],
    ['unknown landline', 'Γραφείο 2421098765'],
    ['ordinary policy name', 'Full compensation'],
    ['first name alone', 'Ελένη'],
  ])('keeps harmless text %s ("%s") untouched', (_kind, text) => {
    const setting = configJson(ConfigKey.CHAT_QUICK_REPLIES_COURIER, [{ el: text, en: 'Safe reply' }])
    const result = cleanSetting(setting, known, NO_CODES, SECRET)

    expect(result.setting.value).toBe(setting.value)
    expect(result.texts.size).toBe(0)
    expect(result.codes.size).toBe(0)
  })

  test('judges Greek and English separately in policy names and chat replies (AC-1)', () => {
    const dirtyEl = 'Μπόνους 694/1234567'
    const dirtyEn = 'Bonus (694) 1234567'
    const namesSetting = configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, {
      FULL_COMPENSATION: { el: dirtyEl, en: 'Full pay' },
      HALF_COMPENSATION: { el: 'Μισή αμοιβή', en: dirtyEn },
    })

    const result = cleanSetting(namesSetting, nobodyKnown, NO_CODES, SECRET)

    expect(JSON.parse(result.setting.value as string)).toEqual({
      FULL_COMPENSATION: { el: expectedRef(dirtyEl), en: 'Full pay' },
      HALF_COMPENSATION: { el: 'Μισή αμοιβή', en: expectedRef(dirtyEn) },
    })
    expect(result.texts).toEqual(new Set([dirtyEl, dirtyEn]))
  })

  test('replaces a mobile glued to a Latin word with a letter BEFORE the number in policy names (Greek and English judged apart) and chat replies (AC-1)', () => {
    const names = configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, {
      SAFE_CODE_1: { el: 'Ασφαλές μπόνους', en: 'Bonus6941234567' },
      SAFE_CODE_2: { el: 'Bonus6941234567', en: 'Safe bonus' },
    })
    const cleanedNames = cleanSetting(names, nobodyKnown, NO_CODES, SECRET)

    expect(JSON.parse(cleanedNames.setting.value as string)).toEqual({
      SAFE_CODE_1: { el: 'Ασφαλές μπόνους', en: expectedRef('Bonus6941234567') },
      SAFE_CODE_2: { el: expectedRef('Bonus6941234567'), en: 'Safe bonus' },
    })
    expect([...cleanedNames.texts]).toEqual(['Bonus6941234567'])

    const chat = configJson(ConfigKey.CHAT_QUICK_REPLIES_DISPATCH, [{ el: 'Πάρε tel6941234567', en: 'On my way' }])
    const cleanedChat = cleanSetting(chat, nobodyKnown, NO_CODES, SECRET)

    expect(JSON.parse(cleanedChat.setting.value as string)).toEqual([
      { el: expectedRef('Πάρε tel6941234567'), en: 'On my way' },
    ])
    expect([...cleanedChat.texts]).toEqual(['Πάρε tel6941234567'])
  })

  test('replaces a mobile glued to a Latin word with a letter AFTER the number in policy names (Greek and English judged apart) and chat replies (AC-1)', () => {
    // Space before the number and letter right after: only the digit-before-letter half of the rule catches this.
    const names = configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, {
      SAFE_CODE_1: { el: 'Ασφαλές μπόνους', en: 'Bonus 6941234567x' },
      SAFE_CODE_2: { el: 'Μπόνους 6941234567x', en: 'Safe bonus' },
    })
    const cleanedNames = cleanSetting(names, nobodyKnown, NO_CODES, SECRET)

    expect(JSON.parse(cleanedNames.setting.value as string)).toEqual({
      SAFE_CODE_1: { el: 'Ασφαλές μπόνους', en: expectedRef('Bonus 6941234567x') },
      SAFE_CODE_2: { el: expectedRef('Μπόνους 6941234567x'), en: 'Safe bonus' },
    })
    expect(cleanedNames.texts).toEqual(new Set(['Bonus 6941234567x', 'Μπόνους 6941234567x']))

    const chat = configJson(ConfigKey.CHAT_QUICK_REPLIES_COURIER, [{ el: 'Πάρε 6941234567x', en: 'Safe' }])
    const cleanedChat = cleanSetting(chat, nobodyKnown, NO_CODES, SECRET)

    expect(JSON.parse(cleanedChat.setting.value as string)).toEqual([
      { el: expectedRef('Πάρε 6941234567x'), en: 'Safe' },
    ])
    expect([...cleanedChat.texts]).toEqual(['Πάρε 6941234567x'])
  })

  test.each([
    ['11-digit number after a letter', 'X16987654321'],
    ['11-digit number starting with 694', 'Bonus69412345678'],
    ['code with short digits and underscore', 'T358_TEST'],
    ['word glued to a year (mixed case)', 'Rain2026'],
    ['word glued to a year (uppercase)', 'RAIN2026'],
  ])('keeps harmless %s ("%s") untouched as both a policy name and a chat reply (AC-4)', (_kind, text) => {
    const names = configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, {
      SAFE_CODE: { el: text, en: text },
    })
    const cleanedNames = cleanSetting(names, nobodyKnown, NO_CODES, SECRET)
    expect(cleanedNames.setting.value).toBe(names.value)
    expect(cleanedNames.texts.size).toBe(0)

    const chat = configJson(ConfigKey.CHAT_QUICK_REPLIES_DISPATCH, [{ el: text, en: text }])
    const cleanedChat = cleanSetting(chat, nobodyKnown, NO_CODES, SECRET)
    expect(cleanedChat.setting.value).toBe(chat.value)
    expect(cleanedChat.texts.size).toBe(0)
  })

  test('the same text gets the same Ref code in both Config and SettingChange and across lists (AC-1)', () => {
    const text = 'Κάλεσε 694.1234567'
    const inConfig = cleanSetting(
      configJson(ConfigKey.CHAT_QUICK_REPLIES_DISPATCH, [{ el: text, en: 'Wait' }]),
      nobodyKnown,
      NO_CODES,
      SECRET
    )
    const inPartnerOldShape = cleanSetting(
      configJson(ConfigKey.CHAT_QUICK_REPLIES_DISPATCH_PARTNER, [text, 'Ready soon']),
      nobodyKnown,
      NO_CODES,
      SECRET
    )
    const inHistory = cleanSetting(
      historySetting(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, {
        FULL_COMPENSATION: { el: text, en: 'Full' },
      }),
      nobodyKnown,
      NO_CODES,
      SECRET
    )

    const expected = expectedRef(text)
    expect(expected).toMatch(/^Ref [0-9a-f]{8}$/)
    expect(JSON.parse(inConfig.setting.value as string)).toEqual([{ el: expected, en: 'Wait' }])
    expect(JSON.parse(inPartnerOldShape.setting.value as string)).toEqual([expected, 'Ready soon'])
    expect(inHistory.setting.value).toEqual({ FULL_COMPENSATION: { el: expected, en: 'Full' } })
  })

  test('a text that is already a Ref or POLICY_ code is left alone even when a known customer has that full name (AC-6)', () => {
    // Full two-word customer names matching the code forms so only ALREADY_A_CODE prevents re-replacing them.
    const withCodeNamedCustomers = knownCustomers([
      { name: 'Ref 1a2b3c4d', phone: null },
      { name: 'Policy 519375ef', phone: null },
    ])
    const existingRef = 'Ref 1a2b3c4d'
    const existingPolicy = 'POLICY_519375EF'
    const setting = configJson(ConfigKey.CHAT_QUICK_REPLIES_DISPATCH, [{ el: existingRef, en: existingPolicy }])

    const result = cleanSetting(setting, withCodeNamedCustomers, NO_CODES, SECRET)

    expect(result.setting.value).toBe(setting.value)
    expect(result.texts.size).toBe(0)
  })
})

describe('When a policy code is replaced (AC-2)', () => {
  test('replaces codes holding a mobile themselves, spaced with underscores or not, from settings or other places', () => {
    const settings: StoredSetting[] = [
      configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, {
        FULL_COMPENSATION: 100,
        BONUS_6941234567: 75,
        BONUS_694_123_4567: 60,
      }),
    ]
    const otherCodes = ['EXTRA_698_7654321', 'WAIT_PAY', 'RETURN_TRIP']

    const codes = policyCodesToReplace(settings, otherCodes, nobodyKnown, SECRET)

    expect(codes.has('BONUS_6941234567')).toBe(true)
    expect(codes.has('BONUS_694_123_4567')).toBe(true)
    expect(codes.has('EXTRA_698_7654321')).toBe(true)
    expect(codes.has('FULL_COMPENSATION')).toBe(false)
    expect(codes.has('WAIT_PAY')).toBe(false)
    expect(codes.has('RETURN_TRIP')).toBe(false)
  })

  test('replaces BONUS6941234567 (letter before number) when no policy name is saved for it (AC-2)', () => {
    const menu = configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, { BONUS6941234567: 75 })

    const fromSettings = policyCodesToReplace([menu], [], nobodyKnown, SECRET)
    const fromOtherPlace = policyCodesToReplace([], ['BONUS6941234567'], nobodyKnown, SECRET)

    expect(fromSettings.get('BONUS6941234567')).toBe(expectedPolicy('BONUS6941234567'))
    expect(fromOtherPlace.get('BONUS6941234567')).toBe(fromSettings.get('BONUS6941234567'))
  })

  test('replaces BONUS_6941234567X (letter after number) when no policy name is saved for it (AC-2)', () => {
    const codes = policyCodesToReplace([], ['BONUS_6941234567X'], nobodyKnown, SECRET)

    expect(codes.get('BONUS_6941234567X')).toBe(expectedPolicy('BONUS_6941234567X'))
  })

  test('keeps harmless code-shaped lookalikes (X16987654321, BONUS69412345678, T358_TEST, RAIN2026) as policy codes (AC-4)', () => {
    const safeCodes = ['X16987654321', 'BONUS69412345678', 'T358_TEST', 'RAIN2026']
    const settings: StoredSetting[] = [
      configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, {
        X16987654321: 100,
        BONUS69412345678: 80,
        T358_TEST: 60,
        RAIN2026: 40,
      }),
      configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, {
        X16987654321: { el: 'X16987654321', en: 'X16987654321' },
        BONUS69412345678: { el: 'Bonus69412345678', en: 'Bonus69412345678' },
        T358_TEST: { el: 'T358_TEST', en: 'T358_TEST' },
        RAIN2026: { el: 'Rain2026', en: 'Rain2026' },
      }),
    ]

    const codes = policyCodesToReplace(settings, safeCodes, nobodyKnown, SECRET)

    for (const code of safeCodes) {
      expect(codes.has(code)).toBe(false)
    }
  })

  test('the letter/digit space is only for judging: an email name with a letter beside a digit still matches the code the dashboard built (AC-2)', () => {
    // Dashboard builds NIKOS2_EXAMPLE_GR (no underscore between S and 2) and 2NIKOS_EXAMPLE_GR (none between 2 and N).
    const settings: StoredSetting[] = [
      configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, {
        NIKOS2_EXAMPLE_GR: { el: 'Νίκος 2', en: 'nikos2@example.gr' },
        NIKOS2_EXAMPLE_GR_2: { el: 'Νίκος 2 β', en: 'nikos2@example.gr' },
        '2NIKOS_EXAMPLE_GR': { el: '2 Νίκος', en: '2nikos@example.gr' },
      }),
    ]

    const codes = policyCodesToReplace(settings, [], nobodyKnown, SECRET)

    expect(codes.get('NIKOS2_EXAMPLE_GR')).toMatch(/^POLICY_[0-9A-F]{8}$/)
    expect(codes.get('NIKOS2_EXAMPLE_GR_2')).toMatch(/^POLICY_[0-9A-F]{8}$/)
    expect(codes.get('2NIKOS_EXAMPLE_GR')).toMatch(/^POLICY_[0-9A-F]{8}$/)
  })

  test('replaces a code built from a known customer full name in Latin, and a code built from a known Greek name beside a Latin word', () => {
    const settings: StoredSetting[] = [
      configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, {
        // "Bonus" + Greek customer full name -> dashboard builds code BONUS; spec says replacing BONUS is expected.
        BONUS: { el: 'Μπόνους', en: 'Bonus Ελένη Παπαδάκη' },
      }),
    ]

    const codes = policyCodesToReplace(settings, ['JOHN_SMITH'], known, SECRET)

    expect(codes.has('JOHN_SMITH')).toBe(true)
    expect(codes.has('BONUS')).toBe(true)
  })

  test('replaces a code built from a bad English name (email, accented, or slash mobile), including when only in history', () => {
    const settings: StoredSetting[] = [
      // Current Config renamed the email policy to a harmless name, so only SettingChange proves where NIKOS_EXAMPLE_GR came from.
      configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, {
        NIKOS_EXAMPLE_GR: { el: 'Παλιό μπόνους', en: 'Old bonus' },
        CAFE_694_1234567: { el: 'Καφέ', en: 'Café 694/1234567' },
      }),
      historySetting(
        ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES,
        { NIKOS_EXAMPLE_GR: { el: 'Μπόνους Νίκου', en: 'nikos@example.gr' } },
        'oldValue'
      ),
    ]

    const codes = policyCodesToReplace(settings, [], nobodyKnown, SECRET)

    expect(codes.has('NIKOS_EXAMPLE_GR')).toBe(true)
    expect(codes.has('CAFE_694_1234567')).toBe(true)
  })

  test('replaces a code built from a bad English name when the dashboard appended _2, _3 or _10 for a taken code', () => {
    const settings: StoredSetting[] = [
      configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, {
        NIKOS_EXAMPLE_GR_2: { el: 'Α', en: 'nikos@example.gr' },
        NIKOS_EXAMPLE_GR_3: { el: 'Β', en: 'nikos@example.gr' },
        NIKOS_EXAMPLE_GR_10: { el: 'Γ', en: 'nikos@example.gr' },
        // _1 is never a dashboard duplicate suffix, so it is not treated as built from nikos@example.gr.
        NIKOS_EXAMPLE_GR_1: { el: 'Δ', en: 'nikos@example.gr' },
      }),
    ]

    const codes = policyCodesToReplace(settings, [], nobodyKnown, SECRET)

    expect(codes.has('NIKOS_EXAMPLE_GR_2')).toBe(true)
    expect(codes.has('NIKOS_EXAMPLE_GR_3')).toBe(true)
    expect(codes.has('NIKOS_EXAMPLE_GR_10')).toBe(true)
    expect(codes.has('NIKOS_EXAMPLE_GR_1')).toBe(false)
  })

  test('FULL_COMPENSATION renamed to "Full, call 6941234567" keeps its code; only its English name is replaced', () => {
    const names = configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, {
      FULL_COMPENSATION: { el: 'Πλήρης αμοιβή', en: 'Full, call 6941234567' },
    })

    const codes = policyCodesToReplace([names], ['FULL_COMPENSATION'], nobodyKnown, SECRET)
    expect(codes.has('FULL_COMPENSATION')).toBe(false)

    const cleaned = cleanSetting(names, nobodyKnown, codes, SECRET)
    expect(JSON.parse(cleaned.setting.value as string)).toEqual({
      FULL_COMPENSATION: { el: 'Πλήρης αμοιβή', en: expectedRef('Full, call 6941234567') },
    })
    expect(cleaned.codes.size).toBe(0)
    expect([...cleaned.texts]).toEqual(['Full, call 6941234567'])
  })

  test('an English name with no Latin letter or digit never matches a code (even POLICY or POLICY_2)', () => {
    const settings: StoredSetting[] = [
      configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, {
        // Pure Greek full name: no Latin letters and no digits, so codeFromName is empty.
        POLICY: { el: 'Ελένη Παπαδάκη', en: 'Ελένη Παπαδάκη' },
        POLICY_2: { el: 'Ελένη Παπαδάκη', en: 'Ελένη Παπαδάκη' },
      }),
    ]

    const codes = policyCodesToReplace(settings, [], known, SECRET)

    expect(codes.has('POLICY')).toBe(false)
    expect(codes.has('POLICY_2')).toBe(false)
  })

  test('fixed app codes (WAIT_PAY, RETURN_TRIP, FULL_COMPENSATION, HALF_COMPENSATION, NO_COMPENSATION) stay', () => {
    const fixed = ['WAIT_PAY', 'RETURN_TRIP', 'FULL_COMPENSATION', 'HALF_COMPENSATION', 'NO_COMPENSATION']
    const codes = policyCodesToReplace([], fixed, known, SECRET)
    expect(codes.size).toBe(0)
  })

  test('a code that is already POLICY_ and 8 uppercase hex chars is left alone, even if its name matches a known customer (AC-6)', () => {
    const existing = 'POLICY_519375EF'
    const withCodeCustomer = knownCustomers([{ name: 'Policy 519375ef', phone: null }])
    const settings: StoredSetting[] = [
      configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, {
        [existing]: { el: 'Μπόνους', en: 'Policy 519375ef' },
      }),
    ]

    const codes = policyCodesToReplace(settings, [existing], withCodeCustomer, SECRET)

    expect(codes.has(existing)).toBe(false)
  })

  test('the new code is POLICY_ plus 8 uppercase HMAC hex characters matching /^[A-Z0-9_]+$/, deterministic per secret, distinct per old code and per secret, and not plain SHA-256 (spec 0116)', () => {
    const first = policyCodesToReplace([], ['BONUS_6941234567', 'BONUS_694_123_4567'], nobodyKnown, SECRET)
    const second = policyCodesToReplace([], ['BONUS_6941234567'], nobodyKnown, SECRET)
    const withOtherSecret = policyCodesToReplace([], ['BONUS_6941234567'], nobodyKnown, OTHER_SECRET)

    const codeA = first.get('BONUS_6941234567')!
    const codeB = first.get('BONUS_694_123_4567')!
    expect(codeA).toMatch(/^POLICY_[0-9A-F]{8}$/)
    expect(codeA).toMatch(/^[A-Z0-9_]+$/)
    expect(codeA).toBe(expectedPolicy('BONUS_6941234567', SECRET))
    expect(codeB).toMatch(/^POLICY_[0-9A-F]{8}$/)
    expect(codeB).toMatch(/^[A-Z0-9_]+$/)
    expect(codeB).toBe(expectedPolicy('BONUS_694_123_4567', SECRET))
    expect(codeA).toBe(second.get('BONUS_6941234567'))
    expect(codeA).not.toBe(codeB)
    expect(codeA).not.toBe(withOtherSecret.get('BONUS_6941234567'))
    const plainHash = createHash('sha256').update('BONUS_6941234567', 'utf8').digest('hex').slice(0, 8).toUpperCase()
    expect(codeA).not.toBe(`POLICY_${plainHash}`)
  })
})

describe('Cleaning settings values: preservation, shapes and non-JSON (AC-2, AC-3, AC-4, AC-6)', () => {
  test('a Config value with nothing to replace keeps its exact stored text, odd spaces and newlines included (AC-4)', () => {
    const oddSpacing =
      '{\n  "FULL_COMPENSATION" :   { "el" : "Πλήρης",  "en" : "Full" },\n  "HALF_COMPENSATION": { "el": "Μισή", "en": "Half" }\n}'
    const setting = configPlain(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, oddSpacing)

    const result = cleanSetting(setting, known, NO_CODES, SECRET)

    expect(result.setting.value).toBe(oddSpacing)
    expect(result.texts.size).toBe(0)
    expect(result.codes.size).toBe(0)
  })

  test('the menu keeps its exact key order and percentages when a policy code is replaced (AC-3, AC-4)', () => {
    const rawMenu = '{"FULL_COMPENSATION":100,"BONUS_6941234567":75,"HALF_COMPENSATION":50,"NO_COMPENSATION":0}'
    const menuSetting = configPlain(ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, rawMenu)
    const codes = policyCodesToReplace([menuSetting], [], nobodyKnown, SECRET)
    const replacement = codes.get('BONUS_6941234567')!

    const result = cleanSetting(menuSetting, nobodyKnown, codes, SECRET)
    const parsed = JSON.parse(result.setting.value as string) as Record<string, number>

    expect(Object.keys(parsed)).toEqual(['FULL_COMPENSATION', replacement, 'HALF_COMPENSATION', 'NO_COMPENSATION'])
    expect(Object.values(parsed)).toEqual([100, 75, 50, 0])
    expect([...result.codes]).toEqual(['BONUS_6941234567'])
    expect(result.texts.size).toBe(0)
  })

  test('default and cancellation policies are plain text in Config and JSON strings in SettingChange (AC-2, AC-3)', () => {
    const oldCode = 'BONUS_6941234567'
    const configDefault = configPlain(ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY, oldCode)
    const configCancel = configPlain(ConfigKey.CANCELLATION_PAYOUT_POLICY, oldCode)
    const historyDefault = historySetting(ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY, oldCode, 'oldValue')
    const historyCancel = historySetting(ConfigKey.CANCELLATION_PAYOUT_POLICY, oldCode, 'newValue')

    const codes = policyCodesToReplace(
      [configDefault, configCancel, historyDefault, historyCancel],
      [],
      nobodyKnown,
      SECRET
    )
    const replacement = codes.get(oldCode)!

    // In Config, the value stays plain text (never wrapped in JSON quotes).
    const cleanedConfigDefault = cleanSetting(configDefault, nobodyKnown, codes, SECRET)
    const cleanedConfigCancel = cleanSetting(configCancel, nobodyKnown, codes, SECRET)
    expect(cleanedConfigDefault.setting.value).toBe(replacement)
    expect(cleanedConfigCancel.setting.value).toBe(replacement)
    expect([...cleanedConfigDefault.codes]).toEqual([oldCode])
    expect([...cleanedConfigCancel.codes]).toEqual([oldCode])

    // In SettingChange, the value is the already-parsed JSON string, replaced with the new code string.
    const cleanedHistoryDefault = cleanSetting(historyDefault, nobodyKnown, codes, SECRET)
    const cleanedHistoryCancel = cleanSetting(historyCancel, nobodyKnown, codes, SECRET)
    expect(cleanedHistoryDefault.setting.value).toBe(replacement)
    expect(cleanedHistoryCancel.setting.value).toBe(replacement)
    expect([...cleanedHistoryDefault.codes]).toEqual([oldCode])
    expect([...cleanedHistoryCancel.codes]).toEqual([oldCode])
  })

  test('a Config value that should be JSON and is not JSON is judged as one text, replaced whole if bad or left exact if harmless (AC-6)', () => {
    const badRaw = 'corrupt value call 6941234567'
    const harmlessRaw = '  corrupt value no personal data  '

    // Policy names and chat replies record corrupt text under texts.
    const badNames = cleanSetting(
      configPlain(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, badRaw),
      nobodyKnown,
      NO_CODES,
      SECRET
    )
    expect(badNames.setting.value).toBe(expectedRef(badRaw))
    expect([...badNames.texts]).toEqual([badRaw])
    expect(badNames.codes.size).toBe(0)

    const badChat = cleanSetting(
      configPlain(ConfigKey.CHAT_QUICK_REPLIES_DISPATCH, badRaw),
      nobodyKnown,
      NO_CODES,
      SECRET
    )
    expect(badChat.setting.value).toBe(expectedRef(badRaw))
    expect([...badChat.texts]).toEqual([badRaw])

    // A corrupt policies menu has no texts report line of its own, so a replaced corrupt string is recorded under codes.
    const badMenu = cleanSetting(
      configPlain(ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, badRaw),
      nobodyKnown,
      NO_CODES,
      SECRET
    )
    expect(badMenu.setting.value).toBe(expectedRef(badRaw))
    expect([...badMenu.codes]).toEqual([badRaw])
    expect(badMenu.texts.size).toBe(0)

    const harmlessNames = cleanSetting(
      configPlain(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, harmlessRaw),
      nobodyKnown,
      NO_CODES,
      SECRET
    )
    expect(harmlessNames.setting.value).toBe(harmlessRaw)
    expect(harmlessNames.texts.size).toBe(0)
    expect(harmlessNames.codes.size).toBe(0)
  })

  test('cleaning a policy names row with both a bad code and a bad name reports both once', () => {
    const badName = 'Bonus 6941234567'
    const setting = configJson(ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES, {
      BONUS_6941234567: { el: 'Μπόνους', en: badName },
    })
    const codes = policyCodesToReplace([setting], [], nobodyKnown, SECRET)
    const replacement = codes.get('BONUS_6941234567')!

    const result = cleanSetting(setting, nobodyKnown, codes, SECRET)

    expect(JSON.parse(result.setting.value as string)).toEqual({
      [replacement]: { el: 'Μπόνους', en: expectedRef(badName) },
    })
    expect([...result.texts]).toEqual([badName])
    expect([...result.codes]).toEqual(['BONUS_6941234567'])
  })
})
