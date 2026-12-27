// Spec 0078 (AC-16): a copy of one person's data, made on demand and never stored on the server. The same rows go into
// the data file (JSON, every row) and the PDF (worded, in Greek or English).

export type CopyValue = string | number | boolean | Date | null
export type CopyRow = Record<string, CopyValue>

export type CopySectionKey =
  | 'deliveries'
  | 'jobsNotHeld'
  | 'quotes'
  | 'savedCustomers'
  | 'complaintsAboutThem'
  | 'profile'
  | 'settings'
  | 'signedInPhones'
  | 'statusChanges'
  | 'shifts'
  | 'pay'
  | 'offerReasons'
  | 'complaints'
  | 'reviewRequests'
  | 'removalRequests'
  | 'productReports'
  | 'problemReports'
  | 'splitRequests'
  | 'sos'
  | 'chat'
  | 'comments'
  | 'addressNotes'
  | 'addressNoteFlags'
  | 'accountChanges'
  | 'availability'
  | 'charges'
  | 'bills'
  | 'complaintsFiled'

export interface CopySection {
  key: CopySectionKey
  rows: CopyRow[]
}

export interface DataCopy {
  subjectKind: 'CUSTOMER' | 'RIDER' | 'RESTAURANT'
  // The person's own language when they have a login, to preset the admin's choice.
  language?: string | null
  sections: CopySection[]
}

export type CopyFormat = 'pdf' | 'json'
export type CopyLanguage = 'el' | 'en'

// AC-20: what the download record holds, numbers only: how many rows of each kind went into the file.
export function copyCounts(copy: DataCopy): Record<string, number> {
  return Object.fromEntries(copy.sections.map((section) => [section.key, section.rows.length]))
}

// The data file: every row, dates as ISO text, money in cents as stored.
export function copyJson(copy: DataCopy, madeAt: Date): Buffer {
  return Buffer.from(JSON.stringify({ madeAt, subject: copy.subjectKind, sections: copy.sections }, null, 2), 'utf8')
}

// A file name with no name in it: the kind of person and the day.
export function copyFileName(copy: DataCopy, format: CopyFormat, day: string): string {
  return `data-copy-${copy.subjectKind.toLowerCase()}-${day}.${format}`
}

// Fields holding money in cents.
export const MONEY_FIELDS = new Set(['pay', 'tips', 'total', 'amount', 'counted'])

// Fields whose codes the server already words (`server.enum.<group>.<code>`), by section.
export const CODE_LABELS: Partial<Record<CopySectionKey, Record<string, string>>> = {
  deliveries: { status: 'deliveryStatus' },
  reviewRequests: { topic: 'reviewTopic', outcome: 'reviewOutcome' },
  productReports: { kind: 'productReportKind' },
  problemReports: { reason: 'deliveryIssueReason' },
}

interface CopyLabels {
  title: Record<DataCopy['subjectKind'], string>
  madeAt: string
  intro: string
  empty: string
  yes: string
  no: string
  fullListInFile: string
  deliveriesByMonth: string
  payByMonth: string
  month: string
  count: string
  forDeliveries: string
  extraPay: string
  sections: Record<CopySectionKey, string>
  fields: Record<string, string>
}

export const COPY_LABELS: Record<CopyLanguage, CopyLabels> = {
  en: {
    title: {
      CUSTOMER: 'Your data held by the co-op',
      RIDER: 'Your data held by the co-op',
      RESTAURANT: 'Your restaurant’s data held by the co-op',
    },
    madeAt: 'Made on',
    intro: 'Other people are not named here: you read “a rider”, “a restaurant” or “a customer”.',
    empty: 'Nothing held.',
    yes: 'yes',
    no: 'no',
    fullListInFile: 'Every row is in the data file that comes with this copy.',
    deliveriesByMonth: 'Deliveries by month',
    payByMonth: 'Pay by month',
    month: 'Month',
    count: 'Delivered',
    forDeliveries: 'For deliveries',
    extraPay: 'Other pay',
    sections: {
      deliveries: 'Deliveries',
      jobsNotHeld: 'Jobs you took and no longer hold',
      quotes: 'Price quotes not ordered',
      savedCustomers: 'Saved by restaurants',
      complaintsAboutThem: 'Complaints about you',
      profile: 'Profile',
      settings: 'Settings',
      signedInPhones: 'Signed in phones',
      statusChanges: 'Status changes',
      shifts: 'Shifts',
      pay: 'Pay',
      offerReasons: 'Why offers came to you',
      complaints: 'Complaints',
      reviewRequests: 'Review requests',
      removalRequests: 'Removal requests',
      productReports: 'Wrong or missing items you reported',
      problemReports: 'Problem reports',
      splitRequests: 'Split requests',
      sos: 'SOS',
      chat: 'Chat with the co-op',
      comments: 'Comments you wrote',
      addressNotes: 'Address notes you wrote',
      addressNoteFlags: 'Address notes you flagged',
      accountChanges: 'Account changes',
      availability: 'Availability changes',
      charges: 'Charges',
      bills: 'Bills',
      complaintsFiled: 'Complaints you filed',
    },
    fields: {
      date: 'Date',
      restaurant: 'Restaurant',
      order: 'Order',
      status: 'Status',
      name: 'Name',
      phone: 'Phone',
      business: 'Business',
      address: 'Address',
      floor: 'Floor',
      doorbell: 'Doorbell',
      notes: 'Notes',
      customerNotes: 'Customer notes',
      sellerNotes: 'Restaurant’s notes',
      lastUsed: 'Last used',
      category: 'Category',
      text: 'Text',
      finding: 'Finding',
      outcome: 'Outcome',
      decided: 'Decided',
      firstName: 'First name',
      lastName: 'Last name',
      email: 'Email',
      username: 'Username',
      language: 'Language',
      emergencyContactName: 'Emergency contact',
      emergencyContactPhone: 'Emergency phone',
      joined: 'Joined',
      left: 'Left',
      from: 'From',
      to: 'To',
      cause: 'Cause',
      starts: 'Starts',
      ends: 'Ends',
      area: 'Area',
      pay: 'Pay',
      tips: 'Tips',
      total: 'Total',
      currency: 'Currency',
      amount: 'Amount',
      reason: 'Reason',
      reasonEl: 'Reason in Greek',
      policy: 'Rule',
      settled: 'Settled',
      filedByThem: 'Filed by you',
      reply: 'Reply',
      withdrawnReason: 'Withdrawn because',
      topic: 'Topic',
      note: 'Note',
      answer: 'Answer',
      answered: 'Answered',
      handled: 'Handled',
      proposedLegs: 'Legs asked',
      finalLegs: 'Legs given',
      safe: 'Safe',
      closed: 'Closed',
      pointsHeld: 'Positions held',
      points: 'Positions',
      byThem: 'By you',
      latitude: 'Latitude',
      longitude: 'Longitude',
      kind: 'Kind',
      field: 'Field',
      pickupAddress: 'Pickup address',
      webhook: 'Your system’s address',
      usualPrepMinutes: 'Usual preparation minutes',
      disabled: 'Disabled',
      savedCustomers: 'Saved customers',
      action: 'Action',
      by: 'By',
      extraMinutes: 'Extra minutes',
      pausedUntil: 'Paused until',
      billed: 'Billed',
      waived: 'Taken back by the co-op',
      month: 'Month',
      reference: 'Reference',
      undone: 'Undone',
      undoReason: 'Undone because',
      accepted: 'Accepted',
      ended: 'Ended for you',
      howEnded: 'How it ended for you',
      counted: 'Counts in your pay',
      photoHeld: 'A photo is held',
      item: 'Item',
      vehicleType: 'Vehicle',
      preferredAreas: 'Preferred areas',
      deliveryPreferences: 'Delivery preferences',
      foodPreferences: 'Food preferences',
      earningGoals: 'Earning goals',
      deliverySpeed: 'Delivery speed',
      strategy: 'How it was chosen',
      weights: 'Weights',
      values: 'Your figures',
      phoneModel: 'Model',
      platform: 'Android or iPhone',
      signedIn: 'Signed in',
      loginEnds: 'Login ends',
    },
  },
  el: {
    title: {
      CUSTOMER: 'Τα στοιχεία σας που κρατά ο συνεταιρισμός',
      RIDER: 'Τα στοιχεία σας που κρατά ο συνεταιρισμός',
      RESTAURANT: 'Τα στοιχεία του καταστήματός σας που κρατά ο συνεταιρισμός',
    },
    madeAt: 'Δημιουργήθηκε',
    intro: 'Άλλα πρόσωπα δεν κατονομάζονται: διαβάζετε «ένας διανομέας», «ένα κατάστημα» ή «ένας πελάτης».',
    empty: 'Δεν κρατείται τίποτα.',
    yes: 'ναι',
    no: 'όχι',
    fullListInFile: 'Όλες οι γραμμές είναι στο αρχείο δεδομένων που συνοδεύει αυτό το αντίγραφο.',
    deliveriesByMonth: 'Παραδόσεις ανά μήνα',
    payByMonth: 'Αμοιβή ανά μήνα',
    month: 'Μήνας',
    count: 'Παραδόθηκαν',
    forDeliveries: 'Για παραδόσεις',
    extraPay: 'Άλλες πληρωμές',
    sections: {
      deliveries: 'Παραδόσεις',
      jobsNotHeld: 'Παραγγελίες που αναλάβατε και δεν έχετε πια',
      quotes: 'Προσφορές τιμής χωρίς παραγγελία',
      savedCustomers: 'Αποθηκευμένοι από καταστήματα',
      complaintsAboutThem: 'Παράπονα για εσάς',
      profile: 'Προφίλ',
      settings: 'Ρυθμίσεις',
      signedInPhones: 'Συνδεδεμένα κινητά',
      statusChanges: 'Αλλαγές κατάστασης',
      shifts: 'Βάρδιες',
      pay: 'Αμοιβή',
      offerReasons: 'Γιατί σας ήρθαν προτάσεις',
      complaints: 'Παράπονα',
      reviewRequests: 'Αιτήματα ελέγχου',
      removalRequests: 'Αιτήματα αφαίρεσης',
      productReports: 'Λάθος προϊόντα ή ελλείψεις που αναφέρατε',
      problemReports: 'Αναφορές προβλήματος',
      splitRequests: 'Αιτήματα διαχωρισμού',
      sos: 'SOS',
      chat: 'Συνομιλία με τον συνεταιρισμό',
      comments: 'Σχόλια που γράψατε',
      addressNotes: 'Σημειώσεις διευθύνσεων που γράψατε',
      addressNoteFlags: 'Σημειώσεις διευθύνσεων που αναφέρατε',
      accountChanges: 'Αλλαγές λογαριασμού',
      availability: 'Αλλαγές διαθεσιμότητας',
      charges: 'Χρεώσεις',
      bills: 'Λογαριασμοί',
      complaintsFiled: 'Παράπονα που υποβάλατε',
    },
    fields: {
      date: 'Ημερομηνία',
      restaurant: 'Κατάστημα',
      order: 'Παραγγελία',
      status: 'Κατάσταση',
      name: 'Όνομα',
      phone: 'Τηλέφωνο',
      business: 'Επιχείρηση',
      address: 'Διεύθυνση',
      floor: 'Όροφος',
      doorbell: 'Κουδούνι',
      notes: 'Σημειώσεις',
      customerNotes: 'Σημειώσεις πελάτη',
      sellerNotes: 'Σημειώσεις καταστήματος',
      lastUsed: 'Τελευταία χρήση',
      category: 'Κατηγορία',
      text: 'Κείμενο',
      finding: 'Κρίση',
      outcome: 'Έκβαση',
      decided: 'Αποφασίστηκε',
      firstName: 'Όνομα',
      lastName: 'Επώνυμο',
      email: 'Email',
      username: 'Όνομα χρήστη',
      language: 'Γλώσσα',
      emergencyContactName: 'Επαφή έκτακτης ανάγκης',
      emergencyContactPhone: 'Τηλέφωνο έκτακτης ανάγκης',
      joined: 'Εγγραφή',
      left: 'Αποχώρηση',
      from: 'Από',
      to: 'Σε',
      cause: 'Αιτία',
      starts: 'Έναρξη',
      ends: 'Λήξη',
      area: 'Περιοχή',
      pay: 'Αμοιβή',
      tips: 'Φιλοδωρήματα',
      total: 'Σύνολο',
      currency: 'Νόμισμα',
      amount: 'Ποσό',
      reason: 'Λόγος',
      reasonEl: 'Λόγος στα ελληνικά',
      policy: 'Κανόνας',
      settled: 'Εξοφλήθηκε',
      filedByThem: 'Υποβλήθηκε από εσάς',
      reply: 'Απάντηση',
      withdrawnReason: 'Αποσύρθηκε γιατί',
      topic: 'Θέμα',
      note: 'Σημείωση',
      answer: 'Απάντηση',
      answered: 'Απαντήθηκε',
      handled: 'Εξετάστηκε',
      proposedLegs: 'Σκέλη που ζητήθηκαν',
      finalLegs: 'Σκέλη που δόθηκαν',
      safe: 'Ασφαλής',
      closed: 'Έκλεισε',
      pointsHeld: 'Θέσεις που κρατούνται',
      points: 'Θέσεις',
      byThem: 'Από εσάς',
      latitude: 'Γεωγρ. πλάτος',
      longitude: 'Γεωγρ. μήκος',
      kind: 'Είδος',
      field: 'Πεδίο',
      pickupAddress: 'Διεύθυνση παραλαβής',
      webhook: 'Διεύθυνση του συστήματός σας',
      usualPrepMinutes: 'Συνήθη λεπτά προετοιμασίας',
      disabled: 'Απενεργοποιήθηκε',
      savedCustomers: 'Αποθηκευμένοι πελάτες',
      action: 'Ενέργεια',
      by: 'Από',
      extraMinutes: 'Επιπλέον λεπτά',
      pausedUntil: 'Σε παύση έως',
      billed: 'Τιμολογήθηκε',
      waived: 'Αναιρέθηκε από τον συνεταιρισμό',
      month: 'Μήνας',
      reference: 'Αριθμός',
      undone: 'Ακυρώθηκε',
      undoReason: 'Ακυρώθηκε γιατί',
      accepted: 'Αποδοχή',
      ended: 'Λήξη για εσάς',
      howEnded: 'Πώς τελείωσε για εσάς',
      counted: 'Μετρά στην αμοιβή σας',
      photoHeld: 'Κρατείται φωτογραφία',
      item: 'Προϊόν',
      vehicleType: 'Όχημα',
      preferredAreas: 'Προτιμώμενες περιοχές',
      deliveryPreferences: 'Προτιμήσεις παράδοσης',
      foodPreferences: 'Προτιμήσεις φαγητού',
      earningGoals: 'Στόχοι αμοιβής',
      deliverySpeed: 'Ταχύτητα παράδοσης',
      strategy: 'Πώς επιλέχθηκε',
      weights: 'Συντελεστές',
      values: 'Τα στοιχεία σας',
      phoneModel: 'Μοντέλο',
      platform: 'Android ή iPhone',
      signedIn: 'Σύνδεση',
      loginEnds: 'Λήξη σύνδεσης',
    },
  },
}
