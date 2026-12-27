// Spec 0054 (row 47): the Greek of every sentence in en.ts, key for key. Drafted by Claude during the
// build; a Greek speaking member checks it (docs/translations/greek-review.md) before go live.
// Wording rules (AC-10): plain everyday Greek, the polite plural, never the familiar singular;
// "διανομέας" for rider, "κατάστημα" for restaurant, "συνεταιρισμός" for the co-op; no Greeklish.
// Times use the `clock` formatter (24 hour, Athens), never the raw ISO text the English record keeps; money
// uses `money` ("3,50 €") and a distance `decimal` ("1,2"), where the English record keeps raw cents.
import { Translations } from './en'

// `: Translations` makes TypeScript refuse this object if a key of en.ts is missing or extra.
export const el: Translations = {
  server: {
    event: {
      CREATED:
        'Η παραγγελία {{deliveryId}} δημιουργήθηκε από το κατάστημα {{partnerId}}, έτοιμη στις {{readyAt, clock}}',
      CREATED_BUSY:
        'Η παραγγελία {{deliveryId}} δημιουργήθηκε από το κατάστημα {{partnerId}}, έτοιμη στις {{readyAt, clock}}, λειτουργία φόρτου +{{busyMinutes}} λεπτά',
      // Spec 0112.
      WEATHER_SUPPLEMENT_ADDED:
        'Προσαύξηση κακοκαιρίας: {{percent}}%, {{amount, money}} ($t(server.enum.harshWeather.{{weather}}))',
      WEATHER_SUPPLEMENT_ADDED_OTHER: 'Προσαύξηση κακοκαιρίας: {{percent}}%, {{amount, money}}',
      BOX_SIZE_ASSUMED:
        'Δεν δόθηκε μέγεθος κουτιού, οπότε μετρά ως $t(server.enum.boxSize.{{size}}) ({{units}} μονάδες), η προεπιλογή του συνεταιρισμού',
      BOX_SIZE_CHANGED_BY_RESTAURANT:
        'Το κατάστημα άλλαξε το μέγεθος κουτιού από $t(server.enum.boxSize.{{fromSize}}) ({{fromUnits}} μονάδες) σε $t(server.enum.boxSize.{{toSize}}) ({{toUnits}} μονάδες)',
      BOX_SIZE_CONFIRMED_BY_RESTAURANT:
        'Το κατάστημα επιβεβαίωσε το μέγεθος κουτιού: $t(server.enum.boxSize.{{size}}) ({{units}} μονάδες)',
      BOX_SIZE_SET_BY_SPLIT:
        'Ο διαχειριστής {{adminId}} όρισε το μέγεθος σε $t(server.enum.boxSize.{{size}}) με τον διαχωρισμό (ήταν $t(server.enum.boxSize.{{wasSize}}))',
      BOX_SIZE_CONFIRMED_BY_SPLIT:
        'Ο διαχειριστής {{adminId}} επιβεβαίωσε το μέγεθος $t(server.enum.boxSize.{{size}}) ({{units}} μονάδες) με τον διαχωρισμό',
      BOX_OVER_CAPACITY_CONFIRMED:
        'Ο/Η {{admin}} επιβεβαίωσε την ανάθεση αυτής της παραγγελίας ({{deliveryUnits}} μονάδες) σε διανομέα που ήδη μεταφέρει {{heldUnits}} από {{boxUnits}} μονάδες, {{totalUnits}} συνολικά',
      BOX_OVER_CAPACITY_CONFIRMED_UNNAMED:
        'Ένας διαχειριστής επιβεβαίωσε την ανάθεση αυτής της παραγγελίας ({{deliveryUnits}} μονάδες) σε διανομέα που ήδη μεταφέρει {{heldUnits}} από {{boxUnits}} μονάδες, {{totalUnits}} συνολικά',
      READY_DELAYED: '+{{minutes}} λεπτά, έτοιμη στις {{readyAt, clock}}',
      FOOD_READY: 'Το φαγητό ήταν έτοιμο στις {{at, clock}}',

      OFFERED: 'Προτάθηκε στον διανομέα {{courierId}}, {{deadline}}{{extras}}',
      ADMIN_OFFERED: 'Ο διαχειριστής πρότεινε την παραγγελία στον διανομέα {{courierId}}',
      ADMIN_OFFERED_WITH_NOTE: 'Ο διαχειριστής πρότεινε την παραγγελία στον διανομέα {{courierId}}: {{note}}',
      OFFER_WITHDRAWN_BY_ADMIN: 'Ο διαχειριστής {{admin}} απέσυρε την πρόταση προς τον διανομέα {{courierId}}',
      OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON:
        'Ο διαχειριστής {{admin}} απέσυρε την πρόταση προς τον διανομέα {{courierId}}: {{note}}',
      NO_COURIER_AVAILABLE:
        'Κανένας διανομέας διαθέσιμος· η παραγγελία περιμένει και θα προταθεί ξανά μόλις βρεθεί κάποιος',
      NO_COURIER_AVAILABLE_SKIPPING:
        'Κανένας άλλος διανομέας διαθέσιμος· δεν προτείνεται ξανά {{skipped, list}}. Θα προταθεί ξανά μόλις βρεθεί διανομέας ή περάσει αυτή η ώρα',
      NO_COURIER_AVAILABLE_WITHDRAWN:
        'Κανένας άλλος διανομέας διαθέσιμος· δεν προτείνεται ξανά {{skipped, list}}. Θα προταθεί ξανά μόλις βρεθεί άλλος διανομέας',
      OFFER_EXPIRED_AFTER: 'Η πρόταση έληξε μετά από {{seconds}} δευτ.',
      OFFER_EXPIRED_AFTER_STACK:
        'Η πρόταση έληξε μετά από {{seconds}} δευτ. (μία από δύο παραγγελίες που προτάθηκαν μαζί)',
      RIDER_WENT_OFFLINE: 'Ο διανομέας αποσυνδέθηκε',
      RIDER_WENT_OFFLINE_STACK: 'Ο διανομέας αποσυνδέθηκε (μία από δύο παραγγελίες που προτάθηκαν μαζί)',
      DISPATCH_STOP_OFFER_ENDED: 'Έληξε: παύση διανομών ($t(server.enum.dispatchStopReason.{{reason}}))',
      DISPATCH_STOP_OFFER_ENDED_STACK:
        'Έληξε: παύση διανομών ($t(server.enum.dispatchStopReason.{{reason}})) (μία από δύο παραγγελίες που προτάθηκαν μαζί)',
      ACCEPTED: 'Ο διανομέας {{courierId}} αποδέχτηκε την παραγγελία {{deliveryId}}',
      ACCEPTED_AUTOMATICALLY: 'Ο διανομέας {{courierId}} αποδέχτηκε την παραγγελία {{deliveryId}} (αυτόματη αποδοχή)',
      ACCEPTED_TOGETHER:
        'Ο διανομέας {{courierId}} αποδέχτηκε την παραγγελία {{deliveryId}}, που προτάθηκε μαζί με την παραγγελία {{otherDeliveryId}}',
      ACCEPTED_TOGETHER_AUTOMATICALLY:
        'Ο διανομέας {{courierId}} αποδέχτηκε την παραγγελία {{deliveryId}}, που προτάθηκε μαζί με την παραγγελία {{otherDeliveryId}} (αυτόματη αποδοχή)',
      ACCEPTED_BY_SWEEP:
        'Ο διανομέας {{courierId}} αποδέχτηκε την παραγγελία {{deliveryId}} ως μία από δύο παραγγελίες που προτάθηκαν μαζί· ολοκληρώθηκε από τον έλεγχο του λεπτού',
      ACCEPTED_ALONE_BY_SWEEP:
        'Ο διανομέας {{courierId}} αποδέχτηκε την παραγγελία {{deliveryId}}· ολοκληρώθηκε από τον έλεγχο του λεπτού',
      ACCEPTED_BY_ADMIN: 'Ο διαχειριστής {{admin}} αποδέχτηκε την παραγγελία {{deliveryId}} για τον διανομέα {{courierId}}',
      ACCEPT_GIVEN_BACK:
        'Ο διανομέας {{courierId}} αποδέχτηκε, αλλά η αποδοχή δεν ολοκληρώθηκε ($t(server.enum.acceptGivenBackReason.{{reason}}))· η παραγγελία περιμένει ξανά διανομέα',
      REJECTED: 'Ο διανομέας {{courierId}} απέρριψε την παραγγελία {{deliveryId}}',
      REJECTED_TOGETHER:
        'Ο διανομέας {{courierId}} απέρριψε την παραγγελία {{deliveryId}}, που προτάθηκε μαζί με την παραγγελία {{otherDeliveryId}}',

      MARKED_DISPATCHED: 'Ο διανομέας {{courierId}} ξεκίνησε για το κατάστημα (παραγγελία {{deliveryId}})',
      ARRIVED_AT_PICKUP:
        'Ο διανομέας {{courierId}} έφτασε στο κατάστημα (παραγγελία {{deliveryId}})$t(server.enum.arrivalHow.{{how}})',
      MARKED_PICKED_UP: 'Ο διανομέας {{courierId}} παρέλαβε την παραγγελία {{deliveryId}}',
      MARKED_ON_THE_WAY: 'Ο διανομέας {{courierId}} είναι καθ’ οδόν προς τον πελάτη (παραγγελία {{deliveryId}})',
      ARRIVED_AT_DROPOFF:
        'Ο διανομέας {{courierId}} έφτασε στον πελάτη (παραγγελία {{deliveryId}})$t(server.enum.arrivalHow.{{how}})',
      MARKED_DELIVERED: 'Ο διανομέας {{courierId}} παρέδωσε την παραγγελία {{deliveryId}}',
      TAP_TOO_LATE:
        'Καμία μετάβαση από {{fromStatus}} με {{eventType}}· το βήμα του διανομέα έφτασε αφού είχε ήδη αλλάξει η παραγγελία',
      TRANSITION_FAILED: '{{note}}',
      DROPPED_OFF_BY_ADMIN: '{{admin}} το σημείωσε παραδομένο για τον διανομέα: {{note}}',
      ADMIN_FINISH_TOO_LATE: 'Η ολοκλήρωση από {{admin}} έφτασε αφού η παραγγελία είχε αλλάξει.',

      HANDED_BACK: 'Επιστράφηκε μέσα στο δωρεάν διάστημα',
      HAND_BACK_REFUSED: 'Η επιστροφή δεν έγινε: η παραγγελία είχε ήδη αλλάξει',
      LEFT_AFTER_WAIT: 'Έφυγε από το κατάστημα αφού περίμενε πέρα από το όριο',
      LEAVE_REFUSED: 'Η αποχώρηση δεν έγινε: η παραγγελία είχε ήδη αλλάξει',
      COURIER_PAID_FOR_WAIT:
        'Ο διανομέας {{courierId}} πληρώθηκε {{amount, money}}: αναμονή {{minutes}} λεπτών με {{centsPerMinute, money}} το λεπτό· αναμονή {{waitOf}}',
      COURIER_PAID_FOR_WAIT_NOTE:
        'Ο διανομέας {{courierId}} πληρώθηκε {{amount, money}}: {{note}}· αναμονή {{waitOf}}',

      CANCELED_BY_PARTNER:
        'Η παραγγελία {{deliveryId}} ακυρώθηκε από το κατάστημα {{partnerId}} (ακύρωση από: $t(server.enum.cancelledBy.{{cancelledBy}}))',
      CANCELED_BY_ADMIN:
        'Ο διαχειριστής ακύρωσε την παραγγελία (ακύρωση από: $t(server.enum.cancelledBy.{{cancelledBy}}))',
      CANCELED_BY_ADMIN_WITH_NOTE:
        'Ο διαχειριστής ακύρωσε την παραγγελία (ακύρωση από: $t(server.enum.cancelledBy.{{cancelledBy}})): {{note}}',
      CANCELLATION_PAY:
        'Ο διανομέας {{courierId}} πληρώθηκε {{amount, money}} με τον κανόνα {{policy}} για ακύρωση από $t(server.enum.cancelledBy.{{cancelledBy}})',
      FOOD_RETURNED: 'Το φαγητό επιστράφηκε στο κατάστημα',
      FOOD_RETURNED_BY_ADMIN: '{{admin}} σημείωσε ότι το φαγητό επιστράφηκε: {{note}}',
      FOOD_NOT_RETURNED_BY_ADMIN: '{{admin}} σημείωσε ότι το φαγητό δεν επιστράφηκε: {{note}}',

      ADMIN_NOTE: '{{note}}',
      RIDER_NOTE: '{{note}}',

      REASSIGNED:
        'Ο διαχειριστής μετέφερε την παραγγελία από τον διανομέα {{droppedCourierId}} στον διανομέα {{newCourierId}}· ο κανόνας πληρωμής {{policy}} δίνει {{amount, money}} στον διανομέα που την έχασε (αποζημίωση {{awardId}})',
      REASSIGNED_WITH_NOTE:
        'Ο διαχειριστής μετέφερε την παραγγελία από τον διανομέα {{droppedCourierId}} στον διανομέα {{newCourierId}}· ο κανόνας πληρωμής {{policy}} δίνει {{amount, money}} στον διανομέα που την έχασε: {{note}} (αποζημίωση {{awardId}})',

      DISPATCH_STOP_RETURNED: 'Παύση διανομών ($t(server.enum.dispatchStopReason.{{reason}}))',

      REMOVAL_REQUESTED: 'Αίτημα αποδέσμευσης: {{labelEl}}',
      REMOVAL_WITHDRAWN: 'Το αίτημα αποδέσμευσης αποσύρθηκε: {{labelEl}}',
      REMOVAL_DECLINED: 'Το αίτημα αποδέσμευσης απορρίφθηκε: {{labelEl}}',
      REMOVAL_APPROVED: 'Η αποδέσμευση εγκρίθηκε: {{labelEl}}',
      REMOVAL_APPROVED_AFTER_PICKUP: 'Η αποδέσμευση εγκρίθηκε μετά την παραλαβή, η παραγγελία ακυρώθηκε: {{labelEl}}',
      REMOVAL_CANCELLED_AFTER_PICKUP: 'Ακυρώθηκε επειδή εγκρίθηκε αποδέσμευση μετά την παραλαβή: {{labelEl}}',
      REMOVAL_APPROVAL_FAILED: 'Η έγκριση δεν έγινε: η παραγγελία είχε ήδη αλλάξει ({{labelEl}})',
      COURIER_PAID_FOR_REMOVAL:
        'Ο διανομέας {{courierId}} πληρώθηκε {{amount, money}} με τον κανόνα {{policy}}: {{labelEl}}· αποδέσμευση {{requestId}}',
      PARTNER_CHARGED_FOR_REMOVAL:
        'Χρέωση καταστήματος {{amount, money}}: {{labelEl}}· αποδέσμευση {{requestId}}',
      COURIER_PAID_FOR_RETURN_TRIP:
        'Ο διανομέας {{courierId}} πληρώθηκε {{amount, money}} για τη διαδρομή επιστροφής στο κατάστημα',
      COURIER_PAID_FOR_DISPATCH_STOP:
        'Ο διανομέας {{courierId}} πληρώθηκε {{amount, money}} με τον κανόνα {{policy}} για διανομή που επέστρεψε σε αναμονή λόγω παύσης διανομών (αποζημίωση {{awardId}})',
      COURIER_PAID_FOR_REASSIGNMENT:
        'Ο διανομέας {{courierId}} πληρώθηκε {{amount, money}} με τον κανόνα {{policy}} για διανομή που μεταφέρθηκε σε άλλον διανομέα (αποζημίωση {{awardId}})',
      COURIER_PAY_SETTLED:
        'Η αποζημίωση {{awardId}} ({{amount, money}}) του διανομέα {{courierId}} συμψηφίστηκε: παρέδωσε ο ίδιος την παραγγελία, άρα μετράει στην αμοιβή της',

      SPLIT_REQUESTED:
        'Ο διανομέας ζήτησε διαχωρισμό της παραγγελίας: {{count}} κουτιά: {{sizes, list}} (διαχωρισμός {{splitId}})',
      SPLIT_LEFT:
        'Ο διανομέας έφυγε μετά από {{minutes}} λεπτά χωρίς απάντηση στον διαχωρισμό {{splitId}}· η παραγγελία επιστρέφει στο κατάστημα για να σταλεί ξανά',
      SPLIT_LEFT_CANCELLED:
        'Ακυρώθηκε: δεν χωρούσε σε ένα κουτί και ο συντονισμός δεν τη χώρισε εγκαίρως. Στείλτε την ξανά με τα σωστά μεγέθη.',
      SPLIT_REFUSED: 'Ο διαχειριστής {{adminId}} απέρριψε τον διαχωρισμό {{splitId}}: χωράει σε ένα κουτί',
      SPLIT_CONFIRMED:
        'Ο διαχειριστής {{adminId}} χώρισε την παραγγελία (διαχωρισμός {{splitId}}): {{count}} κουτιά: {{sizes, list}}· αυτό είναι το σκέλος {{legNumber}} από {{legCount}}, νέα σκέλη {{newLegIds}}',
      SPLIT_VOIDED: 'Το αίτημα διαχωρισμού {{splitId}} έκλεισε: η παραγγελία προχώρησε πριν απαντήσει ο συντονισμός',
      SPLIT_LEG_CREATED:
        'Σκέλος {{legNumber}} από τον διαχωρισμό {{splitId}}, μέγεθος $t(server.enum.boxSize.{{size}})',
      SPLIT_LEG_CREATED_BY_ADMIN:
        'Σκέλος {{legNumber}} από τον διαχωρισμό {{splitId}} (διαχειριστής {{adminId}}), μέγεθος $t(server.enum.boxSize.{{size}})',
      PARTNER_CHARGED_FOR_SPLIT:
        'Χρέωση καταστήματος {{amount, money}}, η αμοιβή του διανομέα αυτού του σκέλους, για τον διαχωρισμό {{splitId}}',
      SPLIT_LEG_CHARGE_VOIDED:
        'Η χρέωση του καταστήματος για το σκέλος, {{amount, money}}, ακυρώθηκε: δεν έμεινε διανομέας σε αυτό το σκέλος',
      COURIER_PAID_FOR_SPLIT_WAIT:
        'Ο διανομέας {{courierId}} πληρώθηκε {{amount, money}}: αναμονή {{minutes}} λεπτών όσο ο συντονισμός χώριζε την παραγγελία, με {{centsPerMinute, money}} το λεπτό· διαχωρισμός {{splitId}}',

      REVIEW_REQUESTED: 'Αίτημα επανεξέτασης: $t(server.enum.reviewTopic.{{topic}})',
      REVIEW_ANSWERED: 'Απάντηση στην επανεξέταση: $t(server.enum.reviewOutcome.{{outcome}})',
      COURIER_PAID_FOR_REVIEW:
        'Ο διανομέας {{courierId}} πληρώθηκε {{amount, money}} για την επανεξέταση {{reviewId}}',

      DROPOFF_MOVED_BY_RIDER:
        'Ο διανομέας μετακίνησε το σημείο παράδοσης κατά {{metres}} μ., από {{from}} σε {{to}}· $t(server.enum.savedCustomerOutcome.{{outcome}})',
      DROPOFF_MOVED_BY_RESTAURANT:
        'Το κατάστημα μετακίνησε το σημείο παράδοσης κατά {{metres}} μ., από {{from}} σε {{to}}',

      PRODUCT_REPORTED:
        'Αναφορά για $t(server.enum.productReportKind.{{kind}}) ($t(server.enum.productReportSource.{{source}}))',
      PRODUCT_REPORTED_ITEM:
        'Αναφορά για $t(server.enum.productReportKind.{{kind}}): {{itemName}} ($t(server.enum.productReportSource.{{source}}))',
      PRODUCT_REPORT_RESOLVED: 'Η αναφορά επιλύθηκε ($t(server.enum.productReportKind.{{kind}}))',
      ADD_ON_JOINED:
        'Η παραγγελία {{addOnId}} προστέθηκε σε αυτή τη δουλειά ως μία ακόμα παραγγελία στον δρόμο· ο διανομέας {{courierId}} έχει αναλάβει και τις δύο',
      ADD_ON_LEFT: 'Η παραγγελία {{addOnId}} βγήκε από αυτή τη δουλειά· ο διανομέας {{courierId}} δεν την έχει πια',
      TIP_CHANGED_BY_RESTAURANT: 'Το κατάστημα άλλαξε το φιλοδώρημα από {{oldTip, money}} σε {{newTip, money}}',

      CANCELLATION_CORRECTED: 'Διόρθωση ακύρωσης, από: $t(server.enum.cancelledBy.{{from}}), σε: $t(server.enum.cancelledBy.{{to}}). {{note}}',
      CANCELLATION_CORRECTED_CHARGE_ADDED:
        'Διόρθωση ακύρωσης, από: $t(server.enum.cancelledBy.{{from}}), σε: $t(server.enum.cancelledBy.{{to}}). Χρέωση καταστήματος {{amount, money}} (χρέωση {{chargeId}}): {{note}}',
      CANCELLATION_CORRECTED_CHARGE_WAIVED:
        'Διόρθωση ακύρωσης, από: $t(server.enum.cancelledBy.{{from}}), σε: $t(server.enum.cancelledBy.{{to}}). Η χρέωση του καταστήματος, {{amount, money}}, αναιρέθηκε (χρέωση {{chargeId}}): {{note}}',
      CANCELLATION_CORRECTED_CHARGE_PUT_BACK:
        'Διόρθωση ακύρωσης, από: $t(server.enum.cancelledBy.{{from}}), σε: $t(server.enum.cancelledBy.{{to}}). Η χρέωση του καταστήματος, {{amount, money}}, ισχύει ξανά (χρέωση {{chargeId}}): {{note}}',
      PARTNER_CHARGE_WAIVED:
        'Η χρέωση του καταστήματος για $t(server.enum.partnerChargeReason.{{chargeReason}}), {{amount, money}}, αναιρέθηκε (χρέωση {{chargeId}}): {{note}}',
      PARTNER_CHARGE_PUT_BACK:
        'Η χρέωση του καταστήματος για $t(server.enum.partnerChargeReason.{{chargeReason}}), {{amount, money}}, ισχύει ξανά (χρέωση {{chargeId}}): {{note}}',

      SEEDED_COMPLETED: 'Ολοκληρωμένη παραγγελία δοκιμής',
      SEEDED_REASSIGNMENT: 'Δοκιμαστική μεταφορά παραγγελίας',
    },

    eventPart: {
      OFFER_DEADLINE: 'απάντηση έως τις {{at, clock}}',
      OFFER_NO_DEADLINE: 'χωρίς προθεσμία',
      OFFER_MOVED_BY_ADMIN: '· ο διαχειριστής τη μετέφερε από την ανοιχτή πρόταση προς τον διανομέα {{courierId}}',
      TIMING_TRAVEL_UNKNOWN: ', έτοιμη στις {{readyAt, clock}}, άγνωστος χρόνος διαδρομής',
      TIMING_TRAVEL:
        ', έτοιμη στις {{readyAt, clock}}, διαδρομή ~{{travelMinutes}} λεπτά, περιθώριο {{leadMinutes}} λεπτά',
      TIMING_LEAD: ', έτοιμη στις {{readyAt, clock}}, περιθώριο {{leadMinutes}} λεπτά',
      STACK_PAIRED: '· προτάθηκε μαζί με την παραγγελία {{otherDeliveryId}}, στάσεις: {{stops, comma}}',
      ADD_ON:
        '· προτάθηκε ως μία ακόμα παραγγελία στον δρόμο, μαζί με τη δουλειά της παραγγελίας {{jobId}}{{figures}}, στάσεις: {{stops, comma}}{{calm}}{{why}}',
      ADD_ON_FIGURES: ' (+{{extraKm, decimal}} χλμ., +{{extraMinutes}} λεπτά)',
      ADD_ON_CARRYING_FOOD:
        '· ο διανομέας μεταφέρει φαγητό, οπότε διπλάσιος χρόνος απάντησης και χωρίς επίμονο κουδούνισμα',
      ADD_ON_FREE_RIDER_FOUND:
        '· βρέθηκε ελεύθερος διανομέας, και ο συνεταιρισμός προτείνει επιπλέον παραγγελία όποτε χωράει',
      ADD_ON_NO_FREE_RIDER: '· δεν βρέθηκε ελεύθερος διανομέας',
      STOP_PICKUP: 'παραλαβή {{shortId}}',
      STOP_DROPOFF: 'παράδοση {{shortId}}',
      BOX: '$t(server.enum.boxSize.{{size}})',
      SKIPPED_UNTIL: 'στον διανομέα {{courierId}} έως τις {{until, clock}}',
      SKIPPED_FOR_GOOD: 'στον διανομέα {{courierId}} (η πρόταση αποσύρθηκε)',
    },

    enum: {
      boxSize: { SMALL: 'Μικρό', MEDIUM: 'Μεσαίο', LARGE: 'Μεγάλο' },
      dayWord: { ONE: 'ημέρα', MANY: 'ημέρες' },
      cancelledBy: {
        RESTAURANT: 'το κατάστημα',
        CUSTOMER: 'τον πελάτη',
        COOP: 'τον συνεταιρισμό',
        // Spec 0110: an old order that never recorded who cancelled.
        UNKNOWN: 'άγνωστο',
      },
      // Spec 0110: what a restaurant's charge was for.
      partnerChargeReason: {
        CANCELLATION: 'ακύρωση',
        WAITING: 'αναμονή διανομέα',
        REMOVAL: 'αποδέσμευση διανομέα',
        SPLIT_LEG: 'επιπλέον σκέλος',
      },
      // Spec 0112.
      harshWeather: { RAIN: 'βροχή', WIND: 'άνεμος', COLD_SNOW: 'κρύο ή χιόνι', HEAT: 'ζέστη', OTHER: 'άλλο' },
      dispatchStopReason: { HEAT: 'καύσωνας', STORM: 'καταιγίδα', OTHER: 'άλλοι λόγοι' },
      // Row 387: why a rider went Offline during a shift.
      riderOfflineCause: {
        RIDER: 'το επιλέξατε εσείς',
        ADMIN: 'σας όρισε εκτός σύνδεσης ένας διαχειριστής',
        CUT_OFF: 'οι συνδέσεις σας έκλεισαν λόγω αλλαγής κωδικού',
        LAST_CALL_ACCEPTED: 'μετά την «Τελευταία παραγγελία» σας',
        SYSTEM_START: 'σας όρισε εκτός σύνδεσης το σύστημα',
        DEACTIVATED: 'ο συνεταιρισμός απενεργοποίησε τον λογαριασμό σας',
      },
      acceptGivenBackReason: {
        STOPPED: 'παύση διανομών',
        FAILING: 'δεν ολοκληρώθηκε μέσα σε δέκα λεπτά',
        SOS: 'ο διανομέας είναι σε SOS',
        DEACTIVATED: 'ο διανομέας απενεργοποιήθηκε',
      },
      arrivalHow: { DETECTED: ' (εντοπίστηκε από την εφαρμογή)', TAPPED: ' (πατήθηκε από τον διανομέα)' },
      savedCustomerOutcome: {
        UPDATED: 'ο αποθηκευμένος πελάτης ενημερώθηκε',
        NONE: 'δεν υπάρχει αποθηκευμένος πελάτης',
        CHANGED_SINCE: 'ο αποθηκευμένος πελάτης δεν άλλαξε: το κατάστημα μετακίνησε το σημείο μετά την παραγγελία',
      },
      reviewTopic: { OFFER: 'μια πρόταση', PAY: 'την αμοιβή', OTHER: 'κάτι άλλο' },
      reviewOutcome: { STANDS: 'η απόφαση ισχύει', CHANGED: 'η απόφαση άλλαξε' },
      productReportKind: { WRONG_ITEM: 'λάθος προϊόν', MISSING_ITEM: 'προϊόν που λείπει' },
      productReportSource: { COURIER: 'από τον διανομέα', PARTNER: 'από το κατάστημα', ADMIN: 'από τον συνεταιρισμό' },
      deliveryIssueReason: {
        WRONG_ADDRESS: 'Λάθος διεύθυνση',
        NO_SIGNAL: 'Χωρίς ίντερνετ, GPS ή σήμα',
        ORDER_HANDED: 'Η παραγγελία δόθηκε στον πελάτη',
        FOOD_NOT_READY: 'Δηλώθηκε έτοιμη αλλά δεν ήταν',
        OTHER: 'Άλλο',
      },
      deliveryStatus: {
        CREATED: 'δημιουργήθηκε',
        ASSIGNING_COURIER: 'αναζήτηση διανομέα',
        ACCEPTED: 'έγινε αποδεκτή',
        DISPATCHED: 'καθ’ οδόν προς το κατάστημα',
        COURIER_ARRIVED_AT_PICKUP_LOCATION: 'στο κατάστημα',
        PICKED_UP: 'παραλήφθηκε',
        ON_THE_WAY: 'καθ’ οδόν προς τον πελάτη',
        COURIER_ARRIVED_AT_DROPOFF_LOCATION: 'στον πελάτη',
        DROPPED_OFF: 'παραδόθηκε',
        CANCELED: 'ακυρώθηκε',
        FAILED: 'απέτυχε',
      },
    },

    error: {
      // Row 292: a restaurant's own order, past restaurantHistoryDays.
      ORDER_OLDER_THAN_HISTORY:
        'Η παραγγελία είναι παλαιότερη από {{days}} $t(server.enum.dayWord.{{unit}}). Ο συνεταιρισμός μπορεί να τη βρει για εσάς.',
      API_KEY_DOES_NOT_WORK: 'Αυτό το κλειδί API δεν λειτουργεί. Ζητήστε νέο από τον συνεταιρισμό.',
      API_KEY_IN_URL: 'Στείλτε το κλειδί API στην κεφαλίδα x-api-key, όχι στη διεύθυνση.',
      CREDENTIALS_CHANGED: 'Ο κωδικός πρόσβασης ή το email σύνδεσής σας άλλαξε. Συνδεθείτε ξανά.',
      RESET_BY_EMAIL_OFF:
        'Η επαναφορά μέσω email δεν έχει ρυθμιστεί ακόμα. Ζητήστε από τον συνεταιρισμό να ορίσει νέο κωδικό πρόσβασης.',
      RESET_CODE_REFUSED: 'Ο κωδικός επαναφοράς είναι λάθος ή έχει λήξει. Ζητήστε νέο.',
      RESET_PASSWORD_LENGTH: 'Ο νέος κωδικός πρόσβασης πρέπει να έχει 8 έως 72 χαρακτήρες.',
      COMPLAINT_PHOTO_TYPE: 'Η φωτογραφία πρέπει να είναι εικόνα JPEG ή PNG.',
      COMPLAINT_PHOTO_UNREADABLE: 'Η φωτογραφία δεν διαβάστηκε. Δοκιμάστε μια άλλη.',
      COMPLAINT_FINDING: 'Επιλέξτε εύρημα.',
      COMPLAINT_UPHELD_NOTE: 'Μια βάσιμη καταγγελία χρειάζεται σημείωμα με την αιτία.',
      COMPLAINT_NOTE_LENGTH: 'Γράψτε το σημείωμα σε 1 έως 1000 χαρακτήρες.',
      COMPLAINT_REPLY_LENGTH: 'Γράψτε την απάντησή σας με 1 έως 1000 χαρακτήρες.',
      COMPLAINT_TEXT_LENGTH: 'Γράψτε το παράπονο με 1 έως 1000 χαρακτήρες.',
      COMPLAINT_WITHDRAW_REASON_LENGTH: 'Γράψτε γιατί αποσύρεται το παράπονο, με 1 έως 1000 χαρακτήρες.',
      COMPLAINT_NO_RIDER: 'Αυτή η παραγγελία δεν είχε διανομέα.',
      COMPLAINT_ALREADY_OPEN: 'Έχετε ήδη ανοιχτό παράπονο για αυτή την παραγγελία.',
      COMPLAINT_ORDER_NOT_ENDED: 'Μπορείτε να κάνετε παράπονο για τον διανομέα αφού παραδοθεί ή ακυρωθεί η παραγγελία.',
      COMPLAINT_RIDER_NOT_ON_ORDER: 'Αυτός ο διανομέας δεν αποδέχτηκε ποτέ αυτή την παραγγελία.',
      COMPLAINT_AWAITING_REPLY: 'Αναμένεται η απάντηση του διανομέα.',
      COMPLAINT_CLOSED: 'Αυτό το παράπονο έχει ήδη αποφασιστεί ή αποσυρθεί.',
      COMPLAINT_ALREADY_REPLIED: 'Αυτό το παράπονο έχει ήδη απάντηση.',
      COMPLAINT_NOT_AWAITING_REPLY: 'Αυτό το παράπονο δεν περιμένει απάντηση.',
      COMPLAINT_RIDER_CAN_REPLY:
        'Ο λογαριασμός του διανομέα είναι ενεργός, οπότε απαντά ο ίδιος στην εφαρμογή. Μπορείτε να γράψετε απάντηση για αυτόν μόνο αν ο λογαριασμός του απενεργοποιηθεί.',
      ACCOUNT_HOLDS_JOB: 'Ο διανομέας έχει αναλάβει μια δουλειά. Μεταφέρετέ την πρώτα.',
      ACCOUNT_IN_SOS: 'Ο διανομέας έχει ανοιχτό SOS. Κλείστε το πρώτα.',
      ACCOUNT_IS_ADMIN: 'Αυτός ο λογαριασμός είναι και διαχειριστής. Αφαιρέστε πρώτα τον ρόλο του διαχειριστή.',
      ACCOUNT_ALREADY_DEACTIVATED: 'Ο λογαριασμός του διανομέα είναι ήδη απενεργοποιημένος.',
      ACCOUNT_NOT_DEACTIVATED: 'Ο λογαριασμός του διανομέα δεν είναι απενεργοποιημένος.',
      // Spec 0078 (AC-11, AC-9).
      ACCOUNT_ERASED:
        'Τα στοιχεία του διανομέα διαγράφηκαν, οπότε ο λογαριασμός δεν ενεργοποιείται ξανά. Φτιάξτε νέο.',
      RESTAURANT_ERASED: 'Τα στοιχεία του καταστήματος διαγράφηκαν, οπότε δεν ενεργοποιείται ούτε αλλάζει. Φτιάξτε νέο.',
      RESTAURANT_NEEDS_EMAIL: 'Τα στοιχεία σύνδεσης του καταστήματος διαγράφηκαν. Δώστε νέο email για να ενεργοποιηθεί ξανά.',
      TIME_WORKED_NOT_KEPT: 'Οι ώρες αυτών των ημερών δεν κρατιούνται πια. Διαλέξτε μεταγενέστερες ημέρες.',
      ACCOUNT_NEEDS_EMAIL: 'Τα στοιχεία σύνδεσης του διανομέα διαγράφηκαν. Δώστε νέο email για να ενεργοποιηθεί ξανά ο λογαριασμός.',
      DATA_REQUEST_NOT_FOUND: 'Αυτό το αίτημα δεν υπάρχει.',
      DATA_REQUEST_PHONE: 'Γράψτε ολόκληρο τον αριθμό τηλεφώνου. Ένας αριθμός άλλης χώρας χρειάζεται τον κωδικό της χώρας.',
      DATA_REQUEST_SUBJECT: 'Πείτε ποιον αφορά το αίτημα: ένα τηλέφωνο για πελάτη, ή τον διανομέα, ή το κατάστημα.',
      DATA_REQUEST_RECEIVED_DAY: 'Η ημέρα που έφτασε το αίτημα πρέπει να είναι πραγματική ημέρα, σήμερα ή νωρίτερα.',
      DATA_REQUEST_CLOSED: 'Αυτό το αίτημα έχει κλείσει.',
      DATA_REQUEST_IDENTITY: 'Πρώτα επιβεβαιώστε ότι ελέγξατε ποιος κάνει το αίτημα.',
      DATA_REQUEST_FORMAT: 'Διαλέξτε PDF ή αρχείο δεδομένων, στα ελληνικά ή στα αγγλικά.',
      DATA_REQUEST_CONFIRM: 'Επιβεβαιώστε ότι θέλετε τη διαγραφή. Δεν αναιρείται.',
      DATA_REQUEST_NOT_ERASURE: 'Αυτό το αίτημα δεν ζητά διαγραφή.',
      DATA_REQUEST_RIDER_ACTIVE: 'Ο διανομέας είναι ακόμη μέλος. Τερματίστε πρώτα τη συμμετοχή: απενεργοποιήστε τον λογαριασμό του.',
      DATA_REQUEST_RESTAURANT_OPEN: 'Το κατάστημα είναι ακόμη ενεργό. Απενεργοποιήστε το πρώτα.',
      DATA_REQUEST_OUTCOME: 'Διαλέξτε πώς έκλεισε το αίτημα, και λόγο μόνο όταν απορρίφθηκε.',
      DATA_REQUEST_IDENTITY_WAS_CONFIRMED: 'Έχει ήδη επιβεβαιωθεί ποιος κάνει το αίτημα, οπότε διαλέξτε άλλον λόγο.',
      DATA_REQUEST_STILL_WAITING: 'Κάτι περιμένει ακόμη να διαγραφεί. Κλείστε το αίτημα ως εν μέρει ολοκληρωμένο.',
      WEBHOOK_ADDRESS_INVALID: 'Η διεύθυνση webhook πρέπει να είναι πλήρης διεύθυνση ιστού (http:// ή https://), έως 255 χαρακτήρες, χωρίς όνομα χρήστη ή κωδικό.',
      WEBHOOK_ADDRESS_NOT_HTTPS: 'Σε αυτό το σύστημα μια διεύθυνση webhook πρέπει να ξεκινά με https://.',
      WEBHOOK_ADDRESS_NOT_PUBLIC: 'Αυτή η διεύθυνση webhook δεν είναι δημόσια στο διαδίκτυο και δεν μπορεί να χρησιμοποιηθεί.',
      WEBHOOK_ADDRESS_MISSING: 'Δώστε πρώτα στο κατάστημα μια διεύθυνση webhook.',
      WEBHOOK_SIGNING_UNAVAILABLE: 'Τα μηνύματα δεν μπορούν να υπογραφούν: το κλειδί WEBHOOK_SECRET_KEY του διακομιστή λείπει ή είναι λάθος.',
      WEBHOOK_MESSAGE_NOT_FOUND: 'Αυτό το μήνυμα δεν υπάρχει.',
      WEBHOOK_MESSAGE_NOT_GIVEN_UP: 'Μόνο ένα μήνυμα που εγκαταλείφθηκε μπορεί να σταλεί ξανά.',
      // Spec 0078 (AC-22, AC-23): οι ενημερώσεις απορρήτου και τα στοιχεία του συνεταιρισμού που τυπώνουν.
      NOTICE_CHANGED: 'Κάποιος άλλος άλλαξε ή ενέκρινε αυτή την ενημέρωση στο μεταξύ. Ανοίξτε την ξανά για να δείτε το τελευταίο κείμενο.',
      NOTICE_GREEK_BLANK: 'Το ελληνικό κείμενο είναι κενό. Γράψτε και τα δύο πριν την έγκριση.',
      NOTICE_ENGLISH_BLANK: 'Το αγγλικό κείμενο είναι κενό. Γράψτε και τα δύο πριν την έγκριση.',
      NOTICE_MARKER_UNKNOWN: 'Το πεδίο {{marker}} δεν υπάρχει. Διορθώστε το ή αφαιρέστε το.',
      NOTICE_MARKER_EMPTY: 'Το πεδίο {{marker}} δεν έχει ακόμη τιμή. Συμπληρώστε το πρώτα στις Ρυθμίσεις.',
      PRIVACY_DETAIL_TOO_LONG: 'Η ρύθμιση {{setting}} μπορεί να έχει έως {{max}} χαρακτήρες.',
      PRIVACY_EMAIL_INVALID: 'Η ρύθμιση {{setting}} πρέπει να είναι διεύθυνση email, για παράδειγμα privacy@example.coop',
      PRIVACY_PHONE_INVALID: 'Η ρύθμιση {{setting}} πρέπει να είναι αριθμός τηλεφώνου: ψηφία, προαιρετικά με + μπροστά, για παράδειγμα +30 24210 12345',
      PRIVACY_DETAIL_IN_USE: 'Η ρύθμιση {{setting}} δεν μπορεί να αδειάσει όσο υπάρχει εγκεκριμένη ενημέρωση απορρήτου: οι ενημερώσεις την τυπώνουν.',
      ACCOUNT_JUST_OFFERED: 'Μόλις προτάθηκε δουλειά σε αυτόν τον διανομέα. Δοκιμάστε ξανά σε λίγο.',
      ACCOUNT_WRONG_CURRENT_PASSWORD: 'Ο τρέχων κωδικός πρόσβασης δεν είναι σωστός.',
      ACCOUNT_SAME_PASSWORD: 'Ο νέος κωδικός πρόσβασης πρέπει να διαφέρει από τον τρέχοντα.',
      ACCOUNT_TOO_MANY_TRIES: 'Πάρα πολλές λάθος προσπάθειες. Δοκιμάστε ξανά σε μία ώρα.',
      EMERGENCY_PHONE_NOT_INTERNATIONAL: 'Γράψτε τον αριθμό με + και τον κωδικό χώρας, για παράδειγμα +30 691 234 5678.',
      RIDER_DEACTIVATED: 'Ο λογαριασμός του διανομέα είναι απενεργοποιημένος.',
      RIDER_OFFLINE: 'Ο διανομέας είναι εκτός σύνδεσης, οπότε δεν μπορεί να πάρει δουλειά.',
      RIDER_HAS_JOB: 'Ο διανομέας έχει διανομή σε εξέλιξη, οπότε δεν ορίζεται εκτός σύνδεσης.',
      QUOTE_OUTSIDE_AREA: 'Η παραλαβή ή η παράδοση είναι εκτός της περιοχής που εξυπηρετεί ο συνεταιρισμός.',
      QUOTE_NO_COURIER: 'Δεν υπάρχει διαθέσιμος διανομέας αυτή τη στιγμή.',
      SETTING_NOT_NUMBER: 'Η ρύθμιση {{setting}} πρέπει να είναι αριθμός.',
      SETTING_NEGATIVE: 'Η ρύθμιση {{setting}} δεν μπορεί να είναι αρνητική.',
      SETTING_WHOLE_CENTS: 'Η ρύθμιση {{setting}} πρέπει να είναι ακέραιος αριθμός λεπτών.',
      SETTING_WHOLE_NUMBER: 'Η ρύθμιση {{setting}} πρέπει να είναι ακέραιος αριθμός.',
      SETTING_ZERO_REFUSED: 'Η ρύθμιση {{setting}} δεν μπορεί να είναι 0.',
      SETTING_MIN: 'Η ρύθμιση {{setting}} πρέπει να είναι τουλάχιστον {{min}}.',
      SETTING_MIN_OR_OFF: 'Η ρύθμιση {{setting}} πρέπει να είναι τουλάχιστον {{min}}, ή 0 για απενεργοποίηση.',
      SETTING_MAX: 'Η ρύθμιση {{setting}} πρέπει να είναι το πολύ {{max}}.',
      // Row 252: οι υπόλοιπες αρνήσεις της αποθήκευσης ρυθμίσεων.
      SETTING_NOT_BOOLEAN: 'Η ρύθμιση {{setting}} πρέπει να είναι true ή false.',
      SETTINGS_CHANGED: 'Οι ρυθμίσεις άλλαξαν στο μεταξύ και δεν αποθηκεύτηκε τίποτα. Δείτε τις νέες τιμές και αποθηκεύστε ξανά.',
      SETTING_NOT_A_CHOICE: 'Η ρύθμιση {{setting}} πρέπει να είναι ένα από: {{choices}}.',
      SETTING_FEE_ABOVE_CEILING:
        'Η ρύθμιση {{setting}} μπορεί να είναι το πολύ {{ceiling}}, το ανώτατο ποσοστό του συνεταιρισμού. Αν ο συνεταιρισμός αποφάσισε υψηλότερο ποσοστό, ανεβάστε πρώτα το ανώτατο.',
      SETTING_CEILING_BELOW_FEE:
        'Η ρύθμιση {{setting}} δεν μπορεί να είναι κάτω από το ποσοστό που ισχύει ({{fee}}). Χαμηλώστε πρώτα το ποσοστό, ή στην ίδια αποθήκευση.',
      SETTING_BOX_ORDER:
        'Το $t(server.enum.boxSize.{{smaller}}) ({{smallerUnits}} μονάδες) δεν μπορεί να πιάνει περισσότερο χώρο από το $t(server.enum.boxSize.{{larger}}) ({{largerUnits}} μονάδες).',
      SETTING_FAIRNESS_ALL_ZERO:
        'Τα τρία βασικά βάρη δικαιοσύνης (χρόνος διαδρομής, ωριαία αμοιβή, αναμονή) δεν μπορούν να είναι όλα 0: η αντιστοίχιση δεν θα είχε τίποτα να ζυγίσει.',
      // Spec 0078 (AC-4): το ιστορικό παραγγελιών και ο χρόνος που κρατάμε τα στοιχεία του πελάτη.
      SETTING_HISTORY_PAST_CUSTOMER_DETAILS:
        'Τα καταστήματα θα άνοιγαν παραγγελίες με διαγραμμένο πελάτη: βλέπουν παραγγελίες {{days}} ημερών, ενώ τα στοιχεία του πελάτη κρατιούνται {{months}} μήνες (μετρούν ως {{maxDays}} ημέρες).',
      SETTING_POLICY_VALUES: 'Η ρύθμιση {{setting}}: κάθε πολιτική αμοιβής πρέπει να είναι αριθμός από 0 έως 100.',
      SETTING_POLICY_NOT_IN_MENU:
        "Η πολιτική '{{policy}}' της ρύθμισης {{setting}} δεν υπάρχει στις πολιτικές αμοιβής. Επιτρέπονται: {{allowed}}.",
      SETTING_MENU_DROPS_POLICY:
        "Οι νέες πολιτικές αμοιβής αφήνουν έξω την '{{policy}}', που ισχύει για τη ρύθμιση {{setting}}. Επιτρέπονται: {{allowed}}. Στείλτε και τη ρύθμιση {{setting}} στην ίδια αποθήκευση.",
      SETTING_POLICY_NAMES:
        'Ρύθμιση {{setting}}: κάθε πολιτική χρειάζεται όνομα στα ελληνικά και στα αγγλικά, έως {{max}} χαρακτήρες.',
      SETTING_PRESETS_NOT_LIST: 'Η ρύθμιση {{setting}} πρέπει να είναι λίστα γρήγορων απαντήσεων.',
      SETTING_PRESETS_TOO_MANY: 'Η ρύθμιση {{setting}} μπορεί να έχει το πολύ {{max}} γρήγορες απαντήσεις.',
      SETTING_PRESET_SHAPE:
        'Η ρύθμιση {{setting}} πρέπει να είναι λίστα γρήγορων απαντήσεων, η καθεμία κείμενο ή { el, en }.',
      SETTING_PRESET_EMPTY: 'Η ρύθμιση {{setting}} δεν μπορεί να έχει κενή γρήγορη απάντηση.',
      SETTING_PRESET_TOO_LONG: 'Η ρύθμιση {{setting}}: κάθε γρήγορη απάντηση μπορεί να έχει το πολύ {{max}} χαρακτήρες.',
      SETTING_DISPATCH_PHONE:
        'Το τηλέφωνο συντονισμού πρέπει να είναι αριθμός τηλεφώνου: ψηφία, προαιρετικά με + στην αρχή, για παράδειγμα +30 24210 12345.',
      OFFLINE_POSITION_REFUSED: 'Είστε εκτός σύνδεσης, οπότε δεν αποθηκεύεται θέση',
      ADD_ON_NOT_AUTOMATIC:
        'Μια επιπλέον παραγγελία στον δρόμο δεν γίνεται ποτέ αποδεκτή αυτόματα. Ανοίξτε την και επιλέξτε.',
      LEG_LABELS_LOCKED:
        'Αυτή η παραγγελία είναι σκέλος μιας μεγαλύτερης: ο κωδικός παραγγελίας και οι αριθμοί σκελών δεν αλλάζουν.',
      PARTNER_EDIT_ORDER_ENDED: 'Αυτή η παραγγελία έχει ολοκληρωθεί, οπότε δεν αλλάζει πια.',
      PARTNER_EDIT_POINT_HELD:
        'Ένας διανομέας έχει ήδη αναλάβει αυτή την παραγγελία, οπότε το σημείο παράδοσης δεν μετακινείται. Στείλτε μήνυμα στη διανομή για να το αλλάξετε.',
      PARTNER_EDIT_CHANGED: 'Η παραγγελία μόλις άλλαξε. Δείτε την ξανά πριν αποθηκεύσετε.',
      LEG_REFERENCE_REQUIRED: 'Ένα σκέλος χρειάζεται orderReference: αυτό συνδέει τα σκέλη μιας παραγγελίας.',
      SIBLING_LEG_HELD:
        'Ο διανομέας μεταφέρει ήδη άλλο σκέλος της ίδιας παραγγελίας. Κάθε σκέλος πηγαίνει σε διαφορετικό διανομέα.',
      READY_ALREADY_READY: 'Το φαγητό έχει ήδη σημειωθεί έτοιμο.',
      READY_PICKED_UP: 'Ο διανομέας έχει ήδη παραλάβει αυτή την παραγγελία.',
      READY_ORDER_ENDED: 'Αυτή η παραγγελία έχει ολοκληρωθεί.',
      READY_TOO_LATE: 'Η ώρα ετοιμότητας μπορεί να είναι έως 3 ώρες μετά την παραγγελία.',
      READY_CHANGED: 'Η ώρα ετοιμότητας μόλις άλλαξε. Ελέγξτε ξανά.',
      USUAL_PREP_MINUTES: 'Ο συνηθισμένος χρόνος προετοιμασίας είναι ακέραιος αριθμός λεπτών από 0 έως 90.',
      STACK_CHANGED:
        'Μία από τις δύο παραγγελίες άλλαξε πριν φτάσει η απάντησή σας, οπότε δεν έγινε αποδοχή. Ελέγξτε ξανά τις προτάσεις σας.',
      FINISH_NOT_AFTER_PICKUP:
        'Μόνο μια παραγγελία που έχει παραληφθεί μπορεί να σημειωθεί παραδομένη για τον διανομέα.',
      FINISH_NO_RIDER: 'Η παραγγελία δεν έχει διανομέα για να την ολοκληρώσετε.',
      FINISH_TIME_OUT_OF_RANGE:
        'Η ώρα παράδοσης πρέπει να είναι μετά το τελευταίο βήμα του διανομέα και όχι στο μέλλον.',
      FINISH_ALREADY_MOVED: 'Η παραγγελία έχει ήδη προχωρήσει.',
      OFFER_NOT_OPEN: 'Αυτή η πρόταση έχει ήδη λήξει ή αλλάξει.',
      ORDER_HAS_RIDER: 'Η παραγγελία έχει ήδη διανομέα.',
      ORDER_CHANGED_WHILE_OFFERING: 'Η παραγγελία άλλαξε όσο την προτείνατε. Δείτε την ξανά.',
      // Row 387: said for every refusal with this code whose English carries an id.
      CANT_UPDATE_DELIVERY_STATUS: 'Η παραγγελία έχει αλλάξει, οπότε η ενέργεια δεν έγινε. Ελέγξτε την ξανά.',
      DELIVERY_CANT_BE_ACCEPTED: 'Η αποδοχή δεν ολοκληρώθηκε. Δοκιμάστε ξανά.',
      FINISH_FAILED: 'Η ολοκλήρωση δεν αποθηκεύτηκε. Ελέγξτε την παραγγελία πριν δοκιμάσετε ξανά.',
      FOOD_TIME_OUT_OF_RANGE: 'Η ώρα πρέπει να είναι από την ακύρωση έως 24 ώρες μετά, και όχι στο μέλλον.',
      FOOD_NOT_AFTER_PICKUP: 'Η παραγγελία δεν ακυρώθηκε μετά την παραλαβή.',
      FOOD_NO_RIDER: 'Η παραγγελία δεν έχει διανομέα.',
      FOOD_ALREADY_RECORDED: 'Έχει ήδη καταγραφεί τι έγινε το φαγητό.',
      FOOD_NOTHING_TO_CORRECT: 'Δεν υπάρχει ακόμη καταγραφή για διόρθωση.',
      // Spec 0110: correcting who cancelled, and waiving a restaurant's charge or putting it back.
      CORRECTION_NOT_CANCELLED: 'Η παραγγελία δεν είναι ακυρωμένη, άρα δεν υπάρχει κάτι να διορθωθεί.',
      CORRECTION_OF_REMOVAL:
        'Η παραγγελία ακυρώθηκε επειδή ο διανομέας αποδεσμεύτηκε μετά την παραλαβή, οπότε δεν διορθώνεται ποιος την ακύρωσε. Η χρέωσή της μπορεί να αναιρεθεί.',
      CORRECTION_CHANGED: 'Η παραγγελία ή η χρέωσή της μόλις άλλαξε, οπότε δεν αποθηκεύτηκε τίποτα. Δείτε την ξανά.',
      CORRECTION_TOO_LATE: 'Πέρασαν οι 30 ημέρες για να χρεωθεί το κατάστημα για αυτή την ακύρωση.',
      CHARGE_ON_BILL: 'Η χρέωση είναι σε τιμολόγηση. Αναιρέστε πρώτα την τιμολόγηση.',
      CHARGE_ALREADY_WAIVED: 'Η χρέωση έχει ήδη αναιρεθεί.',
      CHARGE_NOT_WAIVED: 'Η χρέωση δεν έχει αναιρεθεί.',
      CHARGE_PUT_BACK_TOO_LATE: 'Μια χρέωση που αναιρέθηκε επανέρχεται μέσα σε 30 ημέρες. Έχουν περάσει.',
      CHARGE_FOLLOWS_CANCELLATION:
        'Η χρέωση ισχύει μόνο όσο ακύρωσε το κατάστημα. Διορθώστε καλύτερα ποιος ακύρωσε.',
      CHARGES_WAIVED: 'Κάποιες από αυτές τις χρεώσεις έχουν αναιρεθεί.',
      ADMIN_REJECTED_REFUSED:
        'Η απόρριψη είναι απάντηση του διανομέα. Για να μετακινήσετε την πρόταση, δώστε τη σε άλλον διανομέα.',
      ADMIN_REASON_ONLY_ON_CANCEL: 'Γραπτός λόγος στέλνεται μόνο με ακύρωση.',
      ADMIN_STEP_NEEDS_RIDER: 'Αυτό το βήμα χρειάζεται διανομέα στην παραγγελία. Δώστε την πρώτα σε έναν διανομέα.',
      THIRD_DELIVERY_REFUSED:
        'Ο διανομέας έχει ήδη δύο παραγγελίες. Τρίτη δεν επιτρέπεται ποτέ· μεταφέρετε πρώτα μία από αυτές.',
      PERSONAL_DATA_WARNING:
        'Οι σημειώσεις περιγράφουν το μέρος, ποτέ το πρόσωπο. Αυτό μοιάζει να περιέχει όνομα, τηλέφωνο ή email.',
      INVALID_PHONE: 'Αυτός ο αριθμός τηλεφώνου δεν φαίνεται σωστός',
      CUSTOMER_PHONE: 'Γράψτε ολόκληρο το τηλέφωνο του πελάτη. Ένας αριθμός άλλης χώρας χρειάζεται τον κωδικό της χώρας.',
      CUSTOMER_NAME_LENGTH: 'Γράψτε το όνομα του πελάτη σε έως 100 χαρακτήρες.',
      PICKUP_NAME_LENGTH: 'Γράψτε το όνομα επαφής παραλαβής σε έως 100 χαρακτήρες.',
      PICKUP_BUSINESS_NAME_LENGTH: 'Γράψτε το όνομα καταστήματος παραλαβής σε έως 100 χαρακτήρες.',
      DROPOFF_BUSINESS_NAME_LENGTH: 'Γράψτε το όνομα της επιχείρησης του πελάτη σε έως 100 χαρακτήρες.',
      PICKUP_NOTE_LENGTH: 'Γράψτε τη σημείωση παραλαβής σε έως 255 χαρακτήρες.',
      DROPOFF_NOTE_LENGTH: 'Γράψτε τη σημείωση παράδοσης σε έως 255 χαρακτήρες.',
      OUTSIDE_SERVICE_AREA: 'Αυτή η διεύθυνση είναι εκτός της περιοχής που εξυπηρετεί ο συνεταιρισμός',
      SOS_NOT_FOUND: 'Αυτό το SOS δεν βρέθηκε.',
      SOS_CLOSED: 'Αυτό το SOS έχει ήδη κλείσει.',
      SOS_DELIVERY_NOT_YOURS: 'Αυτή η παραγγελία δεν είναι δική σας.',
      COURIER_IN_SOS: 'Ο διανομέας έχει ενεργό SOS και δεν μπορεί να πάρει παραγγελία μέχρι να λήξει.',
      SPLIT_NOT_AT_PICKUP: 'Μπορείτε να ζητήσετε διαχωρισμό μόνο στο κατάστημα, πριν παραλάβετε την παραγγελία.',
      SPLIT_ALREADY_OPEN: 'Αυτή η παραγγελία έχει ήδη αίτημα διαχωρισμού που περιμένει τον συντονισμό.',
      SPLIT_NOT_OPEN: 'Αυτό το αίτημα διαχωρισμού έχει ήδη απαντηθεί ή κλείσει.',
      SPLIT_NO_OPEN_REQUEST: 'Αυτή η παραγγελία δεν έχει αίτημα διαχωρισμού σε αναμονή.',
      SPLIT_TOO_MANY_LEGS: 'Μια παραγγελία έχει το πολύ 4 σκέλη συνολικά.',
      SPLIT_PICKUP_BLOCKED: 'Ο συντονισμός χωρίζει αυτή την παραγγελία. Περιμένετε την απάντηση πριν την παραλάβετε.',
      SPLIT_LEAVE_WAIT_BLOCKED:
        'Ο συντονισμός χωρίζει αυτή την παραγγελία. Περιμένετε την απάντηση ή φύγετε μόλις περάσει το όριο του διαχωρισμού.',
      SPLIT_DELIVERY_CHANGED: 'Η παραγγελία άλλαξε πριν γίνει ο διαχωρισμός. Ελέγξτε ξανά.',
      BOX_SIZE_LOCKED: 'Το μέγεθος δεν αλλάζει πια: η παραγγελία έχει ήδη προταθεί σε διανομέα.',
      COURIER_EMAIL_TAKEN: 'Αυτό το email χρησιμοποιείται ήδη από άλλο λογαριασμό.',
      COURIER_PHONE_TAKEN: 'Αυτό το τηλέφωνο χρησιμοποιείται ήδη από άλλον διανομέα.',
      OFFER_HAS_ENDED: 'Αυτή η πρόταση έχει λήξει',
      SAVED_CUSTOMER_PHONE_CLASH: 'Άλλος αποθηκευμένος πελάτης έχει αυτό το τηλέφωνο',
      MIXED_CREDENTIALS: 'Στείλτε είτε κλειδί API είτε διακριτικό σύνδεσης, όχι και τα δύο',
      PIN_ALREADY_MOVED: 'Το σημείο έχει ήδη μετακινηθεί για αυτή την παραγγελία',
      PIN_ALREADY_THERE: 'Το σημείο είναι ήδη εκεί που βρίσκεστε',
      PIN_WRONG_STATUS: 'Το σημείο μετακινείται μόνο ανάμεσα στην παραλαβή και την παράδοση',
      HAND_BACK_AT_RESTAURANT:
        'Είστε στο κατάστημα. Αναφέρετε πρόβλημα ή καλέστε τον συντονισμό για να επιστρέψετε αυτή την παραγγελία.',
      ORDER_CHANGED: 'Η παραγγελία άλλαξε. Ελέγξτε τις δουλειές σας.',
      LEAVE_NOT_WAITING: 'Μπορείτε να φύγετε μόνο όσο περιμένετε στο κατάστημα.',
      ROUTE_UNAVAILABLE: 'Η διαδρομή δεν μπορεί να σχεδιαστεί αυτή τη στιγμή.',
      ADDRESS_SEARCH_UNAVAILABLE: 'Η αναζήτηση δεν απαντά. Γράψτε τη διεύθυνση και βάλτε την καρφίτσα.',
      TOWN_NAME_TOO_LONG: 'Το όνομα της πόλης μπορεί να έχει έως 60 χαρακτήρες.',
      ROAD_DISTANCES_UNAVAILABLE:
        'Οι οδικές αποστάσεις δεν είναι διαθέσιμες αυτή τη στιγμή, οπότε δεν μπορεί να υπολογιστεί τιμή. Δοκιμάστε ξανά σε ένα λεπτό.',
      REMOVAL_ORDER_CHANGED: 'Η παραγγελία άλλαξε όσο αποφασίζατε. Δείτε ξανά τη γραμμή.',
      REMOVAL_ALREADY_OPEN: 'Υπάρχει ήδη ανοιχτό αίτημα αποδέσμευσης για αυτή την παραγγελία.',
      REMOVAL_BOARD_STALE: 'Η παραγγελία προχώρησε από τότε που φορτώθηκε ο πίνακας. Ανανεώστε και δοκιμάστε ξανά.',
      REMOVAL_LAST_REASON: 'Τουλάχιστον ένας λόγος πρέπει να μείνει στη λίστα.',
      REMOVAL_NOTE_REQUIRED: 'Αυτός ο λόγος χρειάζεται σημείωση. Γράψτε τι συνέβη.',
      REMOVAL_REASON_GONE: 'Αυτός ο λόγος δεν είναι πια στη λίστα. Επιλέξτε άλλον.',
      REMOVAL_REQUEST_NOT_OPEN: 'Αυτό το αίτημα έχει ήδη απαντηθεί ή αποσυρθεί.',
      REVIEW_ANSWER_LENGTH: 'Γράψτε την αιτιολογία της απάντησης, με 1 έως 2000 χαρακτήρες.',
      REVIEW_CORRECTION_NOT_ALLOWED:
        'Διόρθωση αμοιβής προστίθεται μόνο όταν η απάντηση είναι «άλλαξε» και το αίτημα αφορά παραγγελία.',
      REVIEW_NOTE_LENGTH: 'Γράψτε τι θέλετε να εξεταστεί ξανά, με 1 έως 1000 χαρακτήρες.',
      REVIEW_NOT_FOUND: 'Το αίτημα επανεξέτασης δεν βρέθηκε',
      REVIEW_NOT_OPEN: 'Αυτό το αίτημα επανεξέτασης έχει ήδη απαντηθεί ή αποσυρθεί.',
      SHIFTS_OFF: 'Οι βάρδιες είναι απενεργοποιημένες.',
      SHIFT_FULL: 'Αυτή η βάρδια μόλις γέμισε.',
      SHIFT_STARTED: 'Αυτή η βάρδια έχει ήδη ξεκινήσει.',
      SHIFT_OVERLAP: 'Έχετε ήδη βάρδια εκείνη την ώρα.',
      SHIFT_ALREADY_BOOKED: 'Έχετε ήδη κλείσει αυτή τη βάρδια.',
      SHIFT_NOT_YOURS: 'Αυτή η κράτηση δεν είναι πια δική σας για να την αλλάξετε.',
      SHIFT_SWAP_JUST_TAKEN: 'Αυτή η ανταλλαγή μόλις αναλήφθηκε.',
      SHIFT_OWN_SWAP: 'Δεν μπορείτε να πάρετε τη δική σας ανταλλαγή.',
      SHIFT_SLOT_REMOVED: 'Αυτή η θέση αφαιρέθηκε. Μπορείτε ακόμα να την αφήσετε.',
      SHIFT_NOT_ON_SCHEDULE: 'Αυτή η βάρδια δεν είναι στο πρόγραμμα.',
      SHIFT_NO_OPEN_SWAP: 'Δεν υπάρχει ανοιχτή ανταλλαγή εδώ.',
      SHIFT_CLOSED: 'Η βάρδια είναι κλειστή εκείνη την ημέρα.',
      SHIFT_DATE_CHANGED: 'Η ημερομηνία μόλις άλλαξε. Δείτε ξανά.',
      SHIFT_DATE_REOPEN_TOO_LATE:
        'Ένας διανομέας έχει ακόμη κράτηση και ξέρει ότι μπορεί να την αφήσει ως την έναρξη, οπότε η ημέρα μένει κλειστή.',
      SHIFT_DATE_OUT_OF_RANGE: 'Διαλέξτε ημερομηνία από σήμερα έως έναν χρόνο μετά.',
      SHIFT_DATE_CLOSED_WITH_LIMIT: 'Μια κλειστή βάρδια δεν παίρνει όριο διανομέων.',
      SHIFT_DATE_NOTHING_CHANGED: 'Κλείστε τη βάρδια, αλλάξτε τους διανομείς ή γράψτε σημείωση.',
      SHIFT_DATE_NOTE_TOO_LONG: 'Η σημείωση έχει έως 100 χαρακτήρες.',
      SHIFT_MINIMUM_ABOVE_LIMIT: 'Το ελάχιστο δεν μπορεί να ξεπερνά το όριο διανομέων.',
      OFFLINE_ITEM_MISSING: 'Αυτό το στοιχείο δεν είναι στη λίστα.',
      OFFLINE_ITEM_ALREADY_FOLLOWED_UP: 'Αυτό το στοιχείο έχει ήδη διεκπεραιωθεί.',
      BOX_OVER_CAPACITY:
        'Αυτό θα γέμιζε το κουτί του διανομέα πάνω από το όριο: μεταφέρει {{heldUnits}} από {{boxUnits}} μονάδες και αυτή η παραγγελία παίρνει {{deliveryUnits}}. Επιβεβαιώστε για να την αναθέσετε παρ’ όλα αυτά.',
      LEAVE_WAIT_TOO_SOON:
        'Μπορείτε να φύγετε {{minutes}} λεπτά μετά την ώρα που είχε υποσχεθεί το κατάστημα, ή μετά την άφιξή σας αν ήταν αργότερα.',
      SPLIT_LEAVE_TOO_SOON: 'Μπορείτε να φύγετε αν περάσουν {{minutes}} λεπτά χωρίς απάντηση από τον συντονισμό.',
      SHIFT_DROP_TOO_LATE:
        'Δεν μπορείτε πια να αποδεσμευτείτε από αυτή τη βάρδια. Μπορούσατε έως τις {{until, when}}· μπορείτε ακόμα να τη διαθέσετε για ανταλλαγή.',
      LEG_TAKEN: 'Το σκέλος {{legNumber}} από {{legCount}} αυτής της παραγγελίας έχει ήδη σταλεί.',
      LEG_COUNT_MISMATCH:
        'Αυτή η παραγγελία στάλθηκε σε {{sentCount}} σκέλη· το σκέλος {{legNumber}} από {{legCount}} δεν ταιριάζει.',
      PARTNER_DISABLED: 'Ο συνεταιρισμός έχει απενεργοποιήσει αυτό το κατάστημα: {{reason}}',
      PARTNER_DISABLED_NO_REASON: 'Ο συνεταιρισμός έχει απενεργοποιήσει αυτό το κατάστημα, χωρίς αιτιολογία',
      PARTNER_PAUSED: 'Οι παραγγελίες έχουν παυθεί έως τις {{until, clock}}.',
      DISPATCH_STOPPED_RESTAURANT: 'Οι διανομές έχουν σταματήσει έως τις {{until, when}} ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPPED_RESTAURANT_OPEN: 'Οι διανομές έχουν σταματήσει μέχρι να ξαναρχίσουν ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPPED_ADMIN: 'Οι διανομές έχουν σταματήσει έως τις {{until, when}}.',
      DISPATCH_STOPPED_ADMIN_OPEN: 'Οι διανομές έχουν σταματήσει μέχρι να ξαναρχίσουν.',
      WEATHER_SUPPLEMENT_PERCENT_NOT_SET: 'Ορίστε πρώτα το ποσοστό κακοκαιρίας.',
      WEATHER_SUPPLEMENT_ALREADY_ON: 'Η προσαύξηση κακοκαιρίας ισχύει ήδη.',
      WEATHER_SUPPLEMENT_ALREADY_OFF: 'Η προσαύξηση κακοκαιρίας έχει ήδη σταματήσει.',
      WEATHER_SUPPLEMENT_END_PAST: 'Διαλέξτε ώρα λήξης στο μέλλον.',
      WEATHER_SUPPLEMENT_NO_SUCH_TIME: 'Αυτή η ώρα δεν υπάρχει. Διαλέξτε άλλη.',
      WEATHER_SUPPLEMENT_NOT_FOUND: 'Αυτή η περίοδος κακοκαιρίας δεν βρέθηκε.',
      DISPATCH_STOP_REASON_TEXT_LENGTH: 'Γράψτε την αιτία με έως 140 χαρακτήρες.',
      DISPATCH_STOP_START_PAST: 'Η προγραμματισμένη παύση πρέπει να ξεκινά στο μέλλον.',
      DISPATCH_STOP_NEEDS_END: 'Η προγραμματισμένη παύση χρειάζεται ώρα λήξης.',
      DISPATCH_STOP_END_NOT_AFTER_START:
        'Η λήξη πρέπει να είναι μετά την έναρξη. Για παύση που περνά τα μεσάνυχτα, βάλτε λήξη την επόμενη ημέρα.',
      DISPATCH_STOP_OVERLAP: 'Μια άλλη παύση καλύπτει ήδη μέρος αυτής της ώρας.',
      DISPATCH_STOP_ALREADY_ON: 'Οι διανομές είναι ήδη σε παύση. Κάντε πρώτα επανέναρξη ή αλλάξτε εκείνη την παύση.',
      DISPATCH_STOP_ALREADY_ENDED: 'Αυτή η παύση έχει ήδη λήξει ή ακυρωθεί.',
      DISPATCH_STOP_START_NO_SUCH_TIME: 'Η ώρα έναρξης δεν υπάρχει εκείνη την ημέρα, λόγω αλλαγής ώρας.',
      DISPATCH_STOP_END_NO_SUCH_TIME: 'Η ώρα λήξης δεν υπάρχει εκείνη την ημέρα, λόγω αλλαγής ώρας.',
      ADMIN_DISPLAY_NAME_LENGTH: 'Γράψτε το όνομά σας με έως 60 χαρακτήρες.',
      ADMIN_DISPLAY_NAME_MISSING: 'Στείλτε ένα όνομα, ή ένα κενό για να το σβήσετε.',
      // Spec 0108: οι λογαριασμοί του πίνακα διαχείρισης.
      LOGIN_CLOSED: 'Ο λογαριασμός είναι κλειστός. Μιλήστε με έναν διαχειριστή.',
      RESTAURANT_EMAIL_ADMIN_ONLY: 'Μόνο διαχειριστής μπορεί να δώσει νέο email σύνδεσης σε κατάστημα.',
      DASHBOARD_LOGIN_NOT_FOUND: 'Ο λογαριασμός δεν βρέθηκε.',
      DASHBOARD_LOGIN_OWN: 'Δεν μπορείτε να αλλάξετε τον δικό σας λογαριασμό εδώ.',
      DASHBOARD_LOGIN_MIXED: 'Ο λογαριασμός είναι και διανομέα ή καταστήματος, γι’ αυτό δεν αλλάζει εδώ.',
      DASHBOARD_LOGIN_IS_CLOSED: 'Ο λογαριασμός είναι κλειστός. Ανοίξτε τον πρώτα.',
      DASHBOARD_LOGIN_ALREADY_CLOSED: 'Ο λογαριασμός είναι ήδη κλειστός.',
      DASHBOARD_LOGIN_ALREADY_OPEN: 'Ο λογαριασμός είναι ήδη ανοιχτός.',
      DASHBOARD_LOGIN_SAME_ROLE: 'Ο λογαριασμός έχει ήδη αυτόν τον ρόλο.',
      DASHBOARD_LOGIN_NAME_MISSING: 'Γράψτε ένα όνομα.',
      // Spec 0117: τα συνδεδεμένα κινητά ενός διανομέα.
      SIGNED_OUT: 'Αποσυνδεθήκατε. Συνδεθείτε ξανά.',
      SIGN_OUT_DURING_SOS: 'Έχετε ανοιχτό SOS. Δοκιμάστε ξανά όταν λήξει.',
    },

    notice: {
      // Spec 0112.
      WEATHER_SUPPLEMENT_RIDER: 'Κακοκαιρία: +{{percent}}% στις νέες παραγγελίες, έως {{endsAt, when}}',
      WEATHER_SUPPLEMENT_RIDER_OPEN: 'Κακοκαιρία: +{{percent}}% στις νέες παραγγελίες',
      WEATHER_SUPPLEMENT_RESTAURANT: 'Ισχύει προσαύξηση κακοκαιρίας ($t(server.enum.harshWeather.{{weather}})), έως {{endsAt, when}}.',
      WEATHER_SUPPLEMENT_RESTAURANT_OPEN: 'Ισχύει προσαύξηση κακοκαιρίας ($t(server.enum.harshWeather.{{weather}})).',
      WEATHER_SUPPLEMENT_RESTAURANT_OTHER: 'Ισχύει προσαύξηση κακοκαιρίας, έως {{endsAt, when}}.',
      WEATHER_SUPPLEMENT_RESTAURANT_OTHER_OPEN: 'Ισχύει προσαύξηση κακοκαιρίας.',
      DISPATCH_STOPPED_RIDER: 'Οι διανομές έχουν σταματήσει έως τις {{until, when}} ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPPED_RIDER_OPEN: 'Οι διανομές έχουν σταματήσει μέχρι να τις ξεκινήσει ξανά ο συνεταιρισμός ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPPED_RESTAURANT: 'Οι διανομές έχουν σταματήσει έως τις {{until, when}} ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPPED_RESTAURANT_OPEN: 'Οι διανομές έχουν σταματήσει μέχρι να ξαναρχίσουν ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPS_RIDER:
        'Οι διανομές σταματούν {{startsAt, day}} {{startsAt, clock}} έως {{endsAt, when}} ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPS_RIDER_SAME_DAY:
        'Οι διανομές σταματούν {{startsAt, day}} {{startsAt, clock}} έως {{endsAt, clock}} ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPS_RIDER_OPEN:
        'Οι διανομές σταματούν {{startsAt, day}} από τις {{startsAt, clock}} μέχρι να ξαναρχίσουν ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPS_RESTAURANT:
        'Οι διανομές σταματούν {{startsAt, day}} {{startsAt, clock}} έως {{endsAt, when}} ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPS_RESTAURANT_SAME_DAY:
        'Οι διανομές σταματούν {{startsAt, day}} {{startsAt, clock}} έως {{endsAt, clock}} ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPS_RESTAURANT_OPEN:
        'Οι διανομές σταματούν {{startsAt, day}} από τις {{startsAt, clock}} μέχρι να ξαναρχίσουν ($t(server.enum.dispatchStopReason.{{reason}})).',
      // Row 387: the rider's own Offline records on the Shifts screen.
      SHIFT_WENT_OFFLINE:
        'Περάσατε εκτός σύνδεσης στις {{offlineAt, clock}} κατά τη βάρδιά σας {{shiftStartsAt, day}}, {{startTime}} έως {{endTime}}: $t(server.enum.riderOfflineCause.{{cause}}).',
      SHIFT_WENT_OFFLINE_NO_CAUSE:
        'Περάσατε εκτός σύνδεσης στις {{offlineAt, clock}} κατά τη βάρδιά σας {{shiftStartsAt, day}}, {{startTime}} έως {{endTime}}.',
      SHIFT_OFFLINE_NO_EFFECT: 'Δεν αλλάζει τίποτα στις προτάσεις ή στην αμοιβή σας.',
      // Row 387: why a webhook message failed. They follow "Last answer:", so no capital and no full stop.
      WEBHOOK_NO_ADDRESS: 'δεν υπάρχει διεύθυνση',
      WEBHOOK_CANNOT_SIGN: 'δεν μπορεί να υπογραφεί',
      WEBHOOK_INTERNAL_ERROR: 'εσωτερικό σφάλμα',
      WEBHOOK_NO_ANSWER: 'καμία απάντηση σε {{seconds}} δευτ.',
      WEBHOOK_CONNECTION_REFUSED: 'η σύνδεση απορρίφθηκε',
      WEBHOOK_ADDRESS_NOT_FOUND: 'η διεύθυνση δεν βρέθηκε',
      WEBHOOK_NOT_PUBLIC: 'η διεύθυνση δεν είναι δημόσια',
      WEBHOOK_CONNECTION_ERROR: 'σφάλμα σύνδεσης',
      WEBHOOK_REDIRECT: 'ανακατεύθυνση {{status}}',
    },

    board: {
      NOT_OFFERED_YET: 'Δεν έχει προταθεί ακόμα, το φαγητό είναι έτοιμο στις {{readyAt, clock}}',
      NO_COURIER_ACCEPTED: 'Χωρίς διανομέα ακόμα',
      WAITING_DISPATCH_STOPPED: 'Περιμένει, οι διανομές έχουν σταματήσει',
      OFFERED: '{{rider}}: προτάθηκε, χωρίς απάντηση',
      OFFERED_PAIR: '{{rider}}: προτάθηκε μαζί με την παραγγελία {{otherOrder}}, χωρίς απάντηση',
      OFFERED_ADD_ON:
        '{{rider}}: προτάθηκε ως μία ακόμα παραγγελία στον δρόμο, μαζί με την παραγγελία {{job}} (+{{extraKm, decimal}} χλμ., +{{extraMinutes}} λεπτά), χωρίς απάντηση',
      OFFERED_ADD_ON_NO_FIGURES:
        '{{rider}}: προτάθηκε ως μία ακόμα παραγγελία στον δρόμο, μαζί με την παραγγελία {{job}}, χωρίς απάντηση',
      // Spec 0069 (AC-2): μια πρόταση χωρίς προθεσμία, αναπάντητη πέρα από το offerStuckMinutes του συνεταιρισμού.
      STUCK_OFFER: 'Κολλημένη πρόταση: {{rider}}, χωρίς απάντηση',
      STUCK_OFFER_PAIR: 'Κολλημένη πρόταση: {{rider}}, μαζί με την παραγγελία {{otherOrder}}, χωρίς απάντηση',
      STUCK_OFFER_ADD_ON: 'Κολλημένη πρόταση: {{rider}}, μία ακόμα παραγγελία με την παραγγελία {{job}}, χωρίς απάντηση',
      RESTAURANT_LATE:
        '{{rider}}: περιμένει στο κατάστημα {{restaurant}}, το φαγητό έπρεπε να είναι έτοιμο στις {{promisedAt, clock}}',
      RIDER_REPORT: '{{rider}}: αναφορά, $t(server.enum.deliveryIssueReason.{{reason}})',
      REMOVAL_PAID: '{{rider}}: ζητά αποδέσμευση από αυτή την παραγγελία, {{labelEl}} (με αμοιβή)',
      REMOVAL_NOT_PAID: '{{rider}}: ζητά αποδέσμευση από αυτή την παραγγελία, {{labelEl}} (χωρίς αμοιβή)',
      REMOVAL_PAID_PICKED_UP:
        '{{rider}}: ζητά αποδέσμευση από αυτή την παραγγελία, {{labelEl}} (με αμοιβή). Το φαγητό έχει ήδη παραληφθεί: η έγκριση ακυρώνει την παραγγελία.',
      REMOVAL_NOT_PAID_PICKED_UP:
        '{{rider}}: ζητά αποδέσμευση από αυτή την παραγγελία, {{labelEl}} (χωρίς αμοιβή). Το φαγητό έχει ήδη παραληφθεί: η έγκριση ακυρώνει την παραγγελία.',
      PAY_OWED: 'Οφείλεται ακόμα αμοιβή στον διανομέα. Η εφαρμογή συνεχίζει να προσπαθεί.',
      PAY_OWED_STOPPED:
        'Οφείλεται ακόμα αμοιβή στον διανομέα. Η εφαρμογή σταμάτησε να προσπαθεί, χρειάζεται διόρθωση με το χέρι.',
      MONEY_RECORDS_UNFINISHED: 'Οι εγγραφές πληρωμής δεν έχουν ολοκληρωθεί. Η εφαρμογή συνεχίζει να προσπαθεί.',
      MONEY_RECORDS_UNFINISHED_STOPPED:
        'Οι εγγραφές πληρωμής δεν έχουν ολοκληρωθεί. Η εφαρμογή σταμάτησε να προσπαθεί, χρειάζεται διόρθωση με το χέρι.',
    },

    // Row 251: lines the server writes into a chat thread, in the thread owner's language.
    chat: {
      REPORT_LINE: 'Αναφορά: $t(server.enum.deliveryIssueReason.{{reason}})',
      SAVED_CUSTOMER_ERASED: 'Ο συνεταιρισμός διέγραψε έναν από τους αποθηκευμένους πελάτες σας, γιατί μας ζήτησε να διαγραφούν τα στοιχεία του.',
    },
    mail: {
      resetSubject: 'Κωδικός επαναφοράς για {{coop}}',
      resetBody:
        'Πληκτρολογήστε αυτόν τον κωδικό στην εφαρμογή για να ορίσετε νέο κωδικό πρόσβασης. Ισχύει για 15 λεπτά. Αν δεν τον ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα.',
      resetBodyWebsite:
        'Πληκτρολογήστε αυτόν τον κωδικό επαναφοράς στη σελίδα σύνδεσης για να ορίσετε νέο κωδικό πρόσβασης. Ισχύει για 15 λεπτά. Αν δεν τον ζητήσατε εσείς, αγνοήστε αυτό το μήνυμα.',
      emailChangedSubject: 'Το email σύνδεσής σας για {{coop}} άλλαξε',
      emailChangedBody:
        'Το email σύνδεσής σας για {{coop}} άλλαξε σε {{newEmail}}. Αν δεν το περιμένατε, επικοινωνήστε με τον συνεταιρισμό.',
      coopFallback: 'τον συνεταιρισμό',
    },
  },
}
