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

  // Review of slice 4 (operator, 17 Dec): each notice states the legal ground, in both languages, as assumed in
  // questions-for-the-lawyer.md, questions 4 to 6. The lawyer checks them before approval.
  describe('the legal ground (GDPR Article 6) is stated in every draft', () => {
    test.each(ALL)('%s names Article 6 of the GDPR', (name, text) => {
      if (name.endsWith('Greek')) expect(text).toMatch(/άρθρο 6 του ΓΚΠΔ/)
      else expect(text).toMatch(/Article 6 of the GDPR/)
    })

    test.each(ALL)('%s names legitimate interest as one of the grounds', (name, text) => {
      // Contract, legal duty, legitimate interest: each draft names the ones its question assumed.
      const greek = name.endsWith('Greek')
      expect(text).toMatch(greek ? /έννομο συμφέρον/ : /legitimate interest/)
    })

    describe('riders (question 5): the agreement with the co-op, tax and labour law, legitimate interest, no consent', () => {
      test('Greek', () => {
        expect(RIDER.contentEl).toMatch(/συμφωνία σας με τον συνεταιρισμό/)
        expect(RIDER.contentEl).toMatch(/φορολογική και την εργατική νομοθεσία/)
        expect(RIDER.contentEl).toMatch(/έννομο συμφέρον/)
        expect(RIDER.contentEl).toMatch(/Δεν σας ζητάμε συγκατάθεση/)
      })
      test('English', () => {
        expect(RIDER.contentEn).toMatch(/your agreement with the cooperative/)
        expect(RIDER.contentEn).toMatch(/tax and labour law/)
        expect(RIDER.contentEn).toMatch(/legitimate interest/)
        expect(RIDER.contentEn).toMatch(/do not ask for your consent/)
      })
    })

    describe('riders (question 6): the SOS position is sent to protect life and safety', () => {
      test('Greek', () => expect(RIDER.contentEl).toMatch(/SOS.*η ζωή και η ασφάλει/))
      test('English', () => expect(RIDER.contentEn).toMatch(/SOS.*protect your life and safety/))
    })

    describe('customers (question 4): carrying out the delivery asked for, then legitimate interest', () => {
      test('Greek', () => {
        expect(CUSTOMER.contentEl).toMatch(/να εκτελέσουμε τη διανομή που ζητήσατε/)
        expect(CUSTOMER.contentEl).toMatch(/έννομο συμφέρον/)
        expect(CUSTOMER.contentEl).toMatch(/αμοιβές των διανομέων/)
      })
      test('English', () => {
        expect(CUSTOMER.contentEn).toMatch(/carry out the delivery you asked for/)
        expect(CUSTOMER.contentEn).toMatch(/legitimate interest/)
        expect(CUSTOMER.contentEn).toMatch(/riders' pay/)
      })
    })

    describe('restaurants: the agreement, tax law, legitimate interest', () => {
      test('Greek', () => {
        expect(RESTAURANT.contentEl).toMatch(/η συμφωνία μας μαζί σας/)
        expect(RESTAURANT.contentEl).toMatch(/φορολογική νομοθεσία/)
        expect(RESTAURANT.contentEl).toMatch(/έννομο συμφέρον/)
      })
      test('English', () => {
        expect(RESTAURANT.contentEn).toMatch(/our agreement with you/)
        expect(RESTAURANT.contentEn).toMatch(/tax law/)
        expect(RESTAURANT.contentEn).toMatch(/legitimate interest/)
      })
    })
  })

  describe("the customers' notice, after the review", () => {
    test("names the restaurant's own order system among those who see the details, in both languages", () => {
      expect(CUSTOMER.contentEn).toMatch(/The restaurant's own order system/)
      expect(CUSTOMER.contentEl).toMatch(/Το σύστημα παραγγελιών του καταστήματος/)
    })

    test("no longer says the co-op delivers in Volos: the town is the instance's fact, not the notice's", () => {
      expect(CUSTOMER.contentEn).not.toMatch(/Volos/)
      expect(CUSTOMER.contentEl).not.toMatch(/Βόλο|Βόλου|Βόλος/)
    })
  })

  describe('the restaurants notice no longer says how long the portal session lasts in hours', () => {
    test.each([
      ['Greek', RESTAURANT.contentEl],
      ['English', RESTAURANT.contentEn],
    ])('%s: no "1 hour" / "1 ώρα" for oc_partner_session', (_name, text) => {
      const line = text.split('\n').find((l) => l.includes('oc_partner_session')) ?? ''
      expect(line).not.toMatch(/\b\d+\s*(hours?|ώρ)/i)
      expect(line).not.toMatch(/ώρα|hour/i)
    })

    test('it says until sign out or until the sign in expires, in both languages', () => {
      const el = RESTAURANT.contentEl.split('\n').find((l) => l.includes('oc_partner_session')) ?? ''
      const en = RESTAURANT.contentEn.split('\n').find((l) => l.includes('oc_partner_session')) ?? ''
      expect(el).toMatch(/αποσυνδεθείτε ή να λήξει η σύνδεσή σας/)
      expect(en).toMatch(/until you sign out, or until your sign in expires/)
    })

    test('the riders notice makes no claim of that kind either', () => {
      for (const text of [RIDER.contentEl, RIDER.contentEn, CUSTOMER.contentEl, CUSTOMER.contentEn]) {
        expect(text).not.toMatch(/oc_partner_session[^\n]*\b1 (hour|ώρα)/)
      }
    })
  })
})
