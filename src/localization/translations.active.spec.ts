// Spec 0054 (row 47), AC-8: the backend's completeness guard, part of the build plan's step 1. It fails when
// a key is in one language and not the other, when a text is empty, when an event code has no template,
// or when a template names a value its code does not carry.
import { EVENT_MESSAGE_CODES, EVENT_PART_CODES } from 'src/shared-types/event-messages'
import {
  BoxSize,
  EnumDeliveryIssueReason,
  EnumDeliveryStatus,
  EnumDispatchStopReason,
  EnumHarshWeather,
  EnumProductReportKind,
  EnumProductReportSource,
  EnumReviewOutcome,
  EnumReviewTopic,
} from '@prisma/types'
import {
  ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE,
  ADMIN_REJECTED_REFUSED_MESSAGE,
  ADMIN_STEP_NEEDS_RIDER_MESSAGE,
  FINISH_ALREADY_MOVED_MESSAGE,
  FINISH_NO_RIDER_MESSAGE,
  FINISH_NOT_AFTER_PICKUP_MESSAGE,
  FINISH_TIME_OUT_OF_RANGE_MESSAGE,
  OFFER_NOT_OPEN_SENTENCE,
} from 'src/errors'
import { RIDER_DEACTIVATED_SENTENCE, RIDER_OFFLINE_SENTENCE } from 'src/domains/courier/account-upkeep'
import { RESET_BY_EMAIL_OFF_MESSAGE, RESET_CODE_REFUSED_MESSAGE } from 'src/domains/auth/password-reset.service'
import { CUSTOMER_NAME_LENGTH_SENTENCE } from 'src/domains/delivery/customer-name'
import {
  DROPOFF_BUSINESS_NAME_LENGTH_SENTENCE,
  PICKUP_BUSINESS_NAME_LENGTH_SENTENCE,
  PICKUP_NAME_LENGTH_SENTENCE,
} from 'src/domains/delivery/order-name-limits'
import { SOS_SENTENCES } from 'src/domains/sos/sos-incident-state'
import { ADDRESS_SEARCH_UNAVAILABLE_MESSAGE } from 'src/services/geocoder/geocoder.service'
import * as complaintRules from 'src/domains/complaint/complaint-rules'
import { ADMIN_DISPLAY_NAME_LENGTH_MESSAGE, ADMIN_DISPLAY_NAME_MISSING_MESSAGE } from 'src/domains/user/admin-label'
import { DeliveryOlderThanHistoryException } from 'src/errors'
import { olderThanHistoryMessage, refuseIfNotVisibleToPartner } from 'src/rest-api/delivery/partner/partner-history'
import { RESTAURANT_ERASED_SENTENCE, RESTAURANT_NEEDS_EMAIL_SENTENCE } from 'src/domains/partner/partner-availability'
import { WEATHER_SUPPLEMENT_SENTENCES } from 'src/domains/weather-supplement/weather-supplement'
import { el } from './el'
import { en } from './en'
import { codeForSentence, ERROR_SENTENCE_CODES } from './error-sentences'
import { renderEventMessage, translate } from './translate'

// Every leaf of a translation object as `a.b.c` → text.
function leaves(node: unknown, prefix = ''): Map<string, unknown> {
  const found = new Map<string, unknown>()
  if (typeof node === 'object' && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      const name = prefix ? `${prefix}.${key}` : key
      if (typeof value === 'object' && value !== null) {
        for (const [leaf, text] of leaves(value, name)) found.set(leaf, text)
      } else {
        found.set(name, value)
      }
    }
  }
  return found
}

// `?? ''`: the project's strict index checks type a regex group as possibly undefined.
const placeholders = (text: string | undefined) =>
  [...(text ?? '').matchAll(/\{\{\s*(\w+)/g)].map((match) => match[1] ?? '')
const nestedKeys = (text: string) => [...text.matchAll(/\$t\(([^)]*)\)/g)].map((match) => match[1] ?? '')

describe('Server translations (spec 0054, AC-8)', () => {
  const english = leaves(en)
  const greek = leaves(el)

  test('both languages have the same keys', () => {
    expect([...greek.keys()].sort()).toEqual([...english.keys()].sort())
  })

  test('no text is empty in either language', () => {
    const empty = [...english, ...greek].filter(([, text]) => typeof text !== 'string' || text.trim() === '')
    expect(empty.map(([key]) => key)).toEqual([])
  })

  test('every event code has a template, and every template a code', () => {
    expect(Object.keys(en.server.event).sort()).toEqual(Object.keys(EVENT_MESSAGE_CODES).sort())
    expect(Object.keys(en.server.eventPart).sort()).toEqual(Object.keys(EVENT_PART_CODES).sort())
  })

  test.each([
    ['event', EVENT_MESSAGE_CODES],
    ['eventPart', EVENT_PART_CODES],
  ] as const)('each %s template uses only the values its code carries', (group, codes) => {
    const wrong: string[] = []
    for (const [code, params] of Object.entries(codes)) {
      const allowed = new Set<string>(params)
      for (const [language, file] of [
        ['en', en],
        ['el', el],
      ] as const) {
        const template = (file.server[group] as Record<string, string>)[code]
        for (const name of placeholders(template)) {
          if (!allowed.has(name)) wrong.push(`${language} ${group}.${code}: {{${name}}}`)
        }
      }
      // Every value a code carries is said by at least one language, or it is a fact no reader ever sees.
      // A language may pick: the English record says a removal reason's `label`, the Greek its `labelEl`.
      const said = new Set([
        ...placeholders((en.server[group] as Record<string, string>)[code]),
        ...placeholders((el.server[group] as Record<string, string>)[code]),
      ])
      // `{{amount, money}}` writes the currency too: the formatter reads it from the sibling `currency` (translate.ts).
      const texts = [en, el].map((file) => (file.server[group] as Record<string, string>)[code] ?? '')
      if (texts.some((text) => /\{\{\s*\w+\s*,\s*money\s*\}\}/.test(text))) said.add('currency')
      for (const name of params) {
        if (!said.has(name)) wrong.push(`${group}.${code} never says {{${name}}}`)
      }
    }
    expect(wrong).toEqual([])
  })

  test('every nested key points at a group that exists in both languages', () => {
    const missing: string[] = []
    for (const [language, file] of [
      ['en', english],
      ['el', greek],
    ] as const) {
      for (const [key, text] of file) {
        for (const nested of nestedKeys(String(text))) {
          // `server.enum.boxSize.{{size}}`: the group before the placeholder must have words in it.
          const group = nested.split('.{{')[0] ?? nested
          const hasGroup = [...file.keys()].some((leaf) => leaf.startsWith(`${group}.`))
          if (!hasGroup) missing.push(`${language} ${key} → ${nested}`)
        }
      }
    }
    expect(missing).toEqual([])
  })

  test('a missing key shows the key itself, never a blank', () => {
    expect(translate('el', 'server.event.NOT_A_CODE')).toBe('server.event.NOT_A_CODE')
  })

  // Review 2026-11-22 Minor: Enum words completeness check across Prisma enums
  test.each([
    ['boxSize', Object.values(BoxSize)],
    ['dispatchStopReason', Object.values(EnumDispatchStopReason)],
    ['reviewTopic', Object.values(EnumReviewTopic)],
    ['reviewOutcome', Object.values(EnumReviewOutcome)],
    ['productReportKind', Object.values(EnumProductReportKind)],
    ['productReportSource', Object.values(EnumProductReportSource)],
    ['deliveryIssueReason', Object.values(EnumDeliveryIssueReason)],
    ['deliveryStatus', Object.values(EnumDeliveryStatus)],
    ['harshWeather', Object.values(EnumHarshWeather)],
  ] as const)('every enum value for %s has a non-empty translation in both languages', (group, values) => {
    for (const val of values) {
      const enVal = (en.server.enum as Record<string, Record<string, string>>)[group]?.[val]
      const elVal = (el.server.enum as Record<string, Record<string, string>>)[group]?.[val]
      expect(typeof enVal).toBe('string')
      expect(enVal?.trim().length).toBeGreaterThan(0)
      expect(typeof elVal).toBe('string')
      expect(elVal?.trim().length).toBeGreaterThan(0)
    }
  })

  // Review 2026-11-22 Minor: pay, split and removal events retain their IDs when rendered in English
  test('audit and retry checks: rendered English event messages retain their specific id phrases', () => {
    const waitMsg = renderEventMessage('en', 'COURIER_PAID_FOR_WAIT', {
      courierId: 'c-10',
      amount: 250,
      currency: 'EUR',
      minutes: 15,
      centsPerMinute: 10,
      waitOf: 'wait-claim-99',
    })
    expect(waitMsg).toContain('wait wait-claim-99')

    const waitNoteMsg = renderEventMessage('en', 'COURIER_PAID_FOR_WAIT_NOTE', {
      courierId: 'c-10',
      amount: 250,
      currency: 'EUR',
      note: 'special wait',
      waitOf: 'wait-claim-99',
    })
    expect(waitNoteMsg).toContain('wait wait-claim-99')

    const splitWaitMsg = renderEventMessage('en', 'COURIER_PAID_FOR_SPLIT_WAIT', {
      courierId: 'c-10',
      amount: 150,
      currency: 'EUR',
      minutes: 10,
      centsPerMinute: 15,
      splitId: 'split-req-88',
    })
    expect(splitWaitMsg).toContain('split split-req-88')

    const removalMsg = renderEventMessage('en', 'COURIER_PAID_FOR_REMOVAL', {
      courierId: 'c-10',
      amount: 350,
      currency: 'EUR',
      policy: 'FULL_COMPENSATION',
      label: 'Vehicle issue',
      labelEl: null,
      requestId: 'rem-req-77',
    })
    expect(removalMsg).toContain('removal rem-req-77')

    const partnerRemovalMsg = renderEventMessage('en', 'PARTNER_CHARGED_FOR_REMOVAL', {
      amount: 350,
      currency: 'EUR',
      label: 'Vehicle issue',
      labelEl: null,
      requestId: 'rem-req-77',
    })
    expect(partnerRemovalMsg).toContain('removal rem-req-77')

    const reassignedMsg = renderEventMessage('en', 'REASSIGNED', {
      droppedCourierId: 'c-old',
      newCourierId: 'c-new',
      policy: 'FULL_COMPENSATION',
      amount: 350,
      currency: 'EUR',
      awardId: 'award-claim-55',
    })
    expect(reassignedMsg).toContain('(award award-claim-55)')
  })

  // Row 146: ADD_ON_JOINED template pins both IDs and renders in English and Greek
  test('ADD_ON_JOINED event message renders with addOnId and courierId in both languages (row 146)', () => {
    expect(EVENT_MESSAGE_CODES.ADD_ON_JOINED).toEqual(['courierId', 'addOnId'])

    const enMsg = renderEventMessage('en', 'ADD_ON_JOINED', {
      courierId: 'courier-r81',
      addOnId: 'del-add-on-42',
    })
    expect(enMsg).toBe(
      'Delivery del-add-on-42 was added to this job as one more order on the way; courier courier-r81 has taken both'
    )
    expect(enMsg).toContain('del-add-on-42')
    expect(enMsg).toContain('courier-r81')

    const elMsg = renderEventMessage('el', 'ADD_ON_JOINED', {
      courierId: 'courier-r81',
      addOnId: 'del-add-on-42',
    })
    expect(elMsg).toBe(
      'Η παραγγελία del-add-on-42 προστέθηκε σε αυτή τη δουλειά ως μία ακόμα παραγγελία στον δρόμο· ο διανομέας courier-r81 έχει αναλάβει και τις δύο'
    )
    expect(elMsg).toContain('del-add-on-42')
    expect(elMsg).toContain('courier-r81')
  })

  // Row 149: ADD_ON_LEFT template pins both IDs and renders in English and Greek
  test('ADD_ON_LEFT event message renders with addOnId and courierId in both languages (row 149)', () => {
    expect(EVENT_MESSAGE_CODES.ADD_ON_LEFT).toEqual(['courierId', 'addOnId'])

    const enMsg = renderEventMessage('en', 'ADD_ON_LEFT', {
      courierId: 'courier-r81',
      addOnId: 'del-add-on-42',
    })
    expect(enMsg).toBe('Delivery del-add-on-42 was taken off this job; courier courier-r81 no longer has it')
    expect(enMsg).toContain('del-add-on-42')
    expect(enMsg).toContain('courier-r81')

    const elMsg = renderEventMessage('el', 'ADD_ON_LEFT', {
      courierId: 'courier-r81',
      addOnId: 'del-add-on-42',
    })
    expect(elMsg).toBe('Η παραγγελία del-add-on-42 βγήκε από αυτή τη δουλειά· ο διανομέας courier-r81 δεν την έχει πια')
    expect(elMsg).toContain('del-add-on-42')
    expect(elMsg).toContain('courier-r81')
  })

  // Row 172: ACCEPTED_ALONE_BY_SWEEP template pins courierId and deliveryId and renders in English and Greek
  test('ACCEPTED_ALONE_BY_SWEEP event message renders with courierId and deliveryId in both languages (row 172)', () => {
    expect(EVENT_MESSAGE_CODES.ACCEPTED_ALONE_BY_SWEEP).toEqual(['courierId', 'deliveryId'])

    const enMsg = renderEventMessage('en', 'ACCEPTED_ALONE_BY_SWEEP', {
      courierId: 'courier-r172',
      deliveryId: 'del-single-42',
    })
    expect(enMsg).toBe('Courier courier-r172 accepted delivery del-single-42; completed by the minute sweep')
    expect(enMsg).toContain('courier-r172')
    expect(enMsg).toContain('del-single-42')

    const elMsg = renderEventMessage('el', 'ACCEPTED_ALONE_BY_SWEEP', {
      courierId: 'courier-r172',
      deliveryId: 'del-single-42',
    })
    expect(elMsg).toBe(
      'Ο διανομέας courier-r172 αποδέχτηκε την παραγγελία del-single-42· ολοκληρώθηκε από τον έλεγχο του λεπτού'
    )
    expect(elMsg).toContain('courier-r172')
    expect(elMsg).toContain('del-single-42')
  })

  test('ACCEPTED_BY_ADMIN says which admin accepted for which rider, in both languages (row 334)', () => {
    const params = { admin: 'Maria (rep@coop.gr)', courierId: 'courier-r', deliveryId: 'del-334' }

    expect(renderEventMessage('en', 'ACCEPTED_BY_ADMIN', params)).toBe(
      'Admin Maria (rep@coop.gr) accepted delivery del-334 for courier courier-r'
    )
    expect(renderEventMessage('el', 'ACCEPTED_BY_ADMIN', params)).toBe(
      'Ο διαχειριστής Maria (rep@coop.gr) αποδέχτηκε την παραγγελία del-334 για τον διανομέα courier-r'
    )
  })

  // Row 172 reviews (decision 172.4): ACCEPT_GIVEN_BACK template pins courierId and reason, and renders with each reason
  test('ACCEPT_GIVEN_BACK event message renders in English and Greek with each reason (row 172 reviews)', () => {
    expect(EVENT_MESSAGE_CODES.ACCEPT_GIVEN_BACK).toEqual(['courierId', 'reason'])

    const reasons: Array<{
      reason: 'STOPPED' | 'FAILING' | 'SOS' | 'DEACTIVATED'
      enExpected: string
      elExpected: string
    }> = [
      {
        reason: 'STOPPED',
        enExpected:
          'Courier courier-r172 accepted, but the accept was not completed (dispatch stopped); the order waits for a rider again',
        elExpected:
          'Ο διανομέας courier-r172 αποδέχτηκε, αλλά η αποδοχή δεν ολοκληρώθηκε (παύση διανομών)· η παραγγελία περιμένει ξανά διανομέα',
      },
      {
        reason: 'FAILING',
        enExpected:
          'Courier courier-r172 accepted, but the accept was not completed (not completed within ten minutes); the order waits for a rider again',
        elExpected:
          'Ο διανομέας courier-r172 αποδέχτηκε, αλλά η αποδοχή δεν ολοκληρώθηκε (δεν ολοκληρώθηκε μέσα σε δέκα λεπτά)· η παραγγελία περιμένει ξανά διανομέα',
      },
      {
        reason: 'SOS',
        enExpected:
          'Courier courier-r172 accepted, but the accept was not completed (the rider is in SOS); the order waits for a rider again',
        elExpected:
          'Ο διανομέας courier-r172 αποδέχτηκε, αλλά η αποδοχή δεν ολοκληρώθηκε (ο διανομέας είναι σε SOS)· η παραγγελία περιμένει ξανά διανομέα',
      },
      {
        reason: 'DEACTIVATED',
        enExpected:
          'Courier courier-r172 accepted, but the accept was not completed (the rider was deactivated); the order waits for a rider again',
        elExpected:
          'Ο διανομέας courier-r172 αποδέχτηκε, αλλά η αποδοχή δεν ολοκληρώθηκε (ο διανομέας απενεργοποιήθηκε)· η παραγγελία περιμένει ξανά διανομέα',
      },
    ]

    for (const { reason, enExpected, elExpected } of reasons) {
      const enMsg = renderEventMessage('en', 'ACCEPT_GIVEN_BACK', {
        courierId: 'courier-r172',
        reason,
      })
      expect(enMsg).toBe(enExpected)
      expect(enMsg).toContain('courier-r172')

      const elMsg = renderEventMessage('el', 'ACCEPT_GIVEN_BACK', {
        courierId: 'courier-r172',
        reason,
      })
      expect(elMsg).toBe(elExpected)
      expect(elMsg).toContain('courier-r172')
    }
  })

  // Spec 0056 (row 183, AC-2): ADMIN_REJECTED_REFUSED sentence mapping and en/el translations
  test('ADMIN_REJECTED_REFUSED is mapped in ERROR_SENTENCE_CODES and present in en and el with exact English wording (Spec 0056, AC-2)', () => {
    const specEnglishSentence = "Declining is the rider's answer to an offer. To move it, hand it to another rider."
    expect(ADMIN_REJECTED_REFUSED_MESSAGE).toBe(specEnglishSentence)

    // ERROR_SENTENCE_CODES and codeForSentence must resolve the refusal sentence to its code.
    expect(ERROR_SENTENCE_CODES).toContainEqual([ADMIN_REJECTED_REFUSED_MESSAGE, 'ADMIN_REJECTED_REFUSED'])
    expect(codeForSentence(ADMIN_REJECTED_REFUSED_MESSAGE)).toBe('ADMIN_REJECTED_REFUSED')

    // English copy in en.ts must match ADMIN_REJECTED_REFUSED_MESSAGE word for word.
    expect(en.server.error.ADMIN_REJECTED_REFUSED).toBe(ADMIN_REJECTED_REFUSED_MESSAGE)

    // Greek copy in el.ts must exist and be non-empty.
    expect(typeof el.server.error.ADMIN_REJECTED_REFUSED).toBe('string')
    expect(el.server.error.ADMIN_REJECTED_REFUSED.trim().length).toBeGreaterThan(0)
  })

  // Row 254: an admin's rider step (DISPATCHED, PICKED_UP) on a delivery with no rider is refused with a coded sentence.
  test('ADMIN_STEP_NEEDS_RIDER is mapped in ERROR_SENTENCE_CODES and worded in en and el (row 254)', () => {
    expect(ERROR_SENTENCE_CODES).toContainEqual([ADMIN_STEP_NEEDS_RIDER_MESSAGE, 'ADMIN_STEP_NEEDS_RIDER'])
    expect(codeForSentence(ADMIN_STEP_NEEDS_RIDER_MESSAGE)).toBe('ADMIN_STEP_NEEDS_RIDER')

    // English copy in en.ts is the thrown sentence word for word.
    expect(en.server.error.ADMIN_STEP_NEEDS_RIDER).toBe(ADMIN_STEP_NEEDS_RIDER_MESSAGE)

    // Greek copy exists, is non-empty and is not the English left untranslated.
    expect(typeof el.server.error.ADMIN_STEP_NEEDS_RIDER).toBe('string')
    expect(el.server.error.ADMIN_STEP_NEEDS_RIDER.trim().length).toBeGreaterThan(0)
    expect(el.server.error.ADMIN_STEP_NEEDS_RIDER).not.toBe(ADMIN_STEP_NEEDS_RIDER_MESSAGE)
  })

  // Spec 0055 (row 182, AC-2, AC-5, AC-6, AC-7): event templates and FINISH_* error sentences
  test('DROPPED_OFF_BY_ADMIN and ADMIN_FINISH_TOO_LATE render in English and Greek with exact spec wording (Spec 0055, AC-2, AC-7)', () => {
    expect(EVENT_MESSAGE_CODES.DROPPED_OFF_BY_ADMIN).toEqual(['admin', 'note'])
    expect(EVENT_MESSAGE_CODES.ADMIN_FINISH_TOO_LATE).toEqual(['admin'])

    expect(renderEventMessage('en', 'DROPPED_OFF_BY_ADMIN', { admin: 'Nikos', note: 'Phone died' })).toBe(
      'Nikos marked it delivered for the rider: Phone died'
    )
    expect(renderEventMessage('el', 'DROPPED_OFF_BY_ADMIN', { admin: 'Nikos', note: 'Phone died' })).toBe(
      'Nikos το σημείωσε παραδομένο για τον διανομέα: Phone died'
    )

    expect(renderEventMessage('en', 'ADMIN_FINISH_TOO_LATE', { admin: 'Nikos' })).toBe(
      "Nikos's finish arrived after the delivery changed."
    )
    expect(renderEventMessage('el', 'ADMIN_FINISH_TOO_LATE', { admin: 'Nikos' })).toBe(
      'Η ολοκλήρωση από Nikos έφτασε αφού η παραγγελία είχε αλλάξει.'
    )
  })

  test('FINISH_* error sentences map to their codes and exist in en and el (Spec 0055, AC-5, AC-6, AC-7)', () => {
    const cases = [
      [FINISH_NOT_AFTER_PICKUP_MESSAGE, 'FINISH_NOT_AFTER_PICKUP'],
      [FINISH_NO_RIDER_MESSAGE, 'FINISH_NO_RIDER'],
      [FINISH_TIME_OUT_OF_RANGE_MESSAGE, 'FINISH_TIME_OUT_OF_RANGE'],
      [FINISH_ALREADY_MOVED_MESSAGE, 'FINISH_ALREADY_MOVED'],
    ] as const

    for (const [sentence, code] of cases) {
      expect(ERROR_SENTENCE_CODES).toContainEqual([sentence, code])
      expect(codeForSentence(sentence)).toBe(code)
      expect(en.server.error[code]).toBe(sentence)
      expect(typeof el.server.error[code]).toBe('string')
      expect(el.server.error[code].trim().length).toBeGreaterThan(0)
    }
  })

  // Spec 0058 (row 186, AC-1, AC-6, AC-10, decision 186.1): withdraw event messages and OFFER_NOT_OPEN sentence
  test('OFFER_WITHDRAWN_BY_ADMIN and OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON render with exact spec wording in English and Greek (Spec 0058, decision 186.1)', () => {
    expect(EVENT_MESSAGE_CODES.OFFER_WITHDRAWN_BY_ADMIN).toEqual(['admin', 'courierId'])
    expect(EVENT_MESSAGE_CODES.OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON).toEqual(['admin', 'courierId', 'note'])

    expect(renderEventMessage('en', 'OFFER_WITHDRAWN_BY_ADMIN', { admin: 'nikos@coop.gr', courierId: 'c-42' })).toBe(
      'Admin nikos@coop.gr withdrew the offer to courier c-42'
    )
    expect(renderEventMessage('el', 'OFFER_WITHDRAWN_BY_ADMIN', { admin: 'nikos@coop.gr', courierId: 'c-42' })).toBe(
      'Ο διαχειριστής nikos@coop.gr απέσυρε την πρόταση προς τον διανομέα c-42'
    )

    expect(
      renderEventMessage('en', 'OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON', {
        admin: 'nikos@coop.gr',
        courierId: 'c-42',
        note: 'Phone died',
      })
    ).toBe('Admin nikos@coop.gr withdrew the offer to courier c-42: Phone died')
    expect(
      renderEventMessage('el', 'OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON', {
        admin: 'nikos@coop.gr',
        courierId: 'c-42',
        note: 'Phone died',
      })
    ).toBe('Ο διαχειριστής nikos@coop.gr απέσυρε την πρόταση προς τον διανομέα c-42: Phone died')
  })

  test('OFFER_NOT_OPEN sentence maps to OFFER_NOT_OPEN and matches spec wording in English and Greek (Spec 0058, AC-6, AC-10)', () => {
    expect(OFFER_NOT_OPEN_SENTENCE).toBe('This offer has already ended or changed.')
    expect(ERROR_SENTENCE_CODES).toContainEqual([OFFER_NOT_OPEN_SENTENCE, 'OFFER_NOT_OPEN'])
    expect(codeForSentence(OFFER_NOT_OPEN_SENTENCE)).toBe('OFFER_NOT_OPEN')
    expect(en.server.error.OFFER_NOT_OPEN).toBe('This offer has already ended or changed.')
    expect(el.server.error.OFFER_NOT_OPEN).toBe('Αυτή η πρόταση έχει ήδη λήξει ή αλλάξει.')
  })

  // Row 193: BOX_SIZE_SET_BY_SPLIT must render the human size words in both English and Greek, never raw codes.
  test('BOX_SIZE_SET_BY_SPLIT renders size words in English and Greek and never raw codes (Row 193)', () => {
    expect(EVENT_MESSAGE_CODES.BOX_SIZE_SET_BY_SPLIT).toEqual(['adminId', 'size', 'wasSize'])

    // Both templates must look up boxSize words via $t(...) instead of printing raw {{size}} / {{wasSize}} codes.
    expect(en.server.event.BOX_SIZE_SET_BY_SPLIT).toBe(
      'Admin {{adminId}} set the size to $t(server.enum.boxSize.{{size}}) with the split (was $t(server.enum.boxSize.{{wasSize}}))'
    )
    expect(el.server.event.BOX_SIZE_SET_BY_SPLIT).toBe(
      'Ο διαχειριστής {{adminId}} όρισε το μέγεθος σε $t(server.enum.boxSize.{{size}}) με τον διαχωρισμό (ήταν $t(server.enum.boxSize.{{wasSize}}))'
    )

    // Happy path: MEDIUM -> LARGE renders as words through both renderEventMessage and translate directly.
    const enMsg = renderEventMessage('en', 'BOX_SIZE_SET_BY_SPLIT', {
      adminId: 'admin-1',
      size: 'LARGE',
      wasSize: 'MEDIUM',
    })
    expect(enMsg).toBe('Admin admin-1 set the size to Large with the split (was Medium)')
    expect(enMsg).not.toContain('LARGE')
    expect(enMsg).not.toContain('MEDIUM')
    expect(
      translate('en', 'server.event.BOX_SIZE_SET_BY_SPLIT', {
        adminId: 'admin-1',
        size: 'LARGE',
        wasSize: 'MEDIUM',
      })
    ).toBe(enMsg)

    const elMsg = renderEventMessage('el', 'BOX_SIZE_SET_BY_SPLIT', {
      adminId: 'admin-1',
      size: 'LARGE',
      wasSize: 'MEDIUM',
    })
    expect(elMsg).toBe('Ο διαχειριστής admin-1 όρισε το μέγεθος σε Μεγάλο με τον διαχωρισμό (ήταν Μεσαίο)')
    expect(elMsg).not.toContain('LARGE')
    expect(elMsg).not.toContain('MEDIUM')
    expect(
      translate('el', 'server.event.BOX_SIZE_SET_BY_SPLIT', {
        adminId: 'admin-1',
        size: 'LARGE',
        wasSize: 'MEDIUM',
      })
    ).toBe(elMsg)

    // Every BoxSize value in both positions (size and wasSize) renders as a word, never a raw enum code.
    const pairs: Array<{
      size: BoxSize
      wasSize: BoxSize
      enExpected: string
      elExpected: string
    }> = [
      {
        size: BoxSize.SMALL,
        wasSize: BoxSize.MEDIUM,
        enExpected: 'Admin admin-2 set the size to Small with the split (was Medium)',
        elExpected: 'Ο διαχειριστής admin-2 όρισε το μέγεθος σε Μικρό με τον διαχωρισμό (ήταν Μεσαίο)',
      },
      {
        size: BoxSize.MEDIUM,
        wasSize: BoxSize.LARGE,
        enExpected: 'Admin admin-2 set the size to Medium with the split (was Large)',
        elExpected: 'Ο διαχειριστής admin-2 όρισε το μέγεθος σε Μεσαίο με τον διαχωρισμό (ήταν Μεγάλο)',
      },
      {
        size: BoxSize.LARGE,
        wasSize: BoxSize.SMALL,
        enExpected: 'Admin admin-2 set the size to Large with the split (was Small)',
        elExpected: 'Ο διαχειριστής admin-2 όρισε το μέγεθος σε Μεγάλο με τον διαχωρισμό (ήταν Μικρό)',
      },
    ]

    for (const { size, wasSize, enExpected, elExpected } of pairs) {
      const renderedEn = renderEventMessage('en', 'BOX_SIZE_SET_BY_SPLIT', { adminId: 'admin-2', size, wasSize })
      expect(renderedEn).toBe(enExpected)
      expect(renderedEn).not.toMatch(/\b(SMALL|MEDIUM|LARGE)\b/)

      const renderedEl = renderEventMessage('el', 'BOX_SIZE_SET_BY_SPLIT', { adminId: 'admin-2', size, wasSize })
      expect(renderedEl).toBe(elExpected)
      expect(renderedEl).not.toMatch(/\b(SMALL|MEDIUM|LARGE)\b/)
    }
  })

  test('BOX_SIZE_SET_BY_SPLIT falls back to the unresolved nested key for an unknown box size (Row 193)', () => {
    // An unknown enum value still passes through $t(server.enum.boxSize...) and surfaces the missing key
    // instead of silently printing blank text or throwing.
    const enUnknown = renderEventMessage('en', 'BOX_SIZE_SET_BY_SPLIT', {
      adminId: 'admin-1',
      size: 'HUGE',
      wasSize: 'TINY',
    })
    expect(enUnknown).toBe(
      'Admin admin-1 set the size to server.enum.boxSize.HUGE with the split (was server.enum.boxSize.TINY)'
    )

    const elUnknown = renderEventMessage('el', 'BOX_SIZE_SET_BY_SPLIT', {
      adminId: 'admin-1',
      size: 'HUGE',
      wasSize: 'TINY',
    })
    expect(elUnknown).toBe(
      'Ο διαχειριστής admin-1 όρισε το μέγεθος σε server.enum.boxSize.HUGE με τον διαχωρισμό (ήταν server.enum.boxSize.TINY)'
    )
  })

  // Row 219: reassign and hand offer refuse Offline, deactivated and SOS riders with codes that carry Greek copy.
  test('RIDER_OFFLINE, RIDER_DEACTIVATED and COURIER_IN_SOS map their sentences to codes and have English and Greek copy (Row 219)', () => {
    expect(RIDER_OFFLINE_SENTENCE).toBe('This rider is Offline, so they cannot be given a job.')

    const cases = [
      [RIDER_OFFLINE_SENTENCE, 'RIDER_OFFLINE'],
      [RIDER_DEACTIVATED_SENTENCE, 'RIDER_DEACTIVATED'],
      [SOS_SENTENCES.courierInSos, 'COURIER_IN_SOS'],
    ] as const

    for (const [sentence, code] of cases) {
      expect(ERROR_SENTENCE_CODES).toContainEqual([sentence, code])
      expect(codeForSentence(sentence)).toBe(code)
      expect(en.server.error[code]).toBe(sentence)
      expect(typeof el.server.error[code]).toBe('string')
      expect(el.server.error[code].trim().length).toBeGreaterThan(0)
      // Greek copy must actually be in Greek, not left as the English fallback sentence.
      expect(el.server.error[code]).not.toBe(sentence)
    }
  })

  // Spec 0073 (row 240, AC-2): ADDRESS_SEARCH_UNAVAILABLE sentence maps to its code and matches both languages.
  test('ADDRESS_SEARCH_UNAVAILABLE maps its sentence to its code and matches spec wording in en and el (Spec 0073, AC-2)', () => {
    const expectedEnglish = "Search isn't answering. Type the address and place the pin."
    const expectedGreek = 'Η αναζήτηση δεν απαντά. Γράψτε τη διεύθυνση και βάλτε την καρφίτσα.'

    expect(ADDRESS_SEARCH_UNAVAILABLE_MESSAGE).toBe(expectedEnglish)
    expect(ERROR_SENTENCE_CODES).toContainEqual([ADDRESS_SEARCH_UNAVAILABLE_MESSAGE, 'ADDRESS_SEARCH_UNAVAILABLE'])
    expect(codeForSentence(ADDRESS_SEARCH_UNAVAILABLE_MESSAGE)).toBe('ADDRESS_SEARCH_UNAVAILABLE')
    expect(en.server.error.ADDRESS_SEARCH_UNAVAILABLE).toBe(ADDRESS_SEARCH_UNAVAILABLE_MESSAGE)
    expect(el.server.error.ADDRESS_SEARCH_UNAVAILABLE).toBe(expectedGreek)
  })

  // Row 246: Greek reset sentences distinguish the emailed reset code («κωδικός επαναφοράς») from the password («κωδικός πρόσβασης»).
  test('RESET_CODE_REFUSED names the reset code in Greek so it cannot be read as the password (Row 246)', () => {
    expect(ERROR_SENTENCE_CODES).toContainEqual([RESET_CODE_REFUSED_MESSAGE, 'RESET_CODE_REFUSED'])
    expect(codeForSentence(RESET_CODE_REFUSED_MESSAGE)).toBe('RESET_CODE_REFUSED')
    expect(en.server.error.RESET_CODE_REFUSED).toBe(RESET_CODE_REFUSED_MESSAGE)
    expect(en.server.error.RESET_CODE_REFUSED).toBe('That code is wrong or has expired. Ask for a new one.')

    expect(el.server.error.RESET_CODE_REFUSED).toBe('Ο κωδικός επαναφοράς είναι λάθος ή έχει λήξει. Ζητήστε νέο.')
    expect(el.server.error.RESET_CODE_REFUSED).toContain('κωδικός επαναφοράς')
  })

  // Row 246 review ruling: Greek RESET_BY_EMAIL_OFF names the password («νέο κωδικό πρόσβασης»); English is unchanged.
  test('RESET_BY_EMAIL_OFF ends with the password in Greek and leaves English unchanged (Row 246 review ruling)', () => {
    expect(ERROR_SENTENCE_CODES).toContainEqual([RESET_BY_EMAIL_OFF_MESSAGE, 'RESET_BY_EMAIL_OFF'])
    expect(codeForSentence(RESET_BY_EMAIL_OFF_MESSAGE)).toBe('RESET_BY_EMAIL_OFF')
    expect(en.server.error.RESET_BY_EMAIL_OFF).toBe(RESET_BY_EMAIL_OFF_MESSAGE)
    expect(en.server.error.RESET_BY_EMAIL_OFF).toBe(
      "Reset by email isn't set up yet. Ask the co-op to set a new password."
    )

    expect(el.server.error.RESET_BY_EMAIL_OFF).toBe(
      'Η επαναφορά μέσω email δεν έχει ρυθμιστεί ακόμα. Ζητήστε από τον συνεταιρισμό να ορίσει νέο κωδικό πρόσβασης.'
    )
    expect(el.server.error.RESET_BY_EMAIL_OFF).toMatch(/να ορίσει νέο κωδικό πρόσβασης\.$/)
  })

  // Row 246: restaurant reset email body names the sign in page without mentioning the app; rider body stays for the app.
  test('server.mail.resetBodyWebsite names the sign in page without the app, while resetBody stays for riders (Row 246)', () => {
    expect(en.server.mail.resetBodyWebsite).toBe(
      "Type this code on the sign in page to set a new password. It works for 15 minutes. If you didn't ask for it, ignore this email."
    )
    expect(en.server.mail.resetBodyWebsite).not.toMatch(/\bapp\b/i)

    expect(el.server.mail.resetBodyWebsite).toBe(
      'Πληκτρολογήστε αυτόν τον κωδικό επαναφοράς στη σελίδα σύνδεσης για να ορίσετε νέο κωδικό πρόσβασης. Ισχύει για 15 λεπτά. Αν δεν τον ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα.'
    )
    expect(el.server.mail.resetBodyWebsite).not.toContain('εφαρμογή')

    // Rider wording stays unchanged.
    expect(en.server.mail.resetBody).toBe(
      "Type this code in the app to set a new password. It works for 15 minutes. If you didn't ask for it, ignore this email."
    )
    expect(el.server.mail.resetBody).toBe(
      'Πληκτρολογήστε αυτόν τον κωδικό στην εφαρμογή για να ορίσετε νέο κωδικό πρόσβασης. Ισχύει για 15 λεπτά. Αν δεν τον ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα.'
    )
  })

  // Row 249 (and review rulings): customer name and extra order name length refusals are coded and worded in en and el.
  test('CUSTOMER_NAME_LENGTH and the three extra order name length codes map their sentences and carry exact en and el copy (Row 249)', () => {
    const cases = [
      [
        CUSTOMER_NAME_LENGTH_SENTENCE,
        'CUSTOMER_NAME_LENGTH',
        'Write the customer name in 100 characters or fewer.',
        'Γράψτε το όνομα του πελάτη σε έως 100 χαρακτήρες.',
      ],
      [
        PICKUP_NAME_LENGTH_SENTENCE,
        'PICKUP_NAME_LENGTH',
        'Write the pickup contact name in 100 characters or fewer.',
        'Γράψτε το όνομα επαφής παραλαβής σε έως 100 χαρακτήρες.',
      ],
      [
        PICKUP_BUSINESS_NAME_LENGTH_SENTENCE,
        'PICKUP_BUSINESS_NAME_LENGTH',
        'Write the pickup business name in 100 characters or fewer.',
        'Γράψτε το όνομα καταστήματος παραλαβής σε έως 100 χαρακτήρες.',
      ],
      [
        DROPOFF_BUSINESS_NAME_LENGTH_SENTENCE,
        'DROPOFF_BUSINESS_NAME_LENGTH',
        "Write the customer's business name in 100 characters or fewer.",
        'Γράψτε το όνομα της επιχείρησης του πελάτη σε έως 100 χαρακτήρες.',
      ],
    ] as const

    for (const [sentence, code, expectedEn, expectedEl] of cases) {
      expect(sentence).toBe(expectedEn)
      expect(ERROR_SENTENCE_CODES).toContainEqual([sentence, code])
      expect(codeForSentence(sentence)).toBe(code)
      expect(en.server.error[code]).toBe(expectedEn)
      expect(el.server.error[code]).toBe(expectedEl)
    }
  })

  // Row 281: the two note length refusals, so a Greek restaurant never reads the English one.
  test.each([
    [
      'PICKUP_NOTE_LENGTH',
      'Write the pickup note in 255 characters or fewer.',
      'Γράψτε τη σημείωση παραλαβής σε έως 255 χαρακτήρες.',
    ],
    [
      'DROPOFF_NOTE_LENGTH',
      'Write the drop off note in 255 characters or fewer.',
      'Γράψτε τη σημείωση παράδοσης σε έως 255 χαρακτήρες.',
    ],
  ] as const)('%s is found from its sentence and worded in English and Greek (Row 281)', (code, english, greek) => {
    expect(codeForSentence(english)).toBe(code)
    expect(en.server.error[code]).toBe(english)
    expect(el.server.error[code]).toBe(greek)
  })

  // Row 253: admin cancel with reason (CANCELED_BY_ADMIN_WITH_NOTE) and non-cancel reason refusal (ADMIN_REASON_ONLY_ON_CANCEL).
  test('CANCELED_BY_ADMIN_WITH_NOTE renders in English and Greek with the admin reason verbatim (Row 253)', () => {
    expect(EVENT_MESSAGE_CODES.CANCELED_BY_ADMIN_WITH_NOTE).toEqual(['cancelledBy', 'note'])

    expect(
      renderEventMessage('en', 'CANCELED_BY_ADMIN_WITH_NOTE', {
        cancelledBy: 'RESTAURANT',
        note: 'Kitchen closed early',
      })
    ).toBe('order canceled by admin (cancelled by: the restaurant): Kitchen closed early')

    expect(
      renderEventMessage('el', 'CANCELED_BY_ADMIN_WITH_NOTE', {
        cancelledBy: 'RESTAURANT',
        note: 'Kitchen closed early',
      })
    ).toBe('Ο διαχειριστής ακύρωσε την παραγγελία (ακύρωση από: το κατάστημα): Kitchen closed early')

    expect(
      renderEventMessage('el', 'CANCELED_BY_ADMIN_WITH_NOTE', {
        cancelledBy: 'COOP',
        note: 'Έντονη βροχή',
      })
    ).toBe('Ο διαχειριστής ακύρωσε την παραγγελία (ακύρωση από: τον συνεταιρισμό): Έντονη βροχή')

    expect(
      renderEventMessage('el', 'CANCELED_BY_ADMIN_WITH_NOTE', {
        cancelledBy: 'CUSTOMER',
        note: 'Customer called',
      })
    ).toBe('Ο διαχειριστής ακύρωσε την παραγγελία (ακύρωση από: τον πελάτη): Customer called')
  })

  test('CANCELED_BY_ADMIN_WITH_NOTE prints template syntax inside the admin note verbatim, never interpolated (Row 253)', () => {
    const noteWithTokens = '{{cancelledBy}} $t(server.enum.cancelledBy.COOP)'

    expect(
      renderEventMessage('en', 'CANCELED_BY_ADMIN_WITH_NOTE', {
        cancelledBy: 'RESTAURANT',
        note: noteWithTokens,
      })
    ).toBe(`order canceled by admin (cancelled by: the restaurant): ${noteWithTokens}`)

    expect(
      renderEventMessage('el', 'CANCELED_BY_ADMIN_WITH_NOTE', {
        cancelledBy: 'RESTAURANT',
        note: noteWithTokens,
      })
    ).toBe(`Ο διαχειριστής ακύρωσε την παραγγελία (ακύρωση από: το κατάστημα): ${noteWithTokens}`)
  })

  test('ADMIN_REASON_ONLY_ON_CANCEL maps its sentence to code and has English and Greek wording (Row 253)', () => {
    const expectedEnglish = 'A written reason can only be sent with a cancel.'
    expect(ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE).toBe(expectedEnglish)
    expect(ERROR_SENTENCE_CODES).toContainEqual([ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE, 'ADMIN_REASON_ONLY_ON_CANCEL'])
    expect(codeForSentence(ADMIN_REASON_ONLY_ON_CANCEL_MESSAGE)).toBe('ADMIN_REASON_ONLY_ON_CANCEL')
    expect(en.server.error.ADMIN_REASON_ONLY_ON_CANCEL).toBe(expectedEnglish)
    expect(el.server.error.ADMIN_REASON_ONLY_ON_CANCEL).toBe('Γραπτός λόγος στέλνεται μόνο με ακύρωση.')
  })

  // Spec 0075 (row 267), AC-2: deciding a complaint refuses with three coded sentences, worded in English and
  // Greek as the spec gives them; the old "outcome" sentence and its code are gone.
  test('COMPLAINT_FINDING, COMPLAINT_UPHELD_NOTE and COMPLAINT_NOTE_LENGTH map their sentences and carry the spec wording (spec 0075, AC-2)', () => {
    const cases = [
      [complaintRules.COMPLAINT_FINDING_MESSAGE, 'COMPLAINT_FINDING', 'Choose a finding.', 'Επιλέξτε εύρημα.'],
      [
        complaintRules.COMPLAINT_UPHELD_NOTE_MESSAGE,
        'COMPLAINT_UPHELD_NOTE',
        'An upheld complaint needs a note saying why.',
        'Μια βάσιμη καταγγελία χρειάζεται σημείωμα με την αιτία.',
      ],
      [
        complaintRules.COMPLAINT_NOTE_MESSAGE,
        'COMPLAINT_NOTE_LENGTH',
        'Write the note in 1 to 1000 characters.',
        'Γράψτε το σημείωμα σε 1 έως 1000 χαρακτήρες.',
      ],
    ] as const

    for (const [sentence, code, english, greek] of cases) {
      expect(sentence).toBe(english)
      expect(ERROR_SENTENCE_CODES).toContainEqual([sentence, code])
      expect(codeForSentence(sentence)).toBe(code)
      expect(en.server.error[code]).toBe(english)
      expect(el.server.error[code]).toBe(greek)
    }
  })

  test('the old complaint outcome sentence and its code are removed (spec 0075, AC-2)', () => {
    expect(Object.keys(complaintRules)).not.toContain('COMPLAINT_OUTCOME_MESSAGE')
    expect(Object.keys(en.server.error)).not.toContain('COMPLAINT_OUTCOME_LENGTH')
    expect(Object.keys(el.server.error)).not.toContain('COMPLAINT_OUTCOME_LENGTH')
    expect(ERROR_SENTENCE_CODES.map(([, code]) => code)).not.toContain('COMPLAINT_OUTCOME_LENGTH')
  })

  // Row 268: the two refusals of an admin's display name carry codes, worded in English and really in Greek.
  test('ADMIN_DISPLAY_NAME_LENGTH and ADMIN_DISPLAY_NAME_MISSING map their sentences to codes, in English and Greek (Row 268)', () => {
    expect(ADMIN_DISPLAY_NAME_LENGTH_MESSAGE).toBe('Write your name in 60 characters or fewer.')
    expect(ADMIN_DISPLAY_NAME_MISSING_MESSAGE).toBe('Send a name, or an empty one to clear it.')

    const cases = [
      [ADMIN_DISPLAY_NAME_LENGTH_MESSAGE, 'ADMIN_DISPLAY_NAME_LENGTH'],
      [ADMIN_DISPLAY_NAME_MISSING_MESSAGE, 'ADMIN_DISPLAY_NAME_MISSING'],
    ] as const

    for (const [sentence, code] of cases) {
      expect(ERROR_SENTENCE_CODES).toContainEqual([sentence, code])
      expect(codeForSentence(sentence)).toBe(code)
      // The English copy is the server's sentence word for word (an app without the code falls back to it).
      expect(en.server.error[code]).toBe(sentence)
      const greek = el.server.error[code]
      expect(typeof greek).toBe('string')
      expect(greek).not.toBe(sentence)
      // Really Greek: Greek letters, and no English word left in it.
      expect(greek).toMatch(/[\u0370-\u03FF\u1F00-\u1FFF]{3,}/)
      expect(greek).not.toMatch(/[A-Za-z]{2,}/)
    }
    // The limit the length sentence names is the one the rule applies.
    expect(el.server.error.ADMIN_DISPLAY_NAME_LENGTH).toContain('60')
  })

  // Row 292: ORDER_OLDER_THAN_HISTORY and server.enum.dayWord in English and Greek.
  test('dayWord has ONE and MANY in both languages and ORDER_OLDER_THAN_HISTORY renders matching English and Greek (Row 292)', () => {
    expect(en.server.enum.dayWord).toEqual({ ONE: 'day', MANY: 'days' })
    expect(el.server.enum.dayWord).toEqual({ ONE: 'ημέρα', MANY: 'ημέρες' })

    const now = new Date('2026-12-19T10:00:00.000Z')
    const ancient = new Date('2026-01-01T10:00:00.000Z')

    const cases = [
      {
        days: 1,
        unit: 'ONE',
        expectedEl: 'Η παραγγελία είναι παλαιότερη από 1 ημέρα. Ο συνεταιρισμός μπορεί να τη βρει για εσάς.',
      },
      {
        days: 7,
        unit: 'MANY',
        expectedEl: 'Η παραγγελία είναι παλαιότερη από 7 ημέρες. Ο συνεταιρισμός μπορεί να τη βρει για εσάς.',
      },
      {
        days: 30,
        unit: 'MANY',
        expectedEl: 'Η παραγγελία είναι παλαιότερη από 30 ημέρες. Ο συνεταιρισμός μπορεί να τη βρει για εσάς.',
      },
    ] as const

    for (const { days, unit, expectedEl } of cases) {
      // Throw through the real visibility check to pull the exact params the server emits.
      let thrown: DeliveryOlderThanHistoryException | undefined
      try {
        refuseIfNotVisibleToPartner(
          { partnerId: 'p-1', createdAt: ancient, status: EnumDeliveryStatus.DROPPED_OFF },
          'p-1',
          days,
          now
        )
      } catch (err) {
        thrown = err as DeliveryOlderThanHistoryException
      }

      expect(thrown).toBeInstanceOf(DeliveryOlderThanHistoryException)
      expect(thrown!.params).toEqual({ days, unit })

      // English template filled with the server's params equals both olderThanHistoryMessage and the thrown message.
      const renderedEn = translate('en', 'server.error.ORDER_OLDER_THAN_HISTORY', thrown!.params)
      expect(renderedEn).toBe(olderThanHistoryMessage(days))
      expect(renderedEn).toBe(thrown!.message)

      // Greek template filled with the server's params says "1 ημέρα" / "7 ημέρες" / "30 ημέρες" with no raw placeholders.
      const renderedEl = translate('el', 'server.error.ORDER_OLDER_THAN_HISTORY', thrown!.params)
      expect(renderedEl).toBe(expectedEl)
      expect(renderedEl).not.toContain('{{')
      expect(renderedEl).not.toContain('$t(')
    }
  })

  // Row 296 (i): the new refusal sentence for a fully erased restaurant is mapped under RESTAURANT_ERASED
  // in both English and Greek.
  test('RESTAURANT_ERASED maps its sentence to code and has English and Greek wording (Row 296)', () => {
    expect(ERROR_SENTENCE_CODES).toContainEqual([RESTAURANT_ERASED_SENTENCE, 'RESTAURANT_ERASED'])
    expect(codeForSentence(RESTAURANT_ERASED_SENTENCE)).toBe('RESTAURANT_ERASED')
    expect(en.server.error.RESTAURANT_ERASED).toBe(RESTAURANT_ERASED_SENTENCE)
    const greek = el.server.error.RESTAURANT_ERASED
    expect(typeof greek).toBe('string')
    expect(greek.trim().length).toBeGreaterThan(0)
    expect(greek).not.toBe(RESTAURANT_ERASED_SENTENCE)
    expect(greek).toMatch(/[\u0370-\u03FF\u1F00-\u1FFF]{3,}/)
    expect(greek).not.toMatch(/[A-Za-z]{2,}/)
  })

  // Row 297 (i): the refusal sentence for enabling a restaurant whose login was erased is mapped under
  // RESTAURANT_NEEDS_EMAIL in both English and Greek.
  test('RESTAURANT_NEEDS_EMAIL maps its sentence to code and has English and Greek wording (Row 297)', () => {
    expect(RESTAURANT_NEEDS_EMAIL_SENTENCE).toBe(
      "This restaurant's login was erased. Give a new email to enable it."
    )
    expect(ERROR_SENTENCE_CODES).toContainEqual([RESTAURANT_NEEDS_EMAIL_SENTENCE, 'RESTAURANT_NEEDS_EMAIL'])
    expect(codeForSentence(RESTAURANT_NEEDS_EMAIL_SENTENCE)).toBe('RESTAURANT_NEEDS_EMAIL')
    expect(en.server.error.RESTAURANT_NEEDS_EMAIL).toBe(RESTAURANT_NEEDS_EMAIL_SENTENCE)
    const greek = el.server.error.RESTAURANT_NEEDS_EMAIL
    expect(typeof greek).toBe('string')
    expect(greek.trim().length).toBeGreaterThan(0)
    expect(greek).not.toBe(RESTAURANT_NEEDS_EMAIL_SENTENCE)
    expect(greek).toMatch(/[\u0370-\u03FF\u1F00-\u1FFF]{3,}/)
  })

  // Spec 0112 (AC-21): every harsh weather refusal, notice and event sentence exists in English and Greek.
  test('harsh weather supplement sentences have error codes and non-empty English and Greek wording (spec 0112, AC-21)', () => {
    for (const sentence of Object.values(WEATHER_SUPPLEMENT_SENTENCES)) {
      const code = codeForSentence(sentence)
      expect(code).toBeDefined()
      expect((en.server.error as Record<string, string>)[code!]).toBe(sentence)
      const greek = (el.server.error as Record<string, string>)[code!]
      expect(typeof greek).toBe('string')
      expect(greek!.trim().length).toBeGreaterThan(0)
      expect(greek).toMatch(/[\u0370-\u03FF\u1F00-\u1FFF]{3,}/)
    }

    const params = { weather: EnumHarshWeather.RAIN, percent: 20, endsAt: '2026-12-26T15:00:00.000Z' }
    for (const key of [
      'WEATHER_SUPPLEMENT_RIDER',
      'WEATHER_SUPPLEMENT_RIDER_OPEN',
      'WEATHER_SUPPLEMENT_RESTAURANT',
      'WEATHER_SUPPLEMENT_RESTAURANT_OPEN',
      'WEATHER_SUPPLEMENT_RESTAURANT_OTHER',
      'WEATHER_SUPPLEMENT_RESTAURANT_OTHER_OPEN',
    ]) {
      const enText = translate('en', `server.notice.${key}`, params)
      const elText = translate('el', `server.notice.${key}`, params)
      expect(enText).not.toContain('{{')
      expect(elText).not.toContain('{{')
      expect(elText).toMatch(/[\u0370-\u03FF\u1F00-\u1FFF]{3,}/)
    }

    const evEn = renderEventMessage('en', 'WEATHER_SUPPLEMENT_ADDED', {
      percent: 20,
      amount: 100,
      currency: 'EUR',
      weather: EnumHarshWeather.RAIN,
    })
    const evEl = renderEventMessage('el', 'WEATHER_SUPPLEMENT_ADDED', {
      percent: 20,
      amount: 100,
      currency: 'EUR',
      weather: EnumHarshWeather.RAIN,
    })
    expect(evEn).toBe('Harsh weather supplement: 20%, €1.00 (rain)')
    expect(evEl).toBe('Προσαύξηση κακοκαιρίας: 20%, 1,00\u00a0€ (βροχή)')
  })
})
