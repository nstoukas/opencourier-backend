import {
  EnumComplaintCategory,
  EnumComplaintFinding,
  EnumCourierAccountChangeKind,
  EnumCourierDeliverySetting,
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumDevicePlatform,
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
import type { OfferReasonKind, OfferReasonStrategy } from 'src/domains/matching/offer-reason'
import type { CopyLanguage, CopySectionKey } from './data-copy'

// Row 388: the words for the codes a data copy's PDF prints. Here and not in src/localization, whose texts the apps
// copy word for word. The reader is the person themself, so a rider reads the rider app's words ("you").

type Word = Record<CopyLanguage, string>
export type Words = Record<string, Word>

// `Record<EnumX, Word>` needs a word for every value of the enum, so TypeScript refuses the file when one is missing.
const COURIER_STATUS: Record<EnumCourierStatus, Word> = {
  ONLINE: { el: 'Σε σύνδεση', en: 'Online' },
  OFFLINE: { el: 'Εκτός σύνδεσης', en: 'Offline' },
  LAST_CALL: { el: 'Τελευταία παραγγελία', en: 'Last call' },
}

const PLATFORM: Record<EnumDevicePlatform, Word> = {
  ANDROID: { el: 'Android', en: 'Android' },
  IOS: { el: 'iPhone', en: 'iPhone' },
}

const LANGUAGE: Words = {
  el: { el: 'Ελληνικά', en: 'Greek' },
  en: { el: 'Αγγλικά', en: 'English' },
}

const STATUS_CAUSE: Record<EnumCourierStatusChangeCause, Word> = {
  RIDER: { el: 'από εσάς', en: 'by you' },
  ADMIN: { el: 'από διαχειριστή', en: 'by an admin' },
  CUT_OFF: { el: 'όταν άλλαξε ο κωδικός πρόσβασής σας', en: 'when your password changed' },
  LAST_CALL_ACCEPTED: {
    el: 'όταν αποδεχτήκατε την τελευταία σας παραγγελία',
    en: 'when you accepted your last job',
  },
  SYSTEM_START: { el: 'όταν ξεκίνησε η καταγραφή', en: 'when recording began' },
  DEACTIVATED: { el: 'όταν απενεργοποιήθηκε ο λογαριασμός σας', en: 'when your account was deactivated' },
}

// Impersonal on purpose: a deactivated account drops its shifts too.
const SHIFT_STATUS: Record<EnumShiftBookingStatus, Word> = {
  BOOKED: { el: 'Κρατημένη', en: 'Booked' },
  DROPPED: { el: 'Αποδεσμεύτηκε', en: 'Dropped' },
  SWAPPED_AWAY: { el: 'Την πήρε άλλος διανομέας', en: 'Another rider took it' },
}

const OFFER_KIND: Record<OfferReasonKind, Word> = {
  SINGLE: { el: 'Μία παραγγελία', en: 'One order' },
  STACK: { el: 'Δύο παραγγελίες μαζί', en: 'Two orders together' },
  ADD_ON: { el: 'Άλλη μία παραγγελία στη διαδρομή', en: 'One more order on the way' },
}

const STRATEGY: Record<OfferReasonStrategy, Word> = {
  FAIRNESS: { el: 'Δικαιοσύνη (βάρη του συνεταιρισμού)', en: 'Fairness (co-op weights)' },
  NEAREST_COURIER: { el: 'Πλησιέστερος ελεύθερος διανομέας', en: 'Nearest free rider' },
  COURIER_SENIORITY: { el: 'Αρχαιότερος διανομέας', en: 'Most senior rider' },
  STATIC: { el: 'Διανομέας δοκιμών', en: 'Fixed test rider' },
  ADMIN: { el: 'Επιλογή του συντονισμού', en: 'Chosen by dispatch' },
}

const COMPLAINT_CATEGORY: Record<EnumComplaintCategory, Word> = {
  LONG_WAIT: { el: 'Μεγάλη αναμονή', en: 'Long wait' },
  FOOD_NOT_READY: { el: 'Το φαγητό δεν ήταν έτοιμο', en: 'Food not ready' },
  UNSAFE_PACKAGING: { el: 'Μη ασφαλής συσκευασία', en: 'Unsafe packaging' },
  RUDE_STAFF: { el: 'Αγενές προσωπικό', en: 'Rude staff' },
  ABUSE_OR_THREAT: { el: 'Προσβολή ή απειλή', en: 'Abuse or a threat' },
  UNSAFE_ADDRESS: { el: 'Μη ασφαλής διεύθυνση', en: 'Unsafe address' },
  NOT_ANSWERING: { el: 'Δεν απαντά', en: 'Not answering' },
  LATE: { el: 'Καθυστέρηση', en: 'Late' },
  RUDE: { el: 'Αγένεια', en: 'Rude' },
  FOOD_DAMAGED: { el: 'Χαλασμένο φαγητό', en: 'Food damaged' },
  OTHER: { el: 'Κάτι άλλο', en: 'Something else' },
}

const COMPLAINT_FINDING: Record<EnumComplaintFinding, Word> = {
  NO_FAULT: { el: 'Χωρίς υπαιτιότητα', en: 'No fault' },
  UPHELD: { el: 'Βάσιμη', en: 'Upheld' },
  UNCLEAR: { el: 'Αδιευκρίνιστη', en: 'Unclear' },
}

const REVIEW_STATUS: Record<EnumReviewRequestStatus, Word> = {
  OPEN: { el: 'Ανοιχτό', en: 'Open' },
  ANSWERED: { el: 'Απαντήθηκε', en: 'Answered' },
  WITHDRAWN: { el: 'Αποσύρθηκε', en: 'Withdrawn' },
}

const REMOVAL_STATUS: Record<EnumRemovalRequestStatus, Word> = {
  OPEN: { el: 'Περιμένει τον συντονισμό', en: 'Waiting for dispatch' },
  APPROVED: { el: 'Εγκρίθηκε', en: 'Approved' },
  DECLINED: { el: 'Απορρίφθηκε', en: 'Declined' },
  WITHDRAWN: { el: 'Αποσύρθηκε', en: 'Withdrawn' },
  CLOSED: {
    el: 'Έκλεισε: η παραγγελία τελείωσε ή άλλαξε διανομέα πριν από την απάντηση',
    en: 'Closed: the order ended or changed rider before an answer',
  },
}

const SPLIT_STATUS: Record<EnumSplitRequestStatus, Word> = {
  OPEN: { el: 'Περιμένει τον συντονισμό', en: 'Waiting for dispatch' },
  CONFIRMED: { el: 'Ο συντονισμός διαχώρισε την παραγγελία', en: 'Dispatch split the order' },
  REFUSED: { el: 'Ο συντονισμός λέει ότι χωράει', en: 'Dispatch says it fits' },
  LEFT: { el: 'Αφήσατε την παραγγελία', en: 'You left this order' },
  VOID: { el: 'Έκλεισε χωρίς απάντηση', en: 'Closed without an answer' },
}

const SOS_OUTCOME: Record<EnumSosOutcome, Word> = {
  RIDER_SAFE: { el: 'Ασφαλής', en: 'Safe' },
  HELP_ARRIVED: { el: 'Έφτασε βοήθεια', en: 'Help arrived' },
  FALSE_ALARM: { el: 'Ψευδής συναγερμός', en: 'False alarm' },
  OTHER: { el: 'Άλλο', en: 'Other' },
}

const ACCOUNT_KIND: Record<EnumCourierAccountChangeKind, Word> = {
  DEACTIVATED: { el: 'Απενεργοποιήθηκε', en: 'Deactivated' },
  REACTIVATED: { el: 'Επανενεργοποιήθηκε', en: 'Reactivated' },
  FIELD_EDITED: { el: 'Αλλαγή στοιχείου', en: 'Detail changed' },
  PASSWORD_CHANGED: { el: 'Αλλαγή κωδικού πρόσβασης', en: 'Password changed' },
  STATEMENT_DOWNLOADED: { el: 'Λήψη μηνιαίας εκκαθάρισης', en: 'Statement downloaded' },
}

// The column is plain text; these are the names the server writes in it.
const ACCOUNT_FIELD: Words = {
  firstName: { el: 'Όνομα', en: 'First name' },
  lastName: { el: 'Επώνυμο', en: 'Last name' },
  phoneNumber: { el: 'Τηλέφωνο', en: 'Phone' },
  email: { el: 'Email σύνδεσης', en: 'Login email' },
  emergencyContactName: { el: 'Επαφή έκτακτης ανάγκης', en: 'Emergency contact' },
  emergencyContactPhone: { el: 'Τηλέφωνο έκτακτης ανάγκης', en: 'Emergency phone' },
  deliverySetting: { el: 'Προτάσεις', en: 'Offers' },
  statement: { el: 'Μηνιαία εκκαθάριση', en: 'Monthly statement' },
}

const VEHICLE: Record<EnumSettingVehicleType, Word> = {
  BICYCLE: { el: 'Ποδήλατο', en: 'Bicycle' },
  MOTORCYCLE: { el: 'Μοτοσικλέτα', en: 'Motorcycle' },
  CAR: { el: 'Αυτοκίνητο', en: 'Car' },
  SCOOTER: { el: 'Σκούτερ', en: 'Scooter' },
  ON_FOOT: { el: 'Με τα πόδια', en: 'On foot' },
}

const SPEED: Record<EnumSettingDeliverySpeed, Word> = {
  REGULAR: { el: 'Κανονική', en: 'Normal' },
  RUSH: { el: 'Επείγουσα', en: 'Rushed' },
}

const AVAILABILITY_ACTION: Record<EnumPartnerAvailabilityAction, Word> = {
  BUSY_ON: { el: 'Λειτουργία φόρτου ενεργή', en: 'Busy mode on' },
  BUSY_OFF: { el: 'Λειτουργία φόρτου ανενεργή', en: 'Busy mode off' },
  PAUSED: { el: 'Σε παύση', en: 'Paused' },
  RESUMED: { el: 'Συνέχισε', en: 'Resumed' },
  DISABLED: { el: 'Απενεργοποιήθηκε', en: 'Disabled' },
  ENABLED: { el: 'Ενεργοποιήθηκε', en: 'Enabled' },
}

const ACTOR_ROLE: Record<EnumUserRole, Word> = {
  ADMIN: { el: 'Διαχειριστής', en: 'Admin' },
  DISPATCHER: { el: 'Συντονιστής', en: 'Dispatcher' },
  PARTNER: { el: 'Κατάστημα', en: 'Restaurant' },
  COURIER: { el: 'Διανομέας', en: 'Rider' },
}

// The bill's words. WAITING does not say "past the agreed time": the copy does not know which waits were for a split.
const CHARGE_REASON: Record<EnumPartnerChargeReason, Word> = {
  CANCELLATION: {
    el: 'Ακύρωση αφού διανομέας είχε αποδεχτεί την παραγγελία',
    en: 'Cancellation after a rider had accepted the order',
  },
  WAITING: { el: 'Αναμονή διανομέα', en: 'Rider waiting' },
  REMOVAL: { el: 'Απομάκρυνση διανομέα από την παραγγελία', en: 'Rider removed from the order' },
  SPLIT_LEG: {
    el: 'Επιπλέον διανομέας: η παραγγελία δεν χωρούσε στο μέγεθος που δηλώθηκε',
    en: 'Extra rider: the order did not fit the size declared',
  },
}

const OFFERS_SETTING: Record<EnumCourierDeliverySetting, Word> = {
  AUTO_ACCEPT: { el: 'Αυτόματη αποδοχή', en: 'Auto accept' },
  AUTO_REJECT: { el: 'Αυτόματη απόρριψη', en: 'Auto reject' },
  MANUAL: { el: 'Χειροκίνητα', en: 'Manual' },
  NONE: { el: 'Δεν έχει οριστεί', en: 'Not set' },
}

// The old and new value of an account change to the offers setting. Typed `Words` so any text can be looked up in it.
export const DELIVERY_SETTING: Words = OFFERS_SETTING

// The rider app's choices for food and order size.
export const PREFERENCE: Words = {
  hot: { el: 'Ζεστό', en: 'Hot' },
  cold: { el: 'Κρύο', en: 'Cold' },
  fragile: { el: 'Εύθραυστο', en: 'Fragile' },
  small_orders: { el: 'Μικρές παραγγελίες', en: 'Small orders' },
  medium_orders: { el: 'Μεσαίες παραγγελίες', en: 'Medium orders' },
  large_orders: { el: 'Μεγάλες παραγγελίες', en: 'Large orders' },
}

export const GOALS: Words = {
  daily: { el: 'ανά ημέρα', en: 'per day' },
  weekly: { el: 'ανά εβδομάδα', en: 'per week' },
}

// The weights and figures a rider may read about an offer: the keys why-you.ts lets through.
export const WEIGHTS: Words = {
  roadTime: { el: 'χρόνος διαδρομής', en: 'road time' },
  earnings: { el: 'αποδοχές', en: 'earnings' },
  waiting: { el: 'αναμονή', en: 'waiting' },
  shift: { el: 'η κλεισμένη βάρδιά σας', en: 'your booked shift' },
}

export const FIGURES: Words = {
  roadSeconds: { el: 'χρόνος διαδρομής (δευτερόλεπτα)', en: 'road time (seconds)' },
  roadEstimated: { el: 'ο χρόνος διαδρομής είναι εκτίμηση', en: 'road time is an estimate' },
  centsPerHour: { el: 'αποδοχές ανά ώρα', en: 'earnings per hour' },
  earningsAssumed: { el: 'μέτρησε ο μέσος όρος του συνεταιρισμού', en: 'the co-op average counted' },
  earningsEqual: {
    el: 'οι αποδοχές μέτρησαν το ίδιο για όλους',
    en: 'earnings counted the same for everyone',
  },
  waitingSeconds: { el: 'αναμονή (δευτερόλεπτα)', en: 'waiting (seconds)' },
  straightMetres: { el: 'ευθεία απόσταση (μέτρα)', en: 'straight line (metres)' },
  onShift: { el: 'σε κλεισμένη βάρδια', en: 'on a booked shift' },
  memberSince: { el: 'μέλος από', en: 'member since' },
  extraKm: { el: 'επιπλέον χλμ', en: 'extra km' },
  extraMinutes: { el: 'επιπλέον λεπτά', en: 'extra minutes' },
  carryingFood: { el: 'μεταφέρατε φαγητό', en: 'you were carrying food' },
}

// Which words a field takes, by section and field name, so free text in a field of the same name is never reworded.
export const COPY_WORDS: Partial<Record<CopySectionKey, Record<string, Words>>> = {
  profile: { status: COURIER_STATUS, language: LANGUAGE },
  settings: { vehicleType: VEHICLE, deliverySpeed: SPEED },
  signedInPhones: { platform: PLATFORM },
  statusChanges: { from: COURIER_STATUS, to: COURIER_STATUS, cause: STATUS_CAUSE },
  shifts: { status: SHIFT_STATUS },
  offerReasons: { kind: OFFER_KIND, strategy: STRATEGY },
  complaints: { category: COMPLAINT_CATEGORY, finding: COMPLAINT_FINDING },
  complaintsAboutThem: { category: COMPLAINT_CATEGORY, finding: COMPLAINT_FINDING },
  complaintsFiled: { category: COMPLAINT_CATEGORY, finding: COMPLAINT_FINDING },
  reviewRequests: { status: REVIEW_STATUS },
  removalRequests: { status: REMOVAL_STATUS },
  splitRequests: { status: SPLIT_STATUS },
  sos: { outcome: SOS_OUTCOME },
  accountChanges: { kind: ACCOUNT_KIND, field: ACCOUNT_FIELD },
  availability: { action: AVAILABILITY_ACTION, by: ACTOR_ROLE },
  charges: { reason: CHARGE_REASON },
}
