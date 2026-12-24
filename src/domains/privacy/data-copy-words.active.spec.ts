import {
  EnumComplaintCategory,
  EnumComplaintFinding,
  EnumCourierAccountChangeKind,
  EnumCourierDeliverySetting,
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumPartnerAvailabilityAction,
  EnumPartnerChargeReason,
  EnumRemovalRequestStatus,
  EnumReviewRequestStatus,
  EnumSettingDeliverySpeed,
  EnumSettingVehicleType,
  EnumShiftBookingStatus,
  EnumSosOutcome,
  EnumSplitRequestStatus,
  EnumUserRole,
} from '@prisma/types'
import PDFDocument from 'pdfkit'
import { COPY_LABELS, CopyLanguage, CopyRow, CopySectionKey } from './data-copy'
import { dataCopyPdf } from './data-copy-pdf'

// Row 388: the PDF of a person's data copy reads fully in the language picked. The words are read as they are written
// onto the page, as in data-copy-pdf.active.spec.ts.

type Pair = [el: string, en: string]

let written: string[]

beforeEach(() => {
  written = []
  const original = PDFDocument.prototype.text
  jest.spyOn(PDFDocument.prototype, 'text').mockImplementation(function (this: PDFKit.PDFDocument, ...args: unknown[]) {
    if (typeof args[0] === 'string') written.push(args[0])
    return (original as (...a: unknown[]) => PDFKit.PDFDocument).apply(this, args)
  })
})

afterEach(() => jest.restoreAllMocks())

// The paragraph printed for one row of one section.
async function line(key: CopySectionKey, row: CopyRow, language: CopyLanguage): Promise<string> {
  written = []
  await dataCopyPdf(
    { subjectKind: 'CUSTOMER', sections: [{ key, rows: [row] }] },
    language,
    'Co-op',
    new Date('2026-12-19T08:00:00Z')
  )
  return written[written.indexOf(COPY_LABELS[language].sections[key]) + 1] ?? ''
}

const printed = (field: string, text: string, language: CopyLanguage) =>
  `${COPY_LABELS[language].fields[field]}: ${text}`

// Every value of each enum and the two words the plan gives it. `Record<Enum, Pair>` refuses a missing value.
const COURIER: Record<EnumCourierStatus, Pair> = {
  ONLINE: ['Σε σύνδεση', 'Online'],
  OFFLINE: ['Εκτός σύνδεσης', 'Offline'],
  LAST_CALL: ['Τελευταία παραγγελία', 'Last call'],
}
const CAUSE: Record<EnumCourierStatusChangeCause, Pair> = {
  RIDER: ['από εσάς', 'by you'],
  ADMIN: ['από διαχειριστή', 'by an admin'],
  CUT_OFF: ['όταν άλλαξε ο κωδικός πρόσβασής σας', 'when your password changed'],
  LAST_CALL_ACCEPTED: ['όταν αποδεχτήκατε την τελευταία σας παραγγελία', 'when you accepted your last job'],
  SYSTEM_START: ['όταν ξεκίνησε η καταγραφή', 'when recording began'],
  DEACTIVATED: ['όταν απενεργοποιήθηκε ο λογαριασμός σας', 'when your account was deactivated'],
}
const SHIFT: Record<EnumShiftBookingStatus, Pair> = {
  BOOKED: ['Κρατημένη', 'Booked'],
  DROPPED: ['Αποδεσμεύτηκε', 'Dropped'],
  SWAPPED_AWAY: ['Την πήρε άλλος διανομέας', 'Another rider took it'],
}
const CATEGORY: Record<EnumComplaintCategory, Pair> = {
  LONG_WAIT: ['Μεγάλη αναμονή', 'Long wait'],
  FOOD_NOT_READY: ['Το φαγητό δεν ήταν έτοιμο', 'Food not ready'],
  UNSAFE_PACKAGING: ['Μη ασφαλής συσκευασία', 'Unsafe packaging'],
  RUDE_STAFF: ['Αγενές προσωπικό', 'Rude staff'],
  ABUSE_OR_THREAT: ['Προσβολή ή απειλή', 'Abuse or a threat'],
  UNSAFE_ADDRESS: ['Μη ασφαλής διεύθυνση', 'Unsafe address'],
  NOT_ANSWERING: ['Δεν απαντά', 'Not answering'],
  LATE: ['Καθυστέρηση', 'Late'],
  RUDE: ['Αγένεια', 'Rude'],
  FOOD_DAMAGED: ['Χαλασμένο φαγητό', 'Food damaged'],
  OTHER: ['Κάτι άλλο', 'Something else'],
}
const FINDING: Record<EnumComplaintFinding, Pair> = {
  NO_FAULT: ['Χωρίς υπαιτιότητα', 'No fault'],
  UPHELD: ['Βάσιμη', 'Upheld'],
  UNCLEAR: ['Αδιευκρίνιστη', 'Unclear'],
}
const REVIEW: Record<EnumReviewRequestStatus, Pair> = {
  OPEN: ['Ανοιχτό', 'Open'],
  ANSWERED: ['Απαντήθηκε', 'Answered'],
  WITHDRAWN: ['Αποσύρθηκε', 'Withdrawn'],
}
const REMOVAL: Record<EnumRemovalRequestStatus, Pair> = {
  OPEN: ['Περιμένει τον συντονισμό', 'Waiting for dispatch'],
  APPROVED: ['Εγκρίθηκε', 'Approved'],
  DECLINED: ['Απορρίφθηκε', 'Declined'],
  WITHDRAWN: ['Αποσύρθηκε', 'Withdrawn'],
  CLOSED: [
    'Έκλεισε: η παραγγελία τελείωσε ή άλλαξε διανομέα πριν από την απάντηση',
    'Closed: the order ended or changed rider before an answer',
  ],
}
const SPLIT: Record<EnumSplitRequestStatus, Pair> = {
  OPEN: ['Περιμένει τον συντονισμό', 'Waiting for dispatch'],
  CONFIRMED: ['Ο συντονισμός διαχώρισε την παραγγελία', 'Dispatch split the order'],
  REFUSED: ['Ο συντονισμός λέει ότι χωράει', 'Dispatch says it fits'],
  LEFT: ['Αφήσατε την παραγγελία', 'You left this order'],
  VOID: ['Έκλεισε χωρίς απάντηση', 'Closed without an answer'],
}
const SOS: Record<EnumSosOutcome, Pair> = {
  RIDER_SAFE: ['Ασφαλής', 'Safe'],
  HELP_ARRIVED: ['Έφτασε βοήθεια', 'Help arrived'],
  FALSE_ALARM: ['Ψευδής συναγερμός', 'False alarm'],
  OTHER: ['Άλλο', 'Other'],
}
const ACCOUNT: Record<EnumCourierAccountChangeKind, Pair> = {
  DEACTIVATED: ['Απενεργοποιήθηκε', 'Deactivated'],
  REACTIVATED: ['Επανενεργοποιήθηκε', 'Reactivated'],
  FIELD_EDITED: ['Αλλαγή στοιχείου', 'Detail changed'],
  PASSWORD_CHANGED: ['Αλλαγή κωδικού πρόσβασης', 'Password changed'],
  STATEMENT_DOWNLOADED: ['Λήψη μηνιαίας εκκαθάρισης', 'Statement downloaded'],
}
const VEHICLE: Record<EnumSettingVehicleType, Pair> = {
  BICYCLE: ['Ποδήλατο', 'Bicycle'],
  MOTORCYCLE: ['Μοτοσικλέτα', 'Motorcycle'],
  CAR: ['Αυτοκίνητο', 'Car'],
  SCOOTER: ['Σκούτερ', 'Scooter'],
  ON_FOOT: ['Με τα πόδια', 'On foot'],
}
const SPEED: Record<EnumSettingDeliverySpeed, Pair> = {
  REGULAR: ['Κανονική', 'Normal'],
  RUSH: ['Επείγουσα', 'Rushed'],
}
const AVAILABILITY: Record<EnumPartnerAvailabilityAction, Pair> = {
  BUSY_ON: ['Λειτουργία φόρτου ενεργή', 'Busy mode on'],
  BUSY_OFF: ['Λειτουργία φόρτου ανενεργή', 'Busy mode off'],
  PAUSED: ['Σε παύση', 'Paused'],
  RESUMED: ['Συνέχισε', 'Resumed'],
  DISABLED: ['Απενεργοποιήθηκε', 'Disabled'],
  ENABLED: ['Ενεργοποιήθηκε', 'Enabled'],
}
const ROLE: Record<EnumUserRole, Pair> = {
  ADMIN: ['Διαχειριστής', 'Admin'],
  DISPATCHER: ['Συντονιστής', 'Dispatcher'],
  PARTNER: ['Κατάστημα', 'Restaurant'],
  COURIER: ['Διανομέας', 'Rider'],
}
const CHARGE: Record<EnumPartnerChargeReason, Pair> = {
  CANCELLATION: [
    'Ακύρωση αφού διανομέας είχε αποδεχτεί την παραγγελία',
    'Cancellation after a rider had accepted the order',
  ],
  WAITING: ['Αναμονή διανομέα', 'Rider waiting'],
  REMOVAL: ['Απομάκρυνση διανομέα από την παραγγελία', 'Rider removed from the order'],
  SPLIT_LEG: [
    'Επιπλέον διανομέας: η παραγγελία δεν χωρούσε στο μέγεθος που δηλώθηκε',
    'Extra rider: the order did not fit the size declared',
  ],
}

const FIELDS: [CopySectionKey, string, Record<string, Pair>][] = [
  ['profile', 'status', COURIER],
  ['statusChanges', 'from', COURIER],
  ['statusChanges', 'to', COURIER],
  ['statusChanges', 'cause', CAUSE],
  ['shifts', 'status', SHIFT],
  ['complaints', 'category', CATEGORY],
  ['complaints', 'finding', FINDING],
  ['complaintsAboutThem', 'category', CATEGORY],
  ['complaintsAboutThem', 'finding', FINDING],
  ['complaintsFiled', 'category', CATEGORY],
  ['complaintsFiled', 'finding', FINDING],
  ['reviewRequests', 'status', REVIEW],
  ['removalRequests', 'status', REMOVAL],
  ['splitRequests', 'status', SPLIT],
  ['sos', 'outcome', SOS],
  ['accountChanges', 'kind', ACCOUNT],
  ['settings', 'vehicleType', VEHICLE],
  ['settings', 'deliverySpeed', SPEED],
  ['availability', 'action', AVAILABILITY],
  ['availability', 'by', ROLE],
  ['charges', 'reason', CHARGE],
  ['profile', 'language', { el: ['Ελληνικά', 'Greek'], en: ['Αγγλικά', 'English'] }],
  [
    'offerReasons',
    'kind',
    {
      SINGLE: ['Μία παραγγελία', 'One order'],
      STACK: ['Δύο παραγγελίες μαζί', 'Two orders together'],
      ADD_ON: ['Άλλη μία παραγγελία στη διαδρομή', 'One more order on the way'],
    },
  ],
  [
    'offerReasons',
    'strategy',
    {
      FAIRNESS: ['Δικαιοσύνη (βάρη του συνεταιρισμού)', 'Fairness (co-op weights)'],
      NEAREST_COURIER: ['Πλησιέστερος ελεύθερος διανομέας', 'Nearest free rider'],
      COURIER_SENIORITY: ['Αρχαιότερος διανομέας', 'Most senior rider'],
      STATIC: ['Διανομέας δοκιμών', 'Fixed test rider'],
      ADMIN: ['Επιλογή του συντονισμού', 'Chosen by dispatch'],
    },
  ],
  [
    'accountChanges',
    'field',
    {
      firstName: ['Όνομα', 'First name'],
      lastName: ['Επώνυμο', 'Last name'],
      phoneNumber: ['Τηλέφωνο', 'Phone'],
      email: ['Email σύνδεσης', 'Login email'],
      emergencyContactName: ['Επαφή έκτακτης ανάγκης', 'Emergency contact'],
      emergencyContactPhone: ['Τηλέφωνο έκτακτης ανάγκης', 'Emergency phone'],
      deliverySetting: ['Προτάσεις', 'Offers'],
      statement: ['Μηνιαία εκκαθάριση', 'Monthly statement'],
    },
  ],
]

describe('every code in words', () => {
  test.each(FIELDS)('%s.%s', async (key, field, words) => {
    for (const [code, [greek, english]] of Object.entries(words)) {
      expect(await line(key, { [field]: code }, 'el')).toBe(printed(field, greek, 'el'))
      expect(await line(key, { [field]: code }, 'en')).toBe(printed(field, english, 'en'))
    }
  })

  test('the tables above hold every value of each enum', () => {
    expect(Object.keys(CAUSE).sort()).toEqual(Object.values(EnumCourierStatusChangeCause).sort())
    expect(Object.keys(CATEGORY).sort()).toEqual(Object.values(EnumComplaintCategory).sort())
    expect(Object.keys(CHARGE).sort()).toEqual(Object.values(EnumPartnerChargeReason).sort())
  })

  test.each(['el', 'en'] as const)('a code with no word reads as itself (%s)', async (language) => {
    for (const [key, field] of FIELDS) {
      expect(await line(key, { [field]: 'A_NEW_CODE' }, language)).toBe(printed(field, 'A_NEW_CODE', language))
    }
  })

  // The words are picked by section and field, so a person's own text is never reworded.
  test.each([
    ['complaints', 'text'],
    ['complaints', 'outcome'],
    ['availability', 'reason'],
    ['accountChanges', 'reason'],
    ['addressNoteFlags', 'reason'],
  ] as [CopySectionKey, string][])('%s.%s is printed as written', async (key, field) => {
    for (const own of ['OTHER', '2026-11', '2026-11-01', '["HOT"]', 'MANUAL']) {
      expect(await line(key, { [field]: own }, 'el')).toBe(printed(field, own, 'el'))
    }
  })
})

describe('dates and months', () => {
  test('a shift day is DD/MM/YYYY and a bill names its month', async () => {
    for (const language of ['el', 'en'] as const) {
      expect(await line('shifts', { date: '2026-12-24' }, language)).toBe(printed('date', '24/12/2026', language))
    }
    expect(await line('bills', { month: '2026-11' }, 'el')).toBe(printed('month', 'Νοέμβριος 2026', 'el'))
    expect(await line('bills', { month: '2026-11' }, 'en')).toBe(printed('month', 'November 2026', 'en'))
  })

  test('monthly totals stay in date order across a new year', async () => {
    const delivery = (iso: string) => ({
      date: new Date(iso),
      accepted: new Date(iso),
      status: 'DROPPED_OFF',
      total: 1,
    })
    written = []
    await dataCopyPdf(
      {
        subjectKind: 'RIDER',
        sections: [{ key: 'deliveries', rows: [delivery('2027-01-10T10:00:00Z'), delivery('2026-12-10T10:00:00Z')] }],
      },
      'en',
      'Co-op',
      new Date('2027-02-01T08:00:00Z')
    )
    const months = written.filter((one) => one.startsWith('Month:')).map((one) => one.split(' · ')[0])
    expect(months).toEqual(['Month: December 2026', 'Month: January 2027'])
  })
})

describe('lists and figures kept as JSON', () => {
  // An empty list, an empty object (weights, goals) and the null of an unanswered split.
  test.each([
    ['sos', 'points', '[]'],
    ['settings', 'preferredAreas', '[]'],
    ['settings', 'deliveryPreferences', '[]'],
    ['settings', 'foodPreferences', '[]'],
    ['settings', 'earningGoals', '{}'],
    ['splitRequests', 'finalLegs', 'null'],
    ['splitRequests', 'proposedLegs', '[]'],
    ['offerReasons', 'weights', '{}'],
  ] as [CopySectionKey, string, string][])('%s.%s holding %s prints no line', async (key, field, nothing) => {
    for (const language of ['el', 'en'] as const) expect(await line(key, { [field]: nothing }, language)).toBe('')
  })

  test('a zero count of positions still prints', async () => {
    expect(await line('sos', { pointsHeld: 0, points: '[]' }, 'en')).toBe(printed('pointsHeld', '0', 'en'))
  })

  test('SOS positions read as Athens date and time, coordinates and metres, in the order stored', async () => {
    const points = JSON.stringify([
      ['2026-11-11T10:01:00.000Z', 39.361, 22.941, 6.5],
      // 23:30 UTC is the next day in Athens; no accuracy, so no bracket.
      ['2026-11-11T23:30:00.000Z', 39.365, 22.945, null],
    ])
    expect(await line('sos', { points }, 'en')).toBe(
      printed('points', '11/11/2026 12:01:00, 39.361, 22.941 (±6.5 m) | 12/11/2026 01:30:00, 39.365, 22.945', 'en')
    )
    expect(await line('sos', { points }, 'el')).toBe(
      printed('points', '11/11/2026 12:01:00, 39.361, 22.941 (±6,5 μ.) | 12/11/2026 01:30:00, 39.365, 22.945', 'el')
    )
  })

  test('split legs read as box sizes', async () => {
    const finalLegs = JSON.stringify([{ boxSize: 'LARGE' }, { boxSize: 'SMALL' }, { boxSize: 'MEDIUM' }])
    expect(await line('splitRequests', { finalLegs }, 'el')).toBe(printed('finalLegs', 'Μεγάλο, Μικρό, Μεσαίο', 'el'))
    expect(await line('splitRequests', { finalLegs }, 'en')).toBe(printed('finalLegs', 'Large, Small, Medium', 'en'))
  })

  test.each(['2', '"LARGE"', '{"a":1}', '[1,2]', 'not json'])(
    'a stored value of another shape (%s) prints as it came',
    async (stored) => {
      expect(await line('splitRequests', { proposedLegs: stored }, 'en')).toBe(printed('proposedLegs', stored, 'en'))
    }
  )

  test('offer weights and figures are worded, money as money and yes or no as words', async () => {
    const row = {
      weights: JSON.stringify({ roadTime: 50, earnings: 30, waiting: 20, shift: 5 }),
      values: JSON.stringify({
        roadSeconds: 480,
        roadEstimated: false,
        centsPerHour: 940,
        earningsAssumed: true,
        earningsEqual: false,
        waitingSeconds: 1320,
        straightMetres: 1200,
        onShift: true,
        memberSince: '2025-03-04T22:30:00.000Z',
        extraKm: 1.4,
        extraMinutes: 4,
        carryingFood: true,
      }),
    }
    const greek = await line('offerReasons', row, 'el')
    const english = await line('offerReasons', row, 'en')

    for (const part of [
      'χρόνος διαδρομής: 50, αποδοχές: 30, αναμονή: 20, η κλεισμένη βάρδιά σας: 5',
      'χρόνος διαδρομής (δευτερόλεπτα): 480',
      'ο χρόνος διαδρομής είναι εκτίμηση: όχι',
      'αποδοχές ανά ώρα: 9,40 €',
      'μέτρησε ο μέσος όρος του συνεταιρισμού: ναι',
      'οι αποδοχές μέτρησαν το ίδιο για όλους: όχι',
      'αναμονή (δευτερόλεπτα): 1320',
      'ευθεία απόσταση (μέτρα): 1200',
      'σε κλεισμένη βάρδια: ναι',
      // 22:30 UTC is already 5 March in Athens.
      'μέλος από: 05/03/2025',
      'επιπλέον χλμ: 1,4',
      'επιπλέον λεπτά: 4',
      'μεταφέρατε φαγητό: ναι',
    ]) {
      expect(greek).toContain(part)
    }
    for (const part of [
      'road time: 50, earnings: 30, waiting: 20, your booked shift: 5',
      'earnings per hour: €9.40',
      'road time is an estimate: no',
      'member since: 05/03/2025',
      'extra km: 1.4',
      'you were carrying food: yes',
    ]) {
      expect(english).toContain(part)
    }
    for (const page of [greek, english]) expect(page).not.toMatch(/[{}[\]"]|roadSeconds|centsPerHour|true|false/)
  })

  test('preferred areas stay as the rider wrote them; preferences and goals are worded', async () => {
    const row = {
      preferredAreas: JSON.stringify(['Κέντρο', 'hot', 'OTHER']),
      deliveryPreferences: JSON.stringify(['SMALL_ORDERS', 'MEDIUM_ORDERS', 'LARGE_ORDERS', 'FRAGILE']),
      foodPreferences: JSON.stringify(['HOT', 'cold']),
      earningGoals: JSON.stringify({ daily: 40, weekly: 200 }),
    }
    const greek = await line('settings', row, 'el')
    expect(greek).toContain(printed('preferredAreas', 'Κέντρο, hot, OTHER', 'el'))
    expect(greek).toContain(
      printed('deliveryPreferences', 'Μικρές παραγγελίες, Μεσαίες παραγγελίες, Μεγάλες παραγγελίες, Εύθραυστο', 'el')
    )
    expect(greek).toContain(printed('foodPreferences', 'Ζεστό, Κρύο', 'el'))
    expect(greek).toContain(printed('earningGoals', 'ανά ημέρα: 40, ανά εβδομάδα: 200', 'el'))

    const english = await line('settings', row, 'en')
    expect(english).toContain(printed('foodPreferences', 'Hot, Cold', 'en'))
    expect(english).toContain(printed('earningGoals', 'per day: 40, per week: 200', 'en'))
  })
})

describe('a change to the account', () => {
  const settings: Record<EnumCourierDeliverySetting, Pair> = {
    AUTO_ACCEPT: ['Αυτόματη αποδοχή', 'Auto accept'],
    AUTO_REJECT: ['Αυτόματη απόρριψη', 'Auto reject'],
    MANUAL: ['Χειροκίνητα', 'Manual'],
    NONE: ['Δεν έχει οριστεί', 'Not set'],
  }

  test('both values of the offers setting are worded', async () => {
    for (const [code, [greek, english]] of Object.entries(settings)) {
      const row = { field: 'deliverySetting', from: code, to: code }
      expect(await line('accountChanges', row, 'el')).toContain(
        `${printed('from', greek, 'el')} · ${printed('to', greek, 'el')}`
      )
      expect(await line('accountChanges', row, 'en')).toContain(
        `${printed('from', english, 'en')} · ${printed('to', english, 'en')}`
      )
    }
  })

  test('a statement download names its month', async () => {
    const row = { kind: 'STATEMENT_DOWNLOADED', field: 'statement', to: '2026-10 PDF' }
    expect(await line('accountChanges', row, 'el')).toContain(printed('to', 'Οκτώβριος 2026 PDF', 'el'))
    expect(await line('accountChanges', row, 'en')).toContain(printed('to', 'October 2026 PDF', 'en'))
  })

  test("a first name that happens to be a code, or a month, is the person's own", async () => {
    for (const own of ['MANUAL', '2026-10']) {
      const row = { kind: 'FIELD_EDITED', field: 'firstName', from: own, to: own }
      expect(await line('accountChanges', row, 'el')).toContain(
        `${printed('from', own, 'el')} · ${printed('to', own, 'el')}`
      )
    }
  })
})

describe("a removal request's reason", () => {
  const row = { reason: 'Flat tyre', reasonEl: 'Σκασμένο λάστιχο' }

  test('is printed once, in the language picked', async () => {
    expect(await line('removalRequests', row, 'el')).toBe(printed('reason', 'Σκασμένο λάστιχο', 'el'))
    expect(await line('removalRequests', row, 'en')).toBe(printed('reason', 'Flat tyre', 'en'))
  })

  test.each([null, ''])('falls back to English when the Greek one is %p', async (reasonEl) => {
    expect(await line('removalRequests', { ...row, reasonEl }, 'el')).toBe(printed('reason', 'Flat tyre', 'el'))
  })
})
