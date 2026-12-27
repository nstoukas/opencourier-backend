// Spec 0078 (AC-21): the first drafts of the three privacy notices, in Greek and English, written from what the code
// stores. At startup each audience with no notice at all gets its draft from here (PrivacyNoticeService); from then on
// admins edit it on the Privacy page, and nothing reads this file again. Changing a draft here changes nothing on an
// instance that already has one.
//
// Markers such as {{customerDetailsRetentionMonths}} are filled with the live setting when the notice is read
// (notice-markers.ts). The lawyer approves the wording before any real customer (spec 0078, Follow-up).
import { EnumPrivacyNoticeAudience } from '@prisma/types'

export interface NoticeText {
  contentEl: string
  contentEn: string
}

const RIDER_EL = `# Ενημέρωση για τα προσωπικά δεδομένα των διανομέων

Είμαστε ο συνεταιρισμός εργαζομένων {{privacyControllerName}}, με τον οποίο δουλεύετε. Εδώ θα δείτε τι κρατάμε για εσάς, γιατί και για πόσο.

## Τι κρατάμε

- **Τον λογαριασμό σας:** όνομα, τηλέφωνο, email, τον κωδικό πρόσβασης (αποθηκευμένο έτσι ώστε να μην μπορεί να τον διαβάσει κανείς), τις προτιμήσεις σας και μια επαφή έκτακτης ανάγκης. Πείτε σε αυτό το άτομο ότι μας δώσατε τον αριθμό του.
- **Τα συνδεδεμένα κινητά σας:** το μοντέλο και πότε συνδέθηκε το καθένα, μέχρι να αποσυνδεθεί ή να λήξει η σύνδεσή του.
- **Τη δουλειά σας:** προτάσεις, διανομές, ώρες, βάρδιες και αμοιβές.
- **Τη θέση σας**, όπως εξηγούμε παρακάτω.
- **Όσα γράφετε:** μηνύματα στον συντονισμό, αναφορές προβλημάτων, παράπονα, αιτήματα επανεξέτασης και σημειώσεις για διευθύνσεις, με όποια φωτογραφία προσθέσετε. Επίσης τα παράπονα για εσάς και τις απαντήσεις σας.

## Γιατί

Χρειαζόμαστε τον λογαριασμό, τη δουλειά και τη θέση σας για να σας δίνουμε διανομές και να σας πληρώνουμε. Αρχεία ζητά να κρατάμε και η φορολογική και εργατική νομοθεσία. Τους λόγους των προτάσεων, τις ώρες και τα παράπονα τα κρατάμε για να μπορούν να ελεγχθούν η δουλειά και οι αμοιβές.

Με νομικούς όρους (άρθρο 6 του ΓΚΠΔ): η συμφωνία σας με τον συνεταιρισμό, οι υποχρεώσεις μας από τη φορολογική και την εργατική νομοθεσία, και το έννομο συμφέρον να μπορούν να ελεγχθούν η δουλειά και οι αμοιβές. Τη θέση σας σε ένα SOS τη στέλνουμε για να προστατευτεί η ζωή και η ασφάλειά σας. Δεν σας ζητάμε συγκατάθεση.

## Η θέση σας

Η εφαρμογή στέλνει τη θέση σας μόνο όσο είστε Σε σύνδεση, στην Τελευταία παραγγελία ή έχετε διανομή. Τη χρησιμοποιούμε για να σας προτείνουμε δουλειά και να φτάνουν οι παραγγελίες, ποτέ για να σας παρακολουθούμε.

Κρατάμε μόνο το τελευταίο σημείο, όχι από πού περάσατε. Διαγράφεται όταν είστε Εκτός σύνδεσης χωρίς διανομή, ή όταν το κινητό σας δεν έχει στείλει τίποτα για {{livePositionRetentionMinutes}}. Αν μετακινήσετε την πινέζα ενός πελάτη εκεί που στέκεστε, αυτό το σημείο μένει ως σημείο του πελάτη.

**Αν πατήσετε SOS**, το κινητό στέλνει τη θέση σας κάθε λίγα δευτερόλεπτα, ακόμη κι αν είστε Εκτός σύνδεσης, μέχρι να πατήσετε «Είμαι ασφαλής» ή «Ψευδής συναγερμός» ή να το κλείσει ένας διαχειριστής. Τα σημεία χρησιμοποιούνται μόνο για αυτό το SOS και διαγράφονται μετά από {{sosLocationRetentionDays}}. Μένει καταγραμμένο ότι έγινε SOS και πώς έληξε.

## Πώς επιλέγεται ποιος παίρνει μια πρόταση

Ένα πρόγραμμα επιλέγει ποιος παίρνει κάθε πρόταση, με τον κανόνα που έχει ορίσει ο συνεταιρισμός. Ανάλογα με τον κανόνα, κοιτάζει πόσο μακριά είστε από το κατάστημα, πόσα βγάζετε την ώρα σήμερα, πόση ώρα περιμένετε, αν είστε σε βάρδια που έχετε κλείσει, ή πόσο καιρό είστε μαζί μας. Τα παράπονα δεν μετρούν ποτέ, ούτε στις προτάσεις ούτε στην αμοιβή.

Στις Αποδοχές, ανοίξτε μια παραγγελία για να δείτε γιατί την πήρατε. Αν μια πρόταση ή η αμοιβή σας δεν σας φαίνεται σωστή, ζητήστε επανεξέταση: θα σας απαντήσει άνθρωπος.

## Ποιος βλέπει τα δεδομένα σας

- **Οι διαχειριστές** βλέπουν όσα γράφει αυτή η σελίδα, εκτός από τον κωδικό πρόσβασης.
- **Το κατάστημα** βλέπει το όνομα, το τηλέφωνό σας και την αμοιβή σας για τη δική του διανομή, όπως και το σύστημά του, αν το έχει συνδέσει. Αν έκανε παράπονο για εσάς, βλέπει την απόφαση.
- **Οι άλλοι διανομείς** δεν βλέπουν το όνομα ή τα νούμερά σας, ούτε ποιος έγραψε μια σημείωση.
- **Η Hetzner** φιλοξενεί τους διακομιστές και τις φωτογραφίες, και **η OVHcloud** τα κρυπτογραφημένα αντίγραφα ασφαλείας, μέσα στην Ευρωπαϊκή Ένωση.
- **Η Google** μεταφέρει τις ειδοποιήσεις στο κινητό σας. Μια πρόταση γράφει την αμοιβή, το κατάστημα και τη γειτονιά· η ειδοποίηση για μήνυμα δεν περιέχει το μήνυμα. Δικός της είναι και ο χάρτης της εφαρμογής. Η Google μπορεί να επεξεργάζεται δεδομένα και εκτός Ευρωπαϊκής Ένωσης.
- **Η Mailjet** σας στέλνει τον κωδικό επαναφοράς με email όταν ξεχάσετε τον κωδικό πρόσβασης.
- **Οι HetrixTools**, **Healthchecks.io** και **GlitchTip** μας ειδοποιούν όταν κάτι χαλάσει. Δεν τους στέλνουμε ονόματα, τηλέφωνα ή θέσεις.

## Τα στοιχεία των πελατών

Μαζί με μια πρόταση, το κινητό σας παίρνει τη διεύθυνση του πελάτη πριν αποδεχτείτε. Όνομα, τηλέφωνο και κουδούνι έρχονται μόνο αν αποδεχτείτε, και μόνο μέχρι να τελειώσει η παράδοση. Χρησιμοποιήστε τα μόνο για αυτή τη διανομή.

Η εφαρμογή κρατά στο κινητό σας τις παραγγελίες που ανοίξατε στις Αποδοχές, με την περιοχή του πελάτη, έως δύο μήνες πίσω. Σβήνονται όταν αποσυνδεθείτε.

## Πόσο τα κρατάμε

- **Μηνύματα:** {{chatRetentionDays}}.
- **Σημειώσεις για διευθύνσεις:** μέχρι να περάσουν {{addressNoteRetentionDays}} χωρίς να τις σημειώσει κάποιος διανομέας ως χρήσιμες.
- **Το κείμενο και οι φωτογραφίες ενός παραπόνου, μιας αναφοράς ή μιας επανεξέτασης:** {{caseTextRetentionMonths}} αφού κλείσει. Η απόφαση μένει.
- **Τα νούμερα των διανομέων που συγκρίθηκαν για μια πρόταση**, που τα βλέπουν μόνο οι διαχειριστές: {{offerComparisonRetentionMonths}}.
- **Ώρες, βάρδιες, λόγοι προτάσεων και αλλαγές στον λογαριασμό:** {{recordsRetentionYears}}. Μόνο η τελευταία αλλαγή της κατάστασής σας μένει περισσότερο.
- **Διανομές και αμοιβές:** δεν διαγράφονται, για να μπορούν πάντα να ελεγχθούν. Το όνομά σας φεύγει αργότερα, όπως λέμε παρακάτω.
- **Αρχεία καταγραφής των διακομιστών:** 30 ημέρες. Μπορεί να έχουν τη διεύθυνση IP του κινητού σας, ποτέ το όνομα ή τη θέση σας.
- **Αντίγραφα ασφαλείας:** ό,τι διαγράφουμε μένει σε αυτά για περίπου δύο μήνες ακόμη. Κρατάμε και μηνιαία αντίγραφα για 5 χρόνια, χωρίς θέσεις, μηνύματα ή τηλέφωνα. Έχουν το όνομά σας μόνο αν ήσασταν ακόμη διανομέας όταν έγινε το αντίγραφο.

## Όταν φύγετε

Όταν κλείσουμε τον λογαριασμό σας, διαγράφουμε αμέσως την επαφή έκτακτης ανάγκης, τις προτιμήσεις, τη θέση σας και τη σύνδεση με το κινητό σας για τις ειδοποιήσεις. Μετά από {{recordsRetentionYears}} διαγράφουμε το όνομα, το τηλέφωνο και τα στοιχεία σύνδεσής σας. Τα ποσά της αμοιβής μένουν, χωρίς το όνομά σας.

Αν το ζητήσετε, διαγράφουμε νωρίτερα τα μηνύματα, τις σημειώσεις σας για διευθύνσεις, το email και τον κωδικό πρόσβασης.

## Αν είστε και διαχειριστής

Ό,τι κάνετε ως διαχειριστής καταγράφεται με το όνομα ή το email σας. Η σελίδα διαχείρισης κρατά στον browser σας μόνο όσα χρειάζεται για να λειτουργεί:

- **persist:opencourier** (αποθήκευση του browser): σας κρατά συνδεδεμένους. Αδειάζει όταν αποσυνδεθείτε.
- **oc_lang** (cookie): θυμάται τη γλώσσα σας. Διαρκεί 1 χρόνο από την τελευταία επιλογή σας.
- **sosAlertsEnabled** (αποθήκευση του browser): θυμάται ότι ενεργοποιήσατε τις ειδοποιήσεις SOS. Μένει μέχρι να καθαρίσετε τα δεδομένα του browser.
- **sosNotifiedIds** (αποθήκευση του browser): τα ανοιχτά SOS για τα οποία σας ειδοποίησε ήδη αυτός ο browser, για να μη σας ειδοποιήσει δεύτερη φορά. Δεν έχει ονόματα ούτε θέσεις, και ένα SOS φεύγει από εκεί όταν λήξει.

## Τι μπορείτε να ζητήσετε

Μπορείτε να ζητήσετε να δείτε τα δεδομένα σας, να πάρετε αντίγραφο, να τα διορθώσουμε ή να τα διαγράψουμε, και να αντιταχθείτε στη χρήση τους. Καλέστε στο {{privacyPhone}} ή γράψτε στο {{privacyEmail}}. Απαντάμε μέσα σε έναν μήνα. Όσο δουλεύετε μαζί μας, δεν μπορούμε να διαγράψουμε όσα χρειάζονται για τη δουλειά και την αμοιβή σας.

Μπορείτε επίσης να κάνετε καταγγελία στην Αρχή Προστασίας Δεδομένων Προσωπικού Χαρακτήρα, στο [www.dpa.gr](https://www.dpa.gr).

## Ποιοι είμαστε

{{privacyControllerName}}, {{privacyControllerAddress}}. Τηλέφωνο {{privacyPhone}}, email {{privacyEmail}}.
`

const RIDER_EN = `# Privacy notice for riders

We are {{privacyControllerName}}, the cooperative you ride for. This page says what we keep about you, why and for how long.

## What we keep

- **Your account:** name, phone, email, your password stored so that nobody can read it, your preferences and an emergency contact. Tell that person you gave us their number.
- **Your signed in phones:** the model and when each signed in, until it signs out or its login expires.
- **Your work:** offers, deliveries, hours, shifts and pay.
- **Your position**, as explained below.
- **What you write:** messages to dispatch, problem reports, complaints, review requests and notes about addresses, with any photo you add. Also complaints about you and your replies.

## Why

We need your account, your work and your position to give you deliveries and pay you. Tax and labour law also ask us to keep records. We keep reasons, hours and complaints so that work and pay can be checked.

In legal terms (Article 6 of the GDPR): your agreement with the cooperative, our duties under tax and labour law, and our legitimate interest in work and pay being open to checks. Your position during an SOS is sent to protect your life and safety. We do not ask for your consent.

## Your position

The app sends your position only while you are Online, on Last call or on a delivery. We use it to offer you work and get orders delivered, never to monitor you.

We keep only your latest point, not where you have been. It is erased when you are Offline with no delivery, or when your phone has sent nothing for {{livePositionRetentionMinutes}}. If you move a customer's pin to where you stand, that point is kept as the customer's.

**If you press SOS**, the phone sends your position every few seconds, even if you are Offline, until you tap "I'm safe" or "False alarm" or an admin closes it. The points are used only for that SOS and are deleted after {{sosLocationRetentionDays}}. The record that there was an SOS, and how it ended, stays.

## How offers are chosen

A program chooses who gets each offer, by the rule the cooperative has set. Depending on the rule, it looks at how far you are from the restaurant, what you earned per hour today, how long you have waited, whether you are on a booked shift, or how long you have been with us. Complaints never count, in offers or in pay.

In Earnings, open a job to see why you got it. If an offer or your pay looks wrong, ask for a review: a person answers you.

## Who sees your data

- **Admins** see everything on this page, except your password.
- **The restaurant** sees your name, your phone and what its delivery pays you, and so does its own system if it has connected one. If it complained about you, it sees the decision.
- **Other riders** do not see your name or your figures, or who wrote a note.
- **Hetzner** hosts our servers and photos, and **OVHcloud** our encrypted backups, in the European Union.
- **Google** carries notifications to your phone. An offer carries the pay, the restaurant and the neighbourhood; a chat notification does not carry the message. The map in the app is also Google's. Google may process data outside the European Union.
- **Mailjet** emails you the code when you reset your password.
- **HetrixTools**, **Healthchecks.io** and **GlitchTip** tell us when something breaks. We send them no names, phones or positions.

## Customers' details

With an offer, your phone receives the customer's address before you accept. The name, phone and doorbell come only if you accept, and only until the delivery ends. Use them only for that delivery.

The app keeps on your phone the jobs you opened in Earnings, with the customer's area, going back up to two months. They are removed when you sign out.

## How long we keep it

- **Chat messages:** {{chatRetentionDays}}.
- **Notes about addresses:** until {{addressNoteRetentionDays}} pass and no rider marks them as useful.
- **The text and photos of a complaint, report or review:** {{caseTextRetentionMonths}} after it closes. The decision stays.
- **The figures of the riders compared for an offer**, which only admins see: {{offerComparisonRetentionMonths}}.
- **Hours, shifts, reasons for offers and account changes:** {{recordsRetentionYears}}. Only your last change of status stays longer.
- **Deliveries and pay:** they are not deleted, so that they can always be checked. Your name leaves them later, as we say below.
- **Server logs:** 30 days. They may hold your phone's internet address, never your name or position.
- **Backups:** what we erase stays in them for about two more months. We also keep monthly copies for 5 years, with no positions, messages or phones. They hold your name only if you were still a rider when the copy was made.

## When you leave

When we close your account, we erase at once your emergency contact, your preferences, your position and the link to your phone for notifications. After {{recordsRetentionYears}} we erase your name, phone and sign in details. Pay amounts stay, without your name.

If you ask, we delete your messages, your notes about addresses, your email and your password sooner.

## If you are also an admin

What you do as an admin is recorded with your name or email. The admin page keeps in your browser only what it needs to work:

- **persist:opencourier** (browser storage): keeps you signed in. Emptied when you sign out.
- **oc_lang** (cookie): remembers your language. Lasts 1 year from your last choice.
- **sosAlertsEnabled** (browser storage): remembers that you turned SOS alerts on. Stays until you clear your browser's data.
- **sosNotifiedIds** (browser storage): the open SOS alerts this browser has already shown you, so it does not show them twice. It holds no names or positions, and an SOS leaves it once it ends.

## What you can ask for

You can ask to see your data, get a copy, correct it or have it deleted, and you can object to us using it. Call {{privacyPhone}} or write to {{privacyEmail}}. We answer within one month. While you ride with us, we can't delete what we need for your work and pay.

You can also complain to the Hellenic Data Protection Authority at [www.dpa.gr](https://www.dpa.gr).

## Who we are

{{privacyControllerName}}, {{privacyControllerAddress}}. Phone {{privacyPhone}}, email {{privacyEmail}}.
`

const RESTAURANT_EL = `# Ενημέρωση για τα προσωπικά δεδομένα των καταστημάτων

Είμαστε ο συνεταιρισμός εργαζομένων {{privacyControllerName}} και μεταφέρουμε τις παραγγελίες σας. Εδώ θα δείτε τι κρατάμε, γιατί και για πόσο.

## Τι κρατάμε για εσάς

- Όνομα, λογότυπο, τηλέφωνο και διεύθυνση παραλαβής.
- Το email σύνδεσης και τον κωδικό πρόσβασης, αποθηκευμένο έτσι ώστε να μην μπορεί να τον διαβάσει κανείς.
- Αν συνδέσαμε το δικό σας σύστημα παραγγελιών: τη διεύθυνσή του και ένα αποτύπωμα του κλειδιού του.
- Τις παραγγελίες σας, τις ώρες ετοιμότητας, τις αναμονές των διανομέων, τη λειτουργία φόρτου και τις παύσεις.
- Τις χρεώσεις και τους λογαριασμούς σας.
- Παράπονα, αναφορές προϊόντων και τα μηνύματά σας με τον συντονισμό.

## Γιατί

Τα κρατάμε για να κάνουμε τη δουλειά που συμφωνήσαμε, για να σας χρεώνουμε σωστά και επειδή η φορολογική νομοθεσία ζητά να κρατάμε αρχεία. Τα παράπονα και τις αναμονές τα κρατάμε για να λύνονται δίκαια τα προβλήματα.

Με νομικούς όρους (άρθρο 6 του ΓΚΠΔ): η συμφωνία μας μαζί σας, οι υποχρεώσεις μας από τη φορολογική νομοθεσία, και το έννομο συμφέρον να λύνονται δίκαια τα προβλήματα. Τους αποθηκευμένους πελάτες σας τους φυλάμε για λογαριασμό σας.

## Ποιος τα βλέπει

- **Οι διανομείς** βλέπουν το όνομα, το τηλέφωνο, τη διεύθυνση και τις σημειώσεις παραλαβής. Μπορούν να αφήνουν μεταξύ τους σημειώσεις για το σημείο παραλαβής. Μια σημείωση διαγράφεται αν περάσουν {{addressNoteRetentionDays}} χωρίς να τη σημειώσει κάποιος διανομέας ως χρήσιμη.
- **Οι διαχειριστές του συνεταιρισμού** βλέπουν όσα γράφει αυτή η σελίδα, εκτός από τον κωδικό πρόσβασης.
- **Η Hetzner** φιλοξενεί τους διακομιστές μας και τις φωτογραφίες, και **η OVHcloud** τα κρυπτογραφημένα αντίγραφα ασφαλείας, μέσα στην Ευρωπαϊκή Ένωση.
- **Η Google** μεταφέρει τις προτάσεις στα κινητά των διανομέων, με το όνομά σας και τη γειτονιά της παράδοσης, ποτέ με όνομα, τηλέφωνο ή οδό του πελάτη. Δικός της είναι και ο χάρτης στην εφαρμογή των διανομέων, και η αναζήτηση με την οποία ένας διαχειριστής μπορεί να περάσει τη διεύθυνση παραλαβής σας. Μπορεί να επεξεργάζεται δεδομένα και εκτός Ευρωπαϊκής Ένωσης.
- **Η Mailjet** σας στέλνει τον κωδικό επαναφοράς όταν ξεχάσετε τον κωδικό πρόσβασης.
- **Οι HetrixTools**, **Healthchecks.io** και **GlitchTip** μας ειδοποιούν όταν κάτι στο σύστημα χαλάσει. Δεν τους στέλνουμε ονόματα, τηλέφωνα ή διευθύνσεις.

Εσείς βλέπετε το όνομα και το τηλέφωνο του διανομέα. Αν είναι συνδεδεμένο το δικό σας σύστημα, παίρνει και αυτό τα στοιχεία κάθε παραγγελίας και του διανομέα της.

## Οι πελάτες σας

**Ενημερώστε τους πελάτες σας** ότι μας δίνετε τα στοιχεία τους για να τους πάμε την παραγγελία. Στη σελίδα παραγγελιών θα βρείτε μια σύντομη φράση και τον σύνδεσμο για τη δική τους ενημέρωση, έτοιμα για αντιγραφή.

Οι αποθηκευμένοι πελάτες είναι δική σας λίστα, κι εμείς τη φυλάμε για εσάς. Κανένα άλλο κατάστημα δεν τη βλέπει. Ένας αποθηκευμένος πελάτης διαγράφεται μετά από {{savedCustomerRetentionMonths}} χωρίς παραγγελία. Αν ένας πελάτης μας ζητήσει διαγραφή, τον διαγράφουμε και από τη λίστα σας και σας το γράφουμε στα μηνύματα, χωρίς να πούμε ποιος είναι.

## Πόσο τα κρατάμε

- **Στοιχεία πελάτη σε μια παραγγελία:** {{customerDetailsRetentionMonths}} αφού ολοκληρωθεί, ή μέχρι να κλείσει ένα ανοιχτό παράπονο ή πρόβλημα. Η υπόλοιπη παραγγελία μένει.
- **Ερώτηση τιμής που δεν έγινε παραγγελία:** {{unusedQuoteRetentionDays}}.
- **Μηνύματα:** {{chatRetentionDays}}.
- **Το κείμενο ενός παραπόνου ή μιας αναφοράς:** {{caseTextRetentionMonths}} αφού κλείσει. Η απόφαση μένει.
- **Τα δικά σας στοιχεία:** δεν διαγράφονται μόνα τους όταν σταματήσουμε να συνεργαζόμαστε. Αν μας το ζητήσετε, διαγράφουμε αμέσως τους αποθηκευμένους πελάτες, τα μηνύματα, τη σύνδεση, το κλειδί και το τηλέφωνό σας. Το όνομά σας μένει στις παραγγελίες και στους λογαριασμούς μέχρι να περάσουν {{recordsRetentionYears}} από τότε που κλείσαμε τον λογαριασμό σας ή από την τελευταία σας διανομή, ό,τι είναι πιο πρόσφατο. Η διεύθυνση παραλαβής μένει, γιατί με αυτήν ελέγχεται η απόσταση που πληρώνονται οι διανομείς.
- **Μηνύματα προς το δικό σας σύστημα**, αν είναι συνδεδεμένο: 7 ημέρες αφού τα παραλάβει, ή 30 ημέρες αν δεν μπόρεσαν να παραδοθούν.
- **Αρχεία καταγραφής των διακομιστών:** 30 ημέρες. Μπορεί να έχουν τη διεύθυνση IP σας, ποτέ ονόματα ή τηλέφωνα.
- **Αντίγραφα ασφαλείας:** ό,τι διαγράφουμε μένει σε αυτά για περίπου δύο μήνες ακόμη. Κρατάμε και μηνιαία αντίγραφα για 5 χρόνια, με το όνομα και τους λογαριασμούς σας, αλλά χωρίς στοιχεία πελατών, μηνύματα ή στοιχεία σύνδεσης.

## Τι αποθηκεύεται στον browser σας

Μόνο όσα χρειάζονται για να λειτουργεί η σελίδα. Δεν υπάρχει διαφήμιση ούτε παρακολούθηση επισκεπτών.

- **oc_partner_session** (cookie): σας κρατά συνδεδεμένους. Διαρκεί μέχρι να αποσυνδεθείτε ή να λήξει η σύνδεσή σας.
- **oc_lang** (cookie): θυμάται τη γλώσσα σας. Διαρκεί 1 χρόνο από την τελευταία επιλογή σας.
- **oc_chat_last_seen** (αποθήκευση του browser): θυμάται το τελευταίο μήνυμα του συντονισμού που είδατε, μαζί με το email σύνδεσής σας, για να σας δείχνει πότε υπάρχει νέο. Μένει μέχρι να καθαρίσετε τα δεδομένα του browser.
- **oc_privacy_seen** (αποθήκευση του browser): θυμάται ότι σας δείξαμε αυτή την ενημέρωση. Μένει μέχρι να καθαρίσετε τα δεδομένα του browser.

## Τι μπορείτε να ζητήσετε

Μπορείτε να ζητήσετε να δείτε τα στοιχεία σας, να πάρετε αντίγραφο, να τα διορθώσουμε ή να τα διαγράψουμε, και να αντιταχθείτε στη χρήση τους. Καλέστε στο {{privacyPhone}} ή γράψτε στο {{privacyEmail}}. Βεβαιωνόμαστε ότι είστε εσείς και απαντάμε μέσα σε έναν μήνα. Τα στοιχεία του λογαριασμού σας μπορούμε να τα διαγράψουμε μόνο αφού κλείσει.

Μπορείτε επίσης να κάνετε καταγγελία στην Αρχή Προστασίας Δεδομένων Προσωπικού Χαρακτήρα, στο [www.dpa.gr](https://www.dpa.gr).

## Ποιοι είμαστε

{{privacyControllerName}}, {{privacyControllerAddress}}. Τηλέφωνο {{privacyPhone}}, email {{privacyEmail}}.
`

const RESTAURANT_EN = `# Privacy notice for restaurants

We are {{privacyControllerName}}, the workers' cooperative that delivers your orders. This page says what we keep, why and for how long.

## What we keep about you

- Your name, logo, phone and pickup address.
- Your sign in email and your password, stored so that nobody can read it.
- If we connected your own ordering system: its address and a fingerprint of its key.
- Your orders, food ready times, riders' waiting times, busy mode and pauses.
- Your charges and bills.
- Complaints, product reports and your chat with dispatch.

## Why

We keep these to do the work we agreed with you, to bill you, and because tax law asks us to keep records. We keep complaints and waiting times so that problems get solved fairly.

In legal terms (Article 6 of the GDPR): our agreement with you, our duties under tax law, and our legitimate interest in solving problems fairly. We keep your saved customers on your behalf.

## Who sees it

- **Riders** see your name, phone, pickup address and pickup notes. They may leave each other notes about your pickup place. A note is deleted if {{addressNoteRetentionDays}} pass and no rider marks it as useful.
- **The cooperative's admins** see everything on this page, except your password.
- **Hetzner** hosts our servers and the photos, and **OVHcloud** our encrypted backups, in the European Union.
- **Google** carries offers to riders' phones, with your name and the neighbourhood of the delivery, never the customer's name, phone or street. It also provides the courier app's map and the search an admin may use to enter your pickup address. It may process data outside the European Union.
- **Mailjet** sends you the code when you reset your password.
- **HetrixTools**, **Healthchecks.io** and **GlitchTip** tell us when something in the system breaks. We send them no names, phones or addresses.

You see the rider's name and phone. If your own system is connected, it gets the details of each order and its rider too.

## Your customers

**Tell your customers** that you give us their details so that we can deliver. The portal has a short sentence and a link to our customers' notice, ready to copy.

The saved customers are your list, and we keep it for you. No other restaurant sees it. A saved customer is deleted after {{savedCustomerRetentionMonths}} without an order. If a customer asks us to delete them, we delete them from your list too and tell you in the chat, without saying who.

## How long we keep it

- **Customer details on an order:** {{customerDetailsRetentionMonths}} after it ends, or until an open complaint or problem closes. The rest of the order stays.
- **A price request that never became an order:** {{unusedQuoteRetentionDays}}.
- **Chat messages:** {{chatRetentionDays}}.
- **The text of a complaint or report:** {{caseTextRetentionMonths}} after it closes. The decision stays.
- **Your details:** they are not deleted on their own when you stop working with us. Ask us, and we delete your saved customers, chat, login, key and phone at once. Your name stays on orders and bills until {{recordsRetentionYears}} pass from the day we closed your account or from your last delivery, whichever is later. The pickup address stays, because riders' paid distance is checked against it.
- **Messages to your own system**, if it is connected: 7 days after it received them, or 30 days if they could not be delivered.
- **Server logs:** 30 days. They may hold your internet address, never names or phones.
- **Backups:** what we erase stays in them for about two more months. We also keep monthly copies for 5 years, with your name and bills but no customer details, messages or logins.

## What the portal keeps in your browser

Only what it needs to work. There is no advertising or visitor tracking.

- **oc_partner_session** (cookie): keeps you signed in. Lasts until you sign out, or until your sign in expires.
- **oc_lang** (cookie): remembers your language. Lasts 1 year from your last choice.
- **oc_chat_last_seen** (browser storage): remembers the last dispatch message you saw, with your sign in email, to show you when there is a new one. Stays until you clear your browser's data.
- **oc_privacy_seen** (browser storage): remembers that you were shown this notice. Stays until you clear your browser's data.

## What you can ask for

You can ask to see your details, get a copy, correct them or have them deleted, and you can object to us using them. Call {{privacyPhone}} or write to {{privacyEmail}}. We check that it is you and answer within one month. We can delete your account's details only after it is closed.

You can also complain to the Hellenic Data Protection Authority at [www.dpa.gr](https://www.dpa.gr).

## Who we are

{{privacyControllerName}}, {{privacyControllerAddress}}. Phone {{privacyPhone}}, email {{privacyEmail}}.
`

const CUSTOMER_EL = `# Ενημέρωση για τα προσωπικά δεδομένα των πελατών

Είμαστε ο συνεταιρισμός εργαζομένων {{privacyControllerName}} και μεταφέρουμε παραγγελίες με μηχανάκι. Τα στοιχεία σας μας τα έδωσε το κατάστημα από το οποίο παραγγείλατε, για να σας φέρουμε την παραγγελία. Εδώ θα δείτε τι κρατάμε και για πόσο.

## Τι κρατάμε

- Όνομα, τηλέφωνο, διεύθυνση, όροφο και κουδούνι.
- Σημειώσεις για την παράδοση, τι παραγγείλατε και πόσο κόστισε.
- Τι έγινε με την παράδοση: πότε, από ποιον, και αν υπήρξε παράπονο ή πρόβλημα.

## Γιατί

Χρειαζόμαστε τα στοιχεία σας για να σας φέρουμε την παραγγελία που ζητήσατε. Τα κρατάμε λίγο περισσότερο, για την περίπτωση που υπάρξει πρόβλημα ή παράπονο. Το ιστορικό της διανομής μένει επειδή από αυτό πληρώνονται οι διανομείς.

Με νομικούς όρους (άρθρο 6 του ΓΚΠΔ): τα χρειαζόμαστε για να εκτελέσουμε τη διανομή που ζητήσατε, και μετά έχουμε έννομο συμφέρον να λύνουμε προβλήματα και να ελέγχουμε τις αμοιβές των διανομέων.

## Ποιος τα βλέπει

- **Το κατάστημα.** Μπορεί και να τα αποθηκεύσει για την επόμενη παραγγελία σας.
- **Το σύστημα παραγγελιών του καταστήματος**, αν το έχει συνδέσει μαζί μας. Παίρνει ενημερώσεις για την παραγγελία σας, με όσα ήδη ξέρει το κατάστημα.
- **Οι διανομείς.** Όποιος λάβει πρόταση για την παραγγελία σας παίρνει τη διεύθυνση πριν αποδεχτεί. Όνομα, τηλέφωνο, κουδούνι και σημειώσεις παίρνει μόνο αυτός που θα την αποδεχτεί, και μόνο μέχρι να τελειώσει η παράδοση.
- **Οι διαχειριστές του συνεταιρισμού**, για να βοηθήσουν με την παραγγελία και να σας απαντήσουν.
- **Εταιρείες που δουλεύουν για εμάς.** Η Hetzner φιλοξενεί τους διακομιστές μας και η OVHcloud τα αντίγραφα ασφαλείας, μέσα στην Ευρωπαϊκή Ένωση. Η Google μεταφέρει την πρόταση στο κινητό του διανομέα, μόνο με τη γειτονιά της παράδοσης, και δίνει εκεί τον χάρτη. Μπορεί να επεξεργάζεται δεδομένα και εκτός Ευρωπαϊκής Ένωσης. Αν ο διανομέας ανοίξει εφαρμογή πλοήγησης, αυτή παίρνει το σημείο της πόρτας σας, όχι το όνομα ή το τηλέφωνό σας.

Η Mailjet (email) και οι HetrixTools, Healthchecks.io και GlitchTip (έλεγχος ότι το σύστημα λειτουργεί) δεν παίρνουν τα στοιχεία σας.

Οι διανομείς μπορούν να αφήσουν σημείωση για ένα μέρος, π.χ. πού είναι η είσοδος. Οι σημειώσεις αφορούν το μέρος, ποτέ το πρόσωπο. Μια σημείωση διαγράφεται αν περάσουν {{addressNoteRetentionDays}} χωρίς να τη σημειώσει κάποιος διανομέας ως χρήσιμη.

## Πόσο τα κρατάμε

- **Τα στοιχεία σας σε μια παραγγελία:** {{customerDetailsRetentionMonths}} αφού ολοκληρωθεί. Μετά μένει μόνο η γειτονιά, μαζί με το ιστορικό της διανομής. Αν ένα παράπονο ή πρόβλημα είναι ακόμη ανοιχτό, περιμένουμε να κλείσει.
- **Ερώτηση τιμής που δεν έγινε παραγγελία:** {{unusedQuoteRetentionDays}}.
- **Τα στοιχεία σας στους αποθηκευμένους πελάτες ενός καταστήματος:** {{savedCustomerRetentionMonths}} χωρίς νέα παραγγελία.
- **Το κείμενο και οι φωτογραφίες ενός παραπόνου ή προβλήματος:** {{caseTextRetentionMonths}} αφού κλείσει.
- **Αντίγραφα ασφαλείας:** ό,τι διαγράφουμε μένει σε αυτά για περίπου δύο μήνες ακόμη. Κρατάμε και μηνιαία αντίγραφα για 5 χρόνια, χωρίς στοιχεία πελατών.
- **Αρχεία καταγραφής των διακομιστών:** 30 ημέρες. Μπορεί να έχουν τη διεύθυνση IP σας, αν ανοίξετε αυτή τη σελίδα.

## Τι μπορείτε να ζητήσετε

Μπορείτε να ζητήσετε να δείτε, να διορθώσουμε ή να διαγράψουμε τα στοιχεία σας, να πάρετε αντίγραφο ή να αντιταχθείτε στη χρήση τους. Καλέστε στο {{privacyPhone}} ή γράψτε στο {{privacyEmail}}. Πρώτα καλούμε τον αριθμό της παραγγελίας, για να βεβαιωθούμε ότι είστε εσείς. Απαντάμε μέσα σε έναν μήνα.

Αν ζητήσετε διαγραφή, σας διαγράφουμε και από τους αποθηκευμένους πελάτες όλων των καταστημάτων. Τους λέμε ότι διαγράφηκε ένας πελάτης, όχι ποιος. Αν μια παραγγελία είναι στον δρόμο ή έχει ανοιχτό παράπονο, διαγράφουμε τα στοιχεία της μόλις αυτό τελειώσει.

Αν δεν μείνετε ικανοποιημένοι από την απάντησή μας, μπορείτε να κάνετε καταγγελία στην Αρχή Προστασίας Δεδομένων Προσωπικού Χαρακτήρα, στο [www.dpa.gr](https://www.dpa.gr).

## Ποιοι είμαστε

{{privacyControllerName}}, {{privacyControllerAddress}}. Τηλέφωνο {{privacyPhone}}, email {{privacyEmail}}.
`

const CUSTOMER_EN = `# Privacy notice for customers

We are {{privacyControllerName}}, a workers' cooperative that delivers orders by moped. The restaurant you ordered from gave us your details so that we can bring you your order. This page says what we keep and for how long.

## What we keep

- Your name, phone, address, floor and doorbell.
- Notes for the delivery, what you ordered and what it cost.
- What happened with the delivery: when, by whom, and any complaint or problem.

## Why

We need your details to bring you the order you asked for. We keep them a little longer in case there is a problem or a complaint. The record of the delivery stays because riders are paid from it.

In legal terms (Article 6 of the GDPR): we need them to carry out the delivery you asked for, and afterwards we have a legitimate interest in solving problems and checking riders' pay.

## Who sees them

- **The restaurant.** It may also save your details for your next order.
- **The restaurant's own order system**, if it has connected one to us. It receives updates about your order, with what the restaurant already knows.
- **Riders.** A rider who is offered your order receives the address before accepting. Only the rider who accepts gets your name, phone, doorbell and notes, and only until the delivery ends.
- **The cooperative's admins**, to help with the order and to answer you.
- **Companies that work for us.** Hetzner hosts our servers and OVHcloud our backups, in the European Union. Google carries the offer to the rider's phone, with only the neighbourhood of the delivery, and provides the map there. It may process data outside the European Union. If the rider opens a navigation app, that app gets the point of your door, not your name or phone.

Mailjet (email), HetrixTools, Healthchecks.io and GlitchTip (checks that the system works) do not get your details.

Riders may leave a note about a place, such as where the entrance is. Notes are about the place, never about the person. A note is deleted if {{addressNoteRetentionDays}} pass and no rider has marked it as useful.

## How long we keep them

- **Your details on an order:** {{customerDetailsRetentionMonths}} after it ends. Then only the neighbourhood stays, with the record of the delivery. If a complaint or problem is still open, we wait until it closes.
- **A price request that never became an order:** {{unusedQuoteRetentionDays}}.
- **Your details in a restaurant's saved customers:** {{savedCustomerRetentionMonths}} without a new order.
- **The text and photos of a complaint or problem:** {{caseTextRetentionMonths}} after it closes.
- **Backups:** what we erase stays in them for about two more months. We also keep monthly copies for 5 years, with no customer details.
- **Server logs:** 30 days. They may hold your internet address if you open this page.

## What you can ask for

You can ask to see, correct or delete your details, get a copy, or object to us using them. Call {{privacyPhone}} or write to {{privacyEmail}}. We call the number on the order first, to check that it is you. We answer within one month.

If you ask us to delete them, we also delete you from every restaurant's saved customers. We tell those restaurants that a customer was deleted, not who. If an order is on its way or has an open complaint, we delete its details once that ends.

If you are not happy with our answer, you can complain to the Hellenic Data Protection Authority at [www.dpa.gr](https://www.dpa.gr).

## Who we are

{{privacyControllerName}}, {{privacyControllerAddress}}. Phone {{privacyPhone}}, email {{privacyEmail}}.
`

// `Record<EnumPrivacyNoticeAudience, ...>` needs an entry for every audience, so a new one fails typecheck here.
export const FIRST_NOTICE_DRAFTS: Record<EnumPrivacyNoticeAudience, NoticeText> = {
  RIDER: { contentEl: RIDER_EL, contentEn: RIDER_EN },
  RESTAURANT: { contentEl: RESTAURANT_EL, contentEn: RESTAURANT_EN },
  CUSTOMER: { contentEl: CUSTOMER_EL, contentEn: CUSTOMER_EN },
}
