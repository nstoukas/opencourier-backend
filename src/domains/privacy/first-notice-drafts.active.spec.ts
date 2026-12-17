import { EnumPrivacyNoticeAudience } from '@prisma/types'
import { FIRST_NOTICE_DRAFTS } from './first-notice-drafts'
import { NoticeMarkerValues, approvalRefusal } from './notice-markers'

// Spec 0078 (AC-21, AC-26): the six first drafts. What is checked here is what text can prove: the processors the spec
// names, each cookie and storage key, the rights, and that every marker used is a real one.
const RIDER = FIRST_NOTICE_DRAFTS[EnumPrivacyNoticeAudience.RIDER]
const RESTAURANT = FIRST_NOTICE_DRAFTS[EnumPrivacyNoticeAudience.RESTAURANT]
const CUSTOMER = FIRST_NOTICE_DRAFTS[EnumPrivacyNoticeAudience.CUSTOMER]

const ALL = [
  ['riders, Greek', RIDER.contentEl],
  ['riders, English', RIDER.contentEn],
  ['restaurants, Greek', RESTAURANT.contentEl],
  ['restaurants, English', RESTAURANT.contentEn],
  ['customers, Greek', CUSTOMER.contentEl],
  ['customers, English', CUSTOMER.contentEn],
] as const

// Every setting filled, so approvalRefusal only complains about the text itself.
const FILLED: NoticeMarkerValues = {
  periods: {
    customerDetailsRetentionMonths: 6,
    unusedQuoteRetentionDays: 7,
    caseTextRetentionMonths: 24,
    offerComparisonRetentionMonths: 24,
    recordsRetentionYears: 5,
    livePositionRetentionMinutes: 60,
    chatRetentionDays: 90,
    addressNoteRetentionDays: 182,
    savedCustomerRetentionMonths: 12,
    sosLocationRetentionDays: 30,
  },
  details: {
    privacyControllerName: 'Coop',
    privacyControllerAddress: 'Volos',
    privacyEmail: 'privacy@coop.gr',
    privacyPhone: '+302421012345',
  },
}

describe('the first notice drafts (spec 0078, AC-21, AC-26)', () => {
  test('there is a draft for each of the three audiences, in Greek and in English, each with text', () => {
    expect(Object.keys(FIRST_NOTICE_DRAFTS).sort()).toEqual(['CUSTOMER', 'RESTAURANT', 'RIDER'])
    for (const [, text] of ALL) expect(text.trim().length).toBeGreaterThan(500)
  })

  test('the Greek drafts are Greek and the English drafts are English', () => {
    for (const [name, text] of ALL) {
      const greek = (text.match(/[Α-Ωα-ωά-ώ]/g) ?? []).length
      const latin = (text.match(/[A-Za-z]/g) ?? []).length
      if (name.endsWith('Greek')) expect(greek).toBeGreaterThan(latin / 4)
      else expect(greek).toBe(0)
    }
  })

  describe.each(ALL)('%s', (_name, text) => {
    test('names every processor the spec lists', () => {
      for (const processor of ['Hetzner', 'OVH', 'Mailjet', 'HetrixTools', 'Healthchecks', 'GlitchTip', 'Google']) {
        expect(text).toContain(processor)
      }
    })

    test('does not name the services that are no longer used', () => {
      expect(text).not.toMatch(/Nominatim|OpenStreetMap/i)
    })

    test('says who the co-op is, through the markers, and how to reach it', () => {
      for (const marker of ['privacyControllerName', 'privacyControllerAddress', 'privacyEmail', 'privacyPhone']) {
        expect(text).toContain(`{{${marker}}}`)
      }
    })

    test('names the Data Protection Authority as the place to complain', () => {
      expect(text).toMatch(/Hellenic Data Protection Authority|Αρχή Προστασίας Δεδομένων/)
    })

    test('says backups keep erased data for about two more months, and the 5 year copy', () => {
      expect(text).toMatch(/5 (years|χρόνια)/)
      expect(text).toMatch(/two (more )?months|δύο μήνες/)
    })

    test('says the server logs may hold an internet address', () => {
      expect(text).toMatch(/internet address|διεύθυνση IP/)
    })

    test('uses only markers that exist, so it can be approved once the co-op details are filled in', () => {
      // The two languages of one notice are checked together, as approval does.
      expect(approvalRefusal(text, text, FILLED)).toBeNull()
    })
  })

  test('each audience pair can be approved as a whole', () => {
    for (const draft of Object.values(FIRST_NOTICE_DRAFTS)) {
      expect(approvalRefusal(draft.contentEl, draft.contentEn, FILLED)).toBeNull()
    }
  })

  describe('the restaurants notice names the portal cookies and browser storage', () => {
    test.each(['oc_partner_session', 'oc_lang', 'oc_chat_last_seen', 'oc_privacy_seen'])(
      '%s, in both languages',
      (key) => {
        expect(RESTAURANT.contentEl).toContain(key)
        expect(RESTAURANT.contentEn).toContain(key)
      }
    )

    test('says there is no tracking and no advertising (so no banner is needed)', () => {
      expect(RESTAURANT.contentEn).toMatch(/no advertising or visitor tracking/)
    })
  })

  describe('the riders notice has a part for riders who are also admins, naming the admin page keys', () => {
    test('has the part, in both languages', () => {
      expect(RIDER.contentEn).toContain('If you are also an admin')
      expect(RIDER.contentEl).toContain('Αν είστε και διαχειριστής')
    })

    // Spec 0078 verify: adminweb keeps persist:opencourier, oc_lang, sosAlertsEnabled and sosNotifiedIds, "which the
    // riders' notice covers". AC-26: "including each cookie and browser storage item".
    test.each(['persist:opencourier', 'oc_lang', 'sosAlertsEnabled', 'sosNotifiedIds'])(
      '%s, in both languages',
      (key) => {
        expect(RIDER.contentEl).toContain(key)
        expect(RIDER.contentEn).toContain(key)
      }
    )
  })

  describe('what the spec asks of the riders notice', () => {
    test('the location only while Online or on a job, and the SOS trail', () => {
      expect(RIDER.contentEn).toMatch(/only while you are Online/)
      expect(RIDER.contentEn).toContain('SOS')
      expect(RIDER.contentEn).toContain('{{livePositionRetentionMinutes}}')
    })

    test('that an offered rider receives the drop off address before accepting', () => {
      expect(RIDER.contentEn).toMatch(/customer's address before you accept/)
    })

    test('that past areas stay on the phone for up to two months', () => {
      expect(RIDER.contentEn).toMatch(/up to two months/)
    })

    test('what happens on leaving, and the navigation app', () => {
      expect(RIDER.contentEn).toContain('When you leave')
      expect(RIDER.contentEn).toMatch(/Hetzner/)
    })
  })

  describe('what the spec asks of the customers notice', () => {
    test('that the restaurant gave the co-op the details, that riders see the address, and place notes', () => {
      expect(CUSTOMER.contentEn).toMatch(/restaurant you ordered from gave us your details/)
      expect(CUSTOMER.contentEn).toMatch(/receives the address before accepting/)
      expect(CUSTOMER.contentEn).toMatch(/never about the person/)
    })

    test('the navigation app gets the point of the door', () => {
      expect(CUSTOMER.contentEn).toMatch(/navigation app/)
    })
  })

  describe('what the spec asks of the restaurants notice', () => {
    test('saved customers, and that the restaurant must tell its customers', () => {
      expect(RESTAURANT.contentEn).toContain('saved customers')
      expect(RESTAURANT.contentEn).toMatch(/Tell your customers/)
      expect(RESTAURANT.contentEl).toContain('{{savedCustomerRetentionMonths}}')
    })

    test("the messages sent to the restaurant's own system", () => {
      expect(RESTAURANT.contentEn).toMatch(/Messages to your own system/)
    })
  })
})
