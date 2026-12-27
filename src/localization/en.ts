// Spec 0054 (row 47): every sentence the server writes for people, in English. The Greek file (el.ts) has
// exactly the same keys; TypeScript refuses a key missing from either, and the completeness test refuses an
// empty value or a placeholder used in one language and not the other.
//
// Everything sits under `server`, so the apps can merge these objects into their own resources as they
// are and the nested keys (`$t(server.enum...)`) still resolve there.
//
// `server.event` must keep rendering the English event messages EXACTLY as they were written before spec
// 0054: some code still finds its own rows by their message (`wait <id>`, `removal <id>`, `(award <id>)`),
// and the tests and older readers expect the same sentences. Change one only together with its readers.
export const en = {
  server: {
    // Event messages, by code (src/shared-types/event-messages.ts).
    event: {
      CREATED: 'Delivery was created delivery {{deliveryId}} from partner {{partnerId}}, ready at {{readyAt, clock}}',
      CREATED_BUSY:
        'Delivery was created delivery {{deliveryId}} from partner {{partnerId}}, ready at {{readyAt, clock}}, busy mode +{{busyMinutes}} min',
      // Spec 0112.
      WEATHER_SUPPLEMENT_ADDED:
        'Harsh weather supplement: {{percent}}%, {{amount, money}} ($t(server.enum.harshWeather.{{weather}}))',
      WEATHER_SUPPLEMENT_ADDED_OTHER: 'Harsh weather supplement: {{percent}}%, {{amount, money}}',
      BOX_SIZE_ASSUMED:
        "No box size was sent, so it counts as $t(server.enum.boxSize.{{size}}) ({{units}} units), the co-op's default",
      BOX_SIZE_CHANGED_BY_RESTAURANT:
        'Box size changed by the restaurant from $t(server.enum.boxSize.{{fromSize}}) ({{fromUnits}} units) to $t(server.enum.boxSize.{{toSize}}) ({{toUnits}} units)',
      BOX_SIZE_CONFIRMED_BY_RESTAURANT:
        'Box size confirmed by the restaurant: $t(server.enum.boxSize.{{size}}) ({{units}} units)',
      // Row 193: the size words, as the Greek line and every other box line show them, never the raw codes.
      BOX_SIZE_SET_BY_SPLIT:
        'Admin {{adminId}} set the size to $t(server.enum.boxSize.{{size}}) with the split (was $t(server.enum.boxSize.{{wasSize}}))',
      BOX_SIZE_CONFIRMED_BY_SPLIT:
        'Admin {{adminId}} confirmed the size $t(server.enum.boxSize.{{size}}) ({{units}} units) with the split',
      BOX_OVER_CAPACITY_CONFIRMED:
        '{{admin}} confirmed giving this order ({{deliveryUnits}} units) to a rider already holding {{heldUnits}} of {{boxUnits}} units, {{totalUnits}} in all',
      BOX_OVER_CAPACITY_CONFIRMED_UNNAMED:
        'an admin confirmed giving this order ({{deliveryUnits}} units) to a rider already holding {{heldUnits}} of {{boxUnits}} units, {{totalUnits}} in all',
      READY_DELAYED: '+{{minutes}} min, ready at {{readyAt, clock}}',
      FOOD_READY: 'Food ready at {{at, clock}}',

      OFFERED: 'Offered to courier {{courierId}}, {{deadline}}{{extras}}',
      ADMIN_OFFERED: 'Admin offered delivery to courier {{courierId}}',
      ADMIN_OFFERED_WITH_NOTE: 'Admin offered delivery to courier {{courierId}}: {{note}}',
      OFFER_WITHDRAWN_BY_ADMIN: 'Admin {{admin}} withdrew the offer to courier {{courierId}}',
      OFFER_WITHDRAWN_BY_ADMIN_WITH_REASON: 'Admin {{admin}} withdrew the offer to courier {{courierId}}: {{note}}',
      NO_COURIER_AVAILABLE: 'No rider free; the delivery waits and is matched again when one is',
      NO_COURIER_AVAILABLE_SKIPPING:
        'No other rider free; not offered again to {{skipped, list}}. It is matched again when a rider is free or that time passes',
      NO_COURIER_AVAILABLE_WITHDRAWN:
        'No other rider free; not offered again to {{skipped, list}}. It is matched again when another rider is free',
      OFFER_EXPIRED_AFTER: 'Offer expired after {{seconds}} s',
      OFFER_EXPIRED_AFTER_STACK: 'Offer expired after {{seconds}} s (one of two orders offered together)',
      RIDER_WENT_OFFLINE: 'Rider went offline',
      RIDER_WENT_OFFLINE_STACK: 'Rider went offline (one of two orders offered together)',
      DISPATCH_STOP_OFFER_ENDED: 'Ended: dispatch stopped ($t(server.enum.dispatchStopReason.{{reason}}))',
      DISPATCH_STOP_OFFER_ENDED_STACK:
        'Ended: dispatch stopped ($t(server.enum.dispatchStopReason.{{reason}})) (one of two orders offered together)',
      ACCEPTED: 'Courier {{courierId}} accepted delivery {{deliveryId}}',
      ACCEPTED_AUTOMATICALLY: 'Courier {{courierId}} accepted delivery {{deliveryId}} (accepted automatically)',
      ACCEPTED_TOGETHER:
        'Courier {{courierId}} accepted delivery {{deliveryId}}, offered together with delivery {{otherDeliveryId}}',
      ACCEPTED_TOGETHER_AUTOMATICALLY:
        'Courier {{courierId}} accepted delivery {{deliveryId}}, offered together with delivery {{otherDeliveryId}} (accepted automatically)',
      ACCEPTED_BY_SWEEP:
        'Courier {{courierId}} accepted delivery {{deliveryId}} as part of two orders offered together; completed by the minute sweep',
      ACCEPTED_ALONE_BY_SWEEP: 'Courier {{courierId}} accepted delivery {{deliveryId}}; completed by the minute sweep',
      ACCEPTED_BY_ADMIN: 'Admin {{admin}} accepted delivery {{deliveryId}} for courier {{courierId}}',
      ACCEPT_GIVEN_BACK:
        'Courier {{courierId}} accepted, but the accept was not completed ($t(server.enum.acceptGivenBackReason.{{reason}})); the order waits for a rider again',
      REJECTED: 'Courier {{courierId}} rejected delivery {{deliveryId}}',
      REJECTED_TOGETHER:
        'Courier {{courierId}} rejected delivery {{deliveryId}}, offered together with delivery {{otherDeliveryId}}',

      MARKED_DISPATCHED: 'Delivery {{deliveryId}} was marked as dispatched by courier {{courierId}}',
      ARRIVED_AT_PICKUP:
        'Delivery {{deliveryId}} was status changed: courier arrived at pickup location: {{courierId}}$t(server.enum.arrivalHow.{{how}})',
      MARKED_PICKED_UP: 'Delivery {{deliveryId}} was marked as pickedup by courier {{courierId}}',
      MARKED_ON_THE_WAY: 'Delivery {{deliveryId}} was marked as on the way by courier {{courierId}}',
      ARRIVED_AT_DROPOFF:
        'Delivery {{deliveryId}} was status changed: courier arrived at dropoff location: {{courierId}}$t(server.enum.arrivalHow.{{how}})',
      MARKED_DELIVERED: 'Delivery {{deliveryId}} was marked as delivered by courier {{courierId}}',
      TAP_TOO_LATE:
        "No transition from {{fromStatus}} via {{eventType}}; the rider's step arrived after the delivery changed",
      TRANSITION_FAILED: '{{note}}',
      DROPPED_OFF_BY_ADMIN: '{{admin}} marked it delivered for the rider: {{note}}',
      ADMIN_FINISH_TOO_LATE: "{{admin}}'s finish arrived after the delivery changed.",

      HANDED_BACK: 'Handed back within the free window',
      HAND_BACK_REFUSED: 'Hand back refused: the order changed first',
      LEFT_AFTER_WAIT: 'Left the restaurant after waiting past the limit',
      LEAVE_REFUSED: 'Leaving refused: the order changed first',
      COURIER_PAID_FOR_WAIT:
        'Courier {{courierId}} paid {{amount}} {{currency}} (cents): Waited {{minutes}} min at {{centsPerMinute}} cents a minute; wait {{waitOf}}',
      COURIER_PAID_FOR_WAIT_NOTE:
        'Courier {{courierId}} paid {{amount}} {{currency}} (cents): {{note}}; wait {{waitOf}}',

      CANCELED_BY_PARTNER:
        'Delivery {{deliveryId}} was canceled by partner {{partnerId}} (cancelled by: $t(server.enum.cancelledBy.{{cancelledBy}}))',
      CANCELED_BY_ADMIN: 'order canceled by admin (cancelled by: $t(server.enum.cancelledBy.{{cancelledBy}}))',
      CANCELED_BY_ADMIN_WITH_NOTE: 'order canceled by admin (cancelled by: $t(server.enum.cancelledBy.{{cancelledBy}})): {{note}}',
      CANCELLATION_PAY:
        'Courier {{courierId}} paid {{amount}} {{currency}} (cents) under {{policy}} for cancellation by $t(server.enum.cancelledBy.{{cancelledBy}})',
      FOOD_RETURNED: 'Food returned to the restaurant',
      FOOD_RETURNED_BY_ADMIN: '{{admin}} marked the food returned: {{note}}',
      FOOD_NOT_RETURNED_BY_ADMIN: '{{admin}} marked the food not returned: {{note}}',

      ADMIN_NOTE: '{{note}}',
      RIDER_NOTE: '{{note}}',

      REASSIGNED:
        'Admin reassigned delivery from courier {{droppedCourierId}} to courier {{newCourierId}}; payout policy {{policy}} awards {{amount}} {{currency}} (cents) to the dropped courier (award {{awardId}})',
      REASSIGNED_WITH_NOTE:
        'Admin reassigned delivery from courier {{droppedCourierId}} to courier {{newCourierId}}; payout policy {{policy}} awards {{amount}} {{currency}} (cents) to the dropped courier: {{note}} (award {{awardId}})',

      DISPATCH_STOP_RETURNED: 'Dispatch stopped ($t(server.enum.dispatchStopReason.{{reason}}))',

      REMOVAL_REQUESTED: 'Removal requested: {{label}}',
      REMOVAL_WITHDRAWN: 'Removal request withdrawn: {{label}}',
      REMOVAL_DECLINED: 'Removal request declined: {{label}}',
      REMOVAL_APPROVED: 'Removal approved: {{label}}',
      REMOVAL_APPROVED_AFTER_PICKUP: 'Removal approved after pickup, order cancelled: {{label}}',
      REMOVAL_CANCELLED_AFTER_PICKUP: 'Cancelled because a removal was approved after pickup: {{label}}',
      REMOVAL_APPROVAL_FAILED: 'Approval did not take: the order changed first ({{label}})',
      COURIER_PAID_FOR_REMOVAL:
        'Courier {{courierId}} paid {{amount}} {{currency}} (cents) under {{policy}}: {{label}}; removal {{requestId}}',
      PARTNER_CHARGED_FOR_REMOVAL:
        'Restaurant charged {{amount}} {{currency}} (cents): {{label}}; removal {{requestId}}',
      COURIER_PAID_FOR_RETURN_TRIP:
        'Courier {{courierId}} paid {{amount}} {{currency}} (cents) for the trip back to the restaurant',
      COURIER_PAID_FOR_DISPATCH_STOP:
        'Courier {{courierId}} paid {{amount}} {{currency}} (cents) under {{policy}} for a job a dispatch stop returned to waiting (award {{awardId}})',
      COURIER_PAID_FOR_REASSIGNMENT:
        'Courier {{courierId}} paid {{amount}} {{currency}} (cents) under {{policy}} for a job reassigned to another rider (award {{awardId}})',
      COURIER_PAY_SETTLED:
        'Award {{awardId}} of {{amount}} {{currency}} (cents) to courier {{courierId}} settled: they delivered this order, so it is counted in its pay',

      SPLIT_REQUESTED: 'Rider asked to split the order: {{count}} boxes: {{sizes, list}} (split {{splitId}})',
      SPLIT_LEFT:
        'Rider left after {{minutes}} min with no answer to split {{splitId}}; the order goes back to the restaurant to send again',
      SPLIT_LEFT_CANCELLED:
        "Cancelled: didn't fit one box, and dispatch did not split it in time. Send it again with the right sizes.",
      SPLIT_REFUSED: 'Admin {{adminId}} refused split {{splitId}}: it fits one box',
      SPLIT_CONFIRMED:
        'Admin {{adminId}} split the order (split {{splitId}}): {{count}} boxes: {{sizes, list}}; this is leg {{legNumber}} of {{legCount}}, new legs {{newLegIds}}',
      SPLIT_VOIDED: 'Split request {{splitId}} closed: the order moved on before dispatch answered',
      SPLIT_LEG_CREATED: 'Leg {{legNumber}} made by split {{splitId}}, size {{size}}',
      SPLIT_LEG_CREATED_BY_ADMIN: 'Leg {{legNumber}} made by split {{splitId}} (admin {{adminId}}), size {{size}}',
      PARTNER_CHARGED_FOR_SPLIT:
        "Restaurant charged {{amount}} {{currency}} (cents), this leg's rider pay, for split {{splitId}}",
      SPLIT_LEG_CHARGE_VOIDED:
        "Restaurant's split leg charge of {{amount}} {{currency}} (cents) taken back: no rider is left on this leg",
      COURIER_PAID_FOR_SPLIT_WAIT:
        'Courier {{courierId}} paid {{amount}} {{currency}} (cents): Waited {{minutes}} min while dispatch split the order, at {{centsPerMinute}} cents a minute; split {{splitId}}',

      REVIEW_REQUESTED: 'Review requested: {{topic}}',
      REVIEW_ANSWERED: 'Review answered: {{outcome}}',
      COURIER_PAID_FOR_REVIEW: 'Courier {{courierId}} paid {{amount}} {{currency}} (cents) for review {{reviewId}}',

      DROPOFF_MOVED_BY_RIDER:
        'Drop off pin moved {{metres}} m by the rider, from {{from}} to {{to}}; $t(server.enum.savedCustomerOutcome.{{outcome}})',
      DROPOFF_MOVED_BY_RESTAURANT: 'Drop off pin moved {{metres}} m by the restaurant, from {{from}} to {{to}}',

      PRODUCT_REPORTED: 'Reported {{kind}} ({{source}})',
      PRODUCT_REPORTED_ITEM: 'Reported {{kind}}: {{itemName}} ({{source}})',
      PRODUCT_REPORT_RESOLVED: 'Report resolved ({{kind}})',
      ADD_ON_JOINED: 'Delivery {{addOnId}} was added to this job as one more order on the way; courier {{courierId}} has taken both',
      ADD_ON_LEFT: 'Delivery {{addOnId}} was taken off this job; courier {{courierId}} no longer has it',
      TIP_CHANGED_BY_RESTAURANT: 'Tip changed by the restaurant from {{oldTip}} to {{newTip}} {{currency}} (cents)',

      CANCELLATION_CORRECTED: 'Who cancelled corrected from $t(server.enum.cancelledBy.{{from}}) to $t(server.enum.cancelledBy.{{to}}): {{note}}',
      CANCELLATION_CORRECTED_CHARGE_ADDED:
        'Who cancelled corrected from $t(server.enum.cancelledBy.{{from}}) to $t(server.enum.cancelledBy.{{to}}); restaurant charged {{amount}} {{currency}} (cents), charge {{chargeId}}: {{note}}',
      CANCELLATION_CORRECTED_CHARGE_WAIVED:
        "Who cancelled corrected from $t(server.enum.cancelledBy.{{from}}) to $t(server.enum.cancelledBy.{{to}}); restaurant's charge of {{amount}} {{currency}} (cents) taken back, charge {{chargeId}}: {{note}}",
      CANCELLATION_CORRECTED_CHARGE_PUT_BACK:
        "Who cancelled corrected from $t(server.enum.cancelledBy.{{from}}) to $t(server.enum.cancelledBy.{{to}}); restaurant's charge of {{amount}} {{currency}} (cents) counts again, charge {{chargeId}}: {{note}}",
      PARTNER_CHARGE_WAIVED:
        "Restaurant's charge for $t(server.enum.partnerChargeReason.{{chargeReason}}) of {{amount}} {{currency}} (cents) taken back, charge {{chargeId}}: {{note}}",
      PARTNER_CHARGE_PUT_BACK:
        "Restaurant's charge for $t(server.enum.partnerChargeReason.{{chargeReason}}) of {{amount}} {{currency}} (cents) counts again, charge {{chargeId}}: {{note}}",

      SEEDED_COMPLETED: 'Seeded completed delivery',
      SEEDED_REASSIGNMENT: 'Seeded reassignment fixture',
    },

    // Pieces of a message that are only sometimes there (EVENT_PART_CODES).
    eventPart: {
      OFFER_DEADLINE: 'answer by {{at}}',
      OFFER_NO_DEADLINE: 'no deadline',
      OFFER_MOVED_BY_ADMIN: '; moved by an admin from the open offer to courier {{courierId}}',
      TIMING_TRAVEL_UNKNOWN: ', ready {{readyAt, clock}}, travel unknown',
      TIMING_TRAVEL: ', ready {{readyAt, clock}}, travel ~{{travelMinutes}} min, lead {{leadMinutes}} min',
      TIMING_LEAD: ', ready {{readyAt, clock}}, lead {{leadMinutes}} min',
      STACK_PAIRED: '; offered together with delivery {{otherDeliveryId}}, stops: {{stops, comma}}',
      ADD_ON:
        '; offered as one more order on the way, added to the job of delivery {{jobId}}{{figures}}, stops: {{stops, comma}}{{calm}}{{why}}',
      ADD_ON_FIGURES: ' (+{{extraKm}} km, +{{extraMinutes}} min)',
      ADD_ON_CARRYING_FOOD: '; the rider carries food, so twice the time to answer and no insistent ring',
      ADD_ON_FREE_RIDER_FOUND: '; a free rider was found, and the co-op offers an add on whenever it fits',
      ADD_ON_NO_FREE_RIDER: '; no free rider was found',
      STOP_PICKUP: 'pickup {{shortId}}',
      STOP_DROPOFF: 'drop off {{shortId}}',
      BOX: '$t(server.enum.boxSize.{{size}})',
      SKIPPED_UNTIL: 'courier {{courierId}} until {{until, clock}}',
      SKIPPED_FOR_GOOD: 'courier {{courierId}} (offer withdrawn)',
    },

    // Enum values as words, for the templates above (and for the apps).
    enum: {
      boxSize: { SMALL: 'Small', MEDIUM: 'Medium', LARGE: 'Large' },
      dayWord: { ONE: 'day', MANY: 'days' },
      cancelledBy: {
        RESTAURANT: 'the restaurant',
        CUSTOMER: 'the customer',
        COOP: 'the co-op',
        // Spec 0110: an old order that never recorded who cancelled.
        UNKNOWN: 'not recorded',
      },
      // Spec 0110: what a restaurant's charge was for.
      partnerChargeReason: {
        CANCELLATION: 'a cancellation',
        WAITING: 'a rider kept waiting',
        REMOVAL: 'a rider taken off the order',
        SPLIT_LEG: 'an extra leg of a split order',
      },
      // Spec 0112.
      harshWeather: { RAIN: 'rain', WIND: 'wind', COLD_SNOW: 'cold or snow', HEAT: 'heat', OTHER: 'other' },
      dispatchStopReason: { HEAT: 'heat', STORM: 'storm', OTHER: 'other reasons' },
      // Row 387: why a rider went Offline during a shift.
      riderOfflineCause: {
        RIDER: 'you switched to Offline',
        ADMIN: 'an admin set you Offline',
        CUT_OFF: 'your sessions were ended by a password change',
        LAST_CALL_ACCEPTED: 'you went Offline after your Last Call job',
        SYSTEM_START: 'the system set you Offline',
        DEACTIVATED: 'your account was deactivated by the co-op',
      },
      acceptGivenBackReason: {
        STOPPED: 'dispatch stopped',
        FAILING: 'not completed within ten minutes',
        SOS: 'the rider is in SOS',
        DEACTIVATED: 'the rider was deactivated',
      },
      arrivalHow: { DETECTED: ' (detected by the app)', TAPPED: ' (tapped by the rider)' },
      savedCustomerOutcome: {
        UPDATED: 'saved customer updated',
        NONE: 'no saved customer',
        CHANGED_SINCE: 'saved customer not changed: the restaurant moved its pin since the order',
      },
      reviewTopic: { OFFER: 'an offer', PAY: 'pay', OTHER: 'something else' },
      reviewOutcome: { STANDS: 'the decision stands', CHANGED: 'the decision was changed' },
      productReportKind: { WRONG_ITEM: 'a wrong item', MISSING_ITEM: 'a missing item' },
      productReportSource: { COURIER: 'by the rider', PARTNER: 'by the restaurant', ADMIN: 'by the co-op' },
      deliveryIssueReason: {
        WRONG_ADDRESS: 'Wrong address',
        NO_SIGNAL: 'No internet, GPS or signal',
        ORDER_HANDED: 'Order handed to the customer',
        FOOD_NOT_READY: 'Marked ready but not ready',
        OTHER: 'Other',
      },
      deliveryStatus: {
        CREATED: 'created',
        ASSIGNING_COURIER: 'looking for a rider',
        ACCEPTED: 'accepted',
        DISPATCHED: 'on the way to the restaurant',
        COURIER_ARRIVED_AT_PICKUP_LOCATION: 'at the restaurant',
        PICKED_UP: 'picked up',
        ON_THE_WAY: 'on the way to the customer',
        COURIER_ARRIVED_AT_DROPOFF_LOCATION: 'at the customer',
        DROPPED_OFF: 'delivered',
        CANCELED: 'cancelled',
        FAILED: 'failed',
      },
    },

    // Refusals by code (AC-6, src/localization/error-sentences.ts). The English is the server's own sentence.
    error: {
      // Row 292: a restaurant's own order, past restaurantHistoryDays.
      ORDER_OLDER_THAN_HISTORY:
        'This order is older than {{days}} $t(server.enum.dayWord.{{unit}}). The co-op can look it up for you.',
      API_KEY_DOES_NOT_WORK: 'This API key does not work. Ask the co-op for a new one.',
      API_KEY_IN_URL: 'Send the API key in the x-api-key header, not in the address.',
      CREDENTIALS_CHANGED: 'Your password or login email was changed. Log in again.',
      RESET_BY_EMAIL_OFF: "Reset by email isn't set up yet. Ask the co-op to set a new password.",
      RESET_CODE_REFUSED: 'That code is wrong or has expired. Ask for a new one.',
      RESET_PASSWORD_LENGTH: 'The new password must be 8 to 72 characters.',
      COMPLAINT_PHOTO_TYPE: 'The photo must be a JPEG or PNG image.',
      COMPLAINT_PHOTO_UNREADABLE: 'The photo could not be read. Try another one.',
      COMPLAINT_FINDING: 'Choose a finding.',
      COMPLAINT_UPHELD_NOTE: 'An upheld complaint needs a note saying why.',
      COMPLAINT_NOTE_LENGTH: 'Write the note in 1 to 1000 characters.',
      COMPLAINT_REPLY_LENGTH: 'Write your reply in 1 to 1000 characters.',
      COMPLAINT_TEXT_LENGTH: 'Write the complaint in 1 to 1000 characters.',
      COMPLAINT_WITHDRAW_REASON_LENGTH: 'Write why the complaint is withdrawn, in 1 to 1000 characters.',
      COMPLAINT_NO_RIDER: 'This order had no rider',
      COMPLAINT_ALREADY_OPEN: 'You already have an open complaint about this order.',
      COMPLAINT_ORDER_NOT_ENDED: 'You can complain about the rider once the order is delivered or cancelled.',
      COMPLAINT_RIDER_NOT_ON_ORDER: 'That rider never accepted this order.',
      COMPLAINT_AWAITING_REPLY: "Waiting for the rider's reply",
      COMPLAINT_CLOSED: 'This complaint is already decided or withdrawn.',
      COMPLAINT_ALREADY_REPLIED: 'This complaint already has a reply.',
      COMPLAINT_NOT_AWAITING_REPLY: 'This complaint is not waiting for a reply.',
      COMPLAINT_RIDER_CAN_REPLY:
        "The rider's account is active: the rider replies in the app. A reply can be entered for a rider only once their account is deactivated.",
      ACCOUNT_HOLDS_JOB: 'This rider holds a job. Move it first.',
      ACCOUNT_IN_SOS: 'This rider has an open SOS. Close it first.',
      ACCOUNT_IS_ADMIN: 'This login is also an admin. Take the admin role away first.',
      ACCOUNT_ALREADY_DEACTIVATED: "This rider's account is already deactivated.",
      ACCOUNT_NOT_DEACTIVATED: "This rider's account is not deactivated.",
      // Spec 0078 (AC-11, AC-9).
      ACCOUNT_ERASED: "This rider's details were erased, so the account can't be reactivated. Create a new one.",
      RESTAURANT_ERASED: "This restaurant's details were erased, so it can't be enabled or changed. Create a new one.",
      RESTAURANT_NEEDS_EMAIL: "This restaurant's login was erased. Give a new email to enable it.",
      TIME_WORKED_NOT_KEPT: 'The hours of these days are no longer kept. Choose later days.',
      ACCOUNT_NEEDS_EMAIL: "This rider's login was erased. Give a new email to reactivate the account.",
      DATA_REQUEST_NOT_FOUND: 'This request does not exist.',
      DATA_REQUEST_PHONE: 'Write the whole phone number. A number from another country needs its country code.',
      DATA_REQUEST_SUBJECT: 'Say who the request is about: a phone number for a customer, or the rider, or the restaurant.',
      DATA_REQUEST_RECEIVED_DAY: 'The day the request arrived must be a real day, today or earlier.',
      DATA_REQUEST_CLOSED: 'This request is closed.',
      DATA_REQUEST_IDENTITY: 'First confirm that you checked who is asking.',
      DATA_REQUEST_FORMAT: 'Choose a PDF or a data file, in Greek or English.',
      DATA_REQUEST_CONFIRM: "Confirm that you want to erase. It can't be undone.",
      DATA_REQUEST_NOT_ERASURE: 'This request does not ask to erase anything.',
      DATA_REQUEST_RIDER_ACTIVE: "This rider is still a member. End the membership first: deactivate the rider's account.",
      DATA_REQUEST_RESTAURANT_OPEN: 'This restaurant is still active. Disable it first.',
      DATA_REQUEST_OUTCOME: 'Choose how the request ended, and a reason only when it was refused.',
      DATA_REQUEST_IDENTITY_WAS_CONFIRMED: 'Who is asking was already confirmed, so choose another reason.',
      DATA_REQUEST_STILL_WAITING: 'Something still waits to be erased. Close the request as partly done.',
      WEBHOOK_ADDRESS_INVALID: 'The webhook address must be a whole web address (http:// or https://), at most 255 characters, with no user name or password.',
      WEBHOOK_ADDRESS_NOT_HTTPS: 'On this instance a webhook address must start with https://.',
      WEBHOOK_ADDRESS_NOT_PUBLIC: "This webhook address is not on the public internet, so it can't be used.",
      WEBHOOK_ADDRESS_MISSING: 'Give this restaurant a webhook address first.',
      WEBHOOK_SIGNING_UNAVAILABLE: "Messages can't be signed: the server's WEBHOOK_SECRET_KEY is missing or wrong.",
      WEBHOOK_MESSAGE_NOT_FOUND: 'This message does not exist.',
      WEBHOOK_MESSAGE_NOT_GIVEN_UP: 'Only a message that was given up can be sent again.',
      // Spec 0078 (AC-22, AC-23): the privacy notices and the co-op's details they print.
      NOTICE_CHANGED: 'Someone else changed or approved this notice meanwhile. Open it again to see the latest text.',
      NOTICE_GREEK_BLANK: 'The Greek text is empty. Write both before approving.',
      NOTICE_ENGLISH_BLANK: 'The English text is empty. Write both before approving.',
      NOTICE_MARKER_UNKNOWN: 'The marker {{marker}} does not exist. Correct it or remove it.',
      NOTICE_MARKER_EMPTY: 'The marker {{marker}} has no value yet. Fill it in under Settings first.',
      PRIVACY_DETAIL_TOO_LONG: '{{setting}} can be at most {{max}} characters.',
      PRIVACY_EMAIL_INVALID: '{{setting}} must be an email address, for example privacy@example.coop',
      PRIVACY_PHONE_INVALID: '{{setting}} must be a phone number: digits, optionally starting with +, for example +30 24210 12345',
      PRIVACY_DETAIL_IN_USE: "{{setting}} can't be emptied while a privacy notice is approved: the notices print it.",
      ACCOUNT_JUST_OFFERED: 'This rider was just offered a job. Try again in a moment.',
      ACCOUNT_WRONG_CURRENT_PASSWORD: 'Your current password is not right.',
      ACCOUNT_SAME_PASSWORD: 'Your new password must be different from the current one.',
      ACCOUNT_TOO_MANY_TRIES: 'Too many wrong passwords. Try again in an hour.',
      EMERGENCY_PHONE_NOT_INTERNATIONAL: 'Write the number with + and the country code, for example +30 691 234 5678.',
      RIDER_DEACTIVATED: "This rider's account is deactivated.",
      RIDER_OFFLINE: 'This rider is Offline, so they cannot be given a job.',
      RIDER_HAS_JOB: 'This rider has a job in progress, so they are not set Offline.',
      QUOTE_OUTSIDE_AREA: 'Pickup or dropoff location is beyond the geo area this instance serves.',
      QUOTE_NO_COURIER: 'No couriers are currently available to fulfill this delivery quote.',
      SETTING_NOT_NUMBER: '{{setting}} must be a number',
      SETTING_NEGATIVE: '{{setting}} cannot be negative',
      SETTING_WHOLE_CENTS: '{{setting}} must be a whole number of cents',
      SETTING_WHOLE_NUMBER: '{{setting}} must be a whole number',
      SETTING_ZERO_REFUSED: '{{setting}} cannot be 0',
      SETTING_MIN: '{{setting}} must be {{min}} or more',
      SETTING_MIN_OR_OFF: '{{setting}} must be {{min}} or more, or 0 to switch it off',
      SETTING_MAX: '{{setting}} must be {{max}} or less',
      // Row 252: the settings save's other refusals, coded like the number ones above.
      SETTING_NOT_BOOLEAN: '{{setting}} must be true or false',
      SETTINGS_CHANGED: 'The settings changed meanwhile, so nothing was saved. Look at the new values and save again.',
      SETTING_NOT_A_CHOICE: '{{setting}} must be one of: {{choices}}',
      SETTING_FEE_ABOVE_CEILING:
        "{{setting}} can be at most {{ceiling}}, the co-op's fee ceiling. Raise the ceiling first if the co-op decided a higher fee.",
      SETTING_CEILING_BELOW_FEE:
        '{{setting}} cannot be below the fee % in effect ({{fee}}). Lower the fee first, or in the same save.',
      SETTING_BOX_ORDER:
        '$t(server.enum.boxSize.{{smaller}}) ({{smallerUnits}} units) cannot take more room than $t(server.enum.boxSize.{{larger}}) ({{largerUnits}} units).',
      SETTING_FAIRNESS_ALL_ZERO:
        'The three core fairness weights (road time, earnings, waiting) cannot all be 0: the fairness matcher would have nothing to weigh.',
      // Spec 0078 (AC-4): the order history against the period customer details are kept.
      SETTING_HISTORY_PAST_CUSTOMER_DETAILS:
        'Restaurants would open orders whose customer is already erased: they see {{days}} days of orders, and customer details are kept for {{months}} months (counted as {{maxDays}} days).',
      SETTING_POLICY_VALUES: '{{setting}}: each payout policy must be a number from 0 to 100',
      SETTING_POLICY_NOT_IN_MENU: "{{setting}} '{{policy}}' is not in the payout policy menu. Allowed: {{allowed}}",
      SETTING_MENU_DROPS_POLICY:
        "The new payout policy menu leaves out '{{policy}}', the {{setting}} in force. Allowed: {{allowed}}. Send {{setting}} in the same save.",
      SETTING_POLICY_NAMES: '{{setting}}: each policy needs a Greek and an English name of at most {{max}} characters',
      SETTING_PRESETS_NOT_LIST: '{{setting}} must be a list of presets',
      SETTING_PRESETS_TOO_MANY: '{{setting}} can have at most {{max}} presets',
      SETTING_PRESET_SHAPE: '{{setting}} must be a list of presets, each a text or { el, en }',
      SETTING_PRESET_EMPTY: '{{setting}} cannot have an empty preset',
      SETTING_PRESET_TOO_LONG: '{{setting}}: each preset can be at most {{max}} characters',
      SETTING_DISPATCH_PHONE:
        'dispatchPhoneNumber must be a phone number: digits, optionally starting with +, for example +30 24210 12345',
      OFFLINE_POSITION_REFUSED: 'You are Offline, so no position is stored',
      ADD_ON_NOT_AUTOMATIC: 'One more order on the way is never accepted automatically. Open it and choose.',
      LEG_LABELS_LOCKED: 'This delivery is one leg of an order: its order reference and leg numbers cannot change.',
      PARTNER_EDIT_ORDER_ENDED: 'This order has ended, so it can no longer be changed.',
      PARTNER_EDIT_POINT_HELD:
        "A rider is already on this order, so its drop off point can't move. Message dispatch to change it.",
      PARTNER_EDIT_CHANGED: 'This order just changed. Look again before you save.',
      LEG_REFERENCE_REQUIRED: 'A leg needs an orderReference: it is what ties the legs of an order together.',
      SIBLING_LEG_HELD: 'This rider already carries another leg of the same order. Each leg goes to a different rider.',
      READY_ALREADY_READY: 'The food is already marked ready.',
      READY_PICKED_UP: 'The rider has already picked this order up.',
      READY_ORDER_ENDED: 'This order has ended.',
      READY_TOO_LATE: 'A ready time can be at most 3 hours after the order was placed.',
      READY_CHANGED: 'The ready time just changed. Look again.',
      USUAL_PREP_MINUTES: 'The usual prep time is a whole number of minutes from 0 to 90.',
      STACK_CHANGED:
        'One order of this pair changed before your answer arrived, so nothing was accepted. Check your offers again.',
      FINISH_NOT_AFTER_PICKUP: 'Only a picked up delivery can be marked delivered for the rider.',
      FINISH_NO_RIDER: 'This delivery has no rider to finish it for.',
      FINISH_TIME_OUT_OF_RANGE: "The delivery time must be after the rider's last step and not in the future.",
      FINISH_ALREADY_MOVED: 'This delivery has already moved on.',
      OFFER_NOT_OPEN: 'This offer has already ended or changed.',
      ORDER_HAS_RIDER: 'A rider already has this order.',
      ORDER_CHANGED_WHILE_OFFERING: 'This order changed while you were offering it. Look at it again.',
      // Row 387: said for every refusal with this code whose English carries an id.
      CANT_UPDATE_DELIVERY_STATUS: 'This order has changed, so this was not done. Check it again.',
      DELIVERY_CANT_BE_ACCEPTED: 'The order could not be accepted. Try again.',
      FINISH_FAILED: 'The finish could not be saved. Check the delivery before trying again.',
      FOOD_TIME_OUT_OF_RANGE: 'The time must be from the cancellation to 24 hours after it, and not in the future.',
      FOOD_NOT_AFTER_PICKUP: 'This delivery was not cancelled after pickup.',
      FOOD_NO_RIDER: 'This delivery has no rider.',
      FOOD_ALREADY_RECORDED: 'What happened to the food is already recorded.',
      FOOD_NOTHING_TO_CORRECT: 'Nothing is recorded yet to correct.',
      // Spec 0110: correcting who cancelled, and waiving a restaurant's charge or putting it back.
      CORRECTION_NOT_CANCELLED: 'This order is not cancelled, so there is nothing to correct.',
      CORRECTION_OF_REMOVAL:
        "This order was cancelled because the rider was taken off it after pickup, so who cancelled can't be corrected. A charge for it can still be waived.",
      CORRECTION_CHANGED: 'This order or its charge just changed, so nothing was saved. Look again.',
      CORRECTION_TOO_LATE: 'The 30 days to charge the restaurant for this cancellation have passed.',
      CHARGE_ON_BILL: 'This charge is on a bill. Undo that bill first.',
      CHARGE_ALREADY_WAIVED: 'This charge is already waived.',
      CHARGE_NOT_WAIVED: 'This charge is not waived.',
      CHARGE_PUT_BACK_TOO_LATE: 'A waived charge can be put back for 30 days. They have passed.',
      CHARGE_FOLLOWS_CANCELLATION:
        'This charge counts only while the restaurant is the one who cancelled. Correct who cancelled instead.',
      CHARGES_WAIVED: 'Some of these charges are waived.',
      ADMIN_REJECTED_REFUSED: "Declining is the rider's answer to an offer. To move it, hand it to another rider.",
      ADMIN_REASON_ONLY_ON_CANCEL: 'A written reason can only be sent with a cancel.',
      ADMIN_STEP_NEEDS_RIDER: 'This step needs a rider on the delivery. Give it to a rider first.',
      THIRD_DELIVERY_REFUSED:
        'This rider already holds two orders. A third is never allowed; move one of theirs first.',
      PERSONAL_DATA_WARNING:
        'Notes describe the place, never the person. This looks like it holds a name, phone or email.',
      INVALID_PHONE: 'This phone number does not look right',
      CUSTOMER_PHONE: "Write the customer's whole phone number. A number from another country needs its country code.",
      CUSTOMER_NAME_LENGTH: 'Write the customer name in 100 characters or fewer.',
      PICKUP_NAME_LENGTH: 'Write the pickup contact name in 100 characters or fewer.',
      PICKUP_BUSINESS_NAME_LENGTH: 'Write the pickup business name in 100 characters or fewer.',
      DROPOFF_BUSINESS_NAME_LENGTH: "Write the customer's business name in 100 characters or fewer.",
      PICKUP_NOTE_LENGTH: 'Write the pickup note in 255 characters or fewer.',
      DROPOFF_NOTE_LENGTH: 'Write the drop off note in 255 characters or fewer.',
      OUTSIDE_SERVICE_AREA: 'This address is outside the area the co-op serves',
      SOS_NOT_FOUND: 'This SOS was not found.',
      SOS_CLOSED: 'This SOS has already been closed.',
      SOS_DELIVERY_NOT_YOURS: 'This delivery is not yours.',
      COURIER_IN_SOS: 'This rider has an active SOS and cannot be given a delivery until it ends.',
      SPLIT_NOT_AT_PICKUP: 'You can ask to split an order only at the restaurant, before you pick it up.',
      SPLIT_ALREADY_OPEN: 'This order already has a split request waiting for dispatch.',
      SPLIT_NOT_OPEN: 'This split request was already answered or closed.',
      SPLIT_NO_OPEN_REQUEST: 'This order has no split request waiting.',
      SPLIT_TOO_MANY_LEGS: 'An order has at most 4 legs in all.',
      SPLIT_PICKUP_BLOCKED: 'Dispatch is splitting this order. Wait for the answer before you pick it up.',
      SPLIT_LEAVE_WAIT_BLOCKED:
        'Dispatch is splitting this order. Wait for the answer, or leave once the split limit has passed.',
      SPLIT_DELIVERY_CHANGED: 'This order changed before the split could be made. Look again.',
      BOX_SIZE_LOCKED: 'The size cannot change any more: a rider has already been offered this order.',
      COURIER_EMAIL_TAKEN: 'That email is already used by another account.',
      COURIER_PHONE_TAKEN: 'That phone is already used by another rider.',
      OFFER_HAS_ENDED: 'This offer has ended',
      SAVED_CUSTOMER_PHONE_CLASH: 'Another saved customer has this phone',
      MIXED_CREDENTIALS: 'Send either an API key or a login token, not both',
      PIN_ALREADY_MOVED: 'The pin was already moved for this delivery',
      PIN_ALREADY_THERE: 'The pin is already where you stand',
      PIN_WRONG_STATUS: 'The pin can be moved only between pickup and drop off',
      HAND_BACK_AT_RESTAURANT: 'You are at the restaurant. Report an issue or call dispatch to give this order back.',
      ORDER_CHANGED: 'This order changed. Check your jobs.',
      LEAVE_NOT_WAITING: 'You can only leave while you are waiting at the restaurant.',
      ROUTE_UNAVAILABLE: "The route can't be drawn right now.",
      ADDRESS_SEARCH_UNAVAILABLE: "Search isn't answering. Type the address and place the pin.",
      TOWN_NAME_TOO_LONG: 'The town name can be at most 60 characters.',
      ROAD_DISTANCES_UNAVAILABLE:
        'Road distances are not available right now, so this cannot be priced. Try again in a minute.',
      REMOVAL_ORDER_CHANGED: 'This order changed while you were deciding. Look at the row again.',
      REMOVAL_ALREADY_OPEN: 'A removal request is already open for this order.',
      REMOVAL_BOARD_STALE: 'This order moved on since the board was loaded. Reload and try again.',
      REMOVAL_LAST_REASON: 'At least one reason must stay on the list.',
      REMOVAL_NOTE_REQUIRED: 'This reason needs a note. Say what happened.',
      REMOVAL_REASON_GONE: 'That reason is no longer on the list. Pick another.',
      REMOVAL_REQUEST_NOT_OPEN: 'This request has already been answered or withdrawn.',
      REVIEW_ANSWER_LENGTH: 'Write the reason for the answer, in 1 to 2000 characters.',
      REVIEW_CORRECTION_NOT_ALLOWED:
        'A pay correction can only be added when the answer is "changed" and the request is about a delivery.',
      REVIEW_NOTE_LENGTH: 'Write what you want looked at again, in 1 to 1000 characters.',
      REVIEW_NOT_FOUND: 'Review request not found',
      REVIEW_NOT_OPEN: 'This review request has already been answered or withdrawn.',
      SHIFTS_OFF: 'Shifts are off.',
      SHIFT_FULL: 'This shift just filled up.',
      SHIFT_STARTED: 'This shift has already started.',
      SHIFT_OVERLAP: 'You already have a shift at that time.',
      SHIFT_ALREADY_BOOKED: 'You already booked this shift.',
      SHIFT_NOT_YOURS: 'This booking is no longer yours to change.',
      SHIFT_SWAP_JUST_TAKEN: 'This swap was just taken.',
      SHIFT_OWN_SWAP: "You can't take your own swap.",
      SHIFT_SLOT_REMOVED: 'This slot was removed. You can still drop it.',
      SHIFT_NOT_ON_SCHEDULE: 'This shift is not on the schedule.',
      SHIFT_NO_OPEN_SWAP: 'No open swap here.',
      SHIFT_CLOSED: 'This shift is closed on that date.',
      SHIFT_DATE_CHANGED: 'This date just changed. Look again.',
      SHIFT_DATE_REOPEN_TOO_LATE:
        'A rider is still booked and was told they can drop until the start, so this date stays closed.',
      SHIFT_DATE_OUT_OF_RANGE: 'Pick a date from today to a year ahead.',
      SHIFT_DATE_CLOSED_WITH_LIMIT: 'A closed shift takes no rider limit.',
      SHIFT_DATE_NOTHING_CHANGED: 'Close the shift, change its riders or add a note.',
      SHIFT_DATE_NOTE_TOO_LONG: 'The note can have up to 100 characters.',
      SHIFT_MINIMUM_ABOVE_LIMIT: "The minimum can't be above the rider limit.",
      OFFLINE_ITEM_MISSING: 'This item is not on the list.',
      OFFLINE_ITEM_ALREADY_FOLLOWED_UP: 'This item was already followed up.',
      // Thrown with params (spec 0054, AC-6): the numbers travel in the answer's `params`.
      BOX_OVER_CAPACITY:
        'This would put the rider past a full box: they hold {{heldUnits}} of {{boxUnits}} units and this order takes {{deliveryUnits}}. Confirm to assign anyway.',
      // Thrown with params as well (spec 0054, AC-6, review of 2026-11-22): sentences with a number, a time or
      // a name in them (src/localization/coded-sentence.ts). Times are ISO in `params`, shown on Athens time.
      LEAVE_WAIT_TOO_SOON:
        'You can leave {{minutes}} min after the promised time, or after you arrived if that was later.',
      SPLIT_LEAVE_TOO_SOON: 'You can leave after {{minutes}} min without an answer from dispatch.',
      SHIFT_DROP_TOO_LATE:
        'This shift can no longer be dropped. You could drop it until {{until, when}}; you can still offer it as a swap.',
      LEG_TAKEN: 'Leg {{legNumber}} of {{legCount}} of this order was already sent.',
      LEG_COUNT_MISMATCH:
        'This order was sent as {{sentCount}} legs; leg {{legNumber}} of {{legCount}} does not match.',
      PARTNER_DISABLED: 'The co-op has disabled this restaurant: {{reason}}',
      PARTNER_DISABLED_NO_REASON: 'The co-op has disabled this restaurant: no reason given',
      PARTNER_PAUSED: 'Ordering is paused until {{until, clock}}.',
      DISPATCH_STOPPED_RESTAURANT: 'Delivery is stopped until {{until, when}} ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPPED_RESTAURANT_OPEN: 'Delivery is stopped until dispatch restarts ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPPED_ADMIN: 'Dispatch is stopped until {{until, when}}.',
      DISPATCH_STOPPED_ADMIN_OPEN: 'Dispatch is stopped until it is restarted.',
      WEATHER_SUPPLEMENT_PERCENT_NOT_SET: 'Set the harsh weather percentage first.',
      WEATHER_SUPPLEMENT_ALREADY_ON: 'The harsh weather supplement is already on.',
      WEATHER_SUPPLEMENT_ALREADY_OFF: 'The harsh weather supplement is already off.',
      WEATHER_SUPPLEMENT_END_PAST: 'Pick an end time in the future.',
      WEATHER_SUPPLEMENT_NO_SUCH_TIME: "This time doesn't exist. Pick another.",
      WEATHER_SUPPLEMENT_NOT_FOUND: 'This harsh weather period was not found.',
      DISPATCH_STOP_REASON_TEXT_LENGTH: 'Write the reason in 140 characters or fewer.',
      DISPATCH_STOP_START_PAST: 'A scheduled stop must start in the future.',
      DISPATCH_STOP_NEEDS_END: 'A scheduled stop needs an end time.',
      DISPATCH_STOP_END_NOT_AFTER_START:
        'The end must come after the start. For a stop through midnight, set the end on the next day.',
      DISPATCH_STOP_OVERLAP: 'Another dispatch stop already covers part of that time.',
      DISPATCH_STOP_ALREADY_ON: 'Dispatch is already stopped. Restart it first, or change that stop.',
      DISPATCH_STOP_ALREADY_ENDED: 'This dispatch stop has already ended or been cancelled.',
      DISPATCH_STOP_START_NO_SUCH_TIME: 'The start time does not exist in Athens time.',
      DISPATCH_STOP_END_NO_SUCH_TIME: 'The end time does not exist in Athens time.',
      ADMIN_DISPLAY_NAME_LENGTH: 'Write your name in 60 characters or fewer.',
      ADMIN_DISPLAY_NAME_MISSING: 'Send a name, or an empty one to clear it.',
      // Spec 0108: dashboard logins.
      LOGIN_CLOSED: 'This login is closed. Ask an admin.',
      RESTAURANT_EMAIL_ADMIN_ONLY: 'Only an admin can give a restaurant a new login email.',
      DASHBOARD_LOGIN_NOT_FOUND: 'This login was not found.',
      DASHBOARD_LOGIN_OWN: "You can't change your own login here.",
      DASHBOARD_LOGIN_MIXED: "This login is also a rider's or a restaurant's, so it can't be changed here.",
      DASHBOARD_LOGIN_IS_CLOSED: 'This login is closed. Reopen it first.',
      DASHBOARD_LOGIN_ALREADY_CLOSED: 'This login is already closed.',
      DASHBOARD_LOGIN_ALREADY_OPEN: 'This login is already open.',
      DASHBOARD_LOGIN_SAME_ROLE: 'This login already has that role.',
      DASHBOARD_LOGIN_NAME_MISSING: 'Write a name.',
      // Spec 0117: the phones signed in to a rider's account.
      SIGNED_OUT: 'You were signed out. Log in again.',
      SIGN_OUT_DURING_SOS: 'You have an open SOS. Try again when it ends.',
    },

    // Sentences that are not refusals, by code (spec 0054, AC-2, review of 2026-11-22). A dispatch stop's
    // banner: the view sends `messageCode` and `messageParams` beside its English `message`.
    notice: {
      // Spec 0112.
      WEATHER_SUPPLEMENT_RIDER: 'Harsh weather: +{{percent}}% on new orders, until {{endsAt, when}}',
      WEATHER_SUPPLEMENT_RIDER_OPEN: 'Harsh weather: +{{percent}}% on new orders',
      WEATHER_SUPPLEMENT_RESTAURANT: 'Harsh weather supplement is on ($t(server.enum.harshWeather.{{weather}})), until {{endsAt, when}}.',
      WEATHER_SUPPLEMENT_RESTAURANT_OPEN: 'Harsh weather supplement is on ($t(server.enum.harshWeather.{{weather}})).',
      WEATHER_SUPPLEMENT_RESTAURANT_OTHER: 'Harsh weather supplement is on, until {{endsAt, when}}.',
      WEATHER_SUPPLEMENT_RESTAURANT_OTHER_OPEN: 'Harsh weather supplement is on.',
      DISPATCH_STOPPED_RIDER: 'Dispatch is stopped until {{until, when}} ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPPED_RIDER_OPEN: 'Dispatch is stopped until the co-op restarts it ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPPED_RESTAURANT: 'Delivery is stopped until {{until, when}} ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPPED_RESTAURANT_OPEN: 'Delivery is stopped until dispatch restarts ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPS_RIDER: 'Dispatch stops {{startsAt, day}} {{startsAt, clock}} to {{endsAt, when}} ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPS_RIDER_SAME_DAY:
        'Dispatch stops {{startsAt, day}} {{startsAt, clock}} to {{endsAt, clock}} ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPS_RIDER_OPEN:
        'Dispatch stops {{startsAt, day}} from {{startsAt, clock}} until dispatch restarts ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPS_RESTAURANT:
        'Delivery stops {{startsAt, day}} {{startsAt, clock}} to {{endsAt, when}} ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPS_RESTAURANT_SAME_DAY:
        'Delivery stops {{startsAt, day}} {{startsAt, clock}} to {{endsAt, clock}} ($t(server.enum.dispatchStopReason.{{reason}})).',
      DISPATCH_STOPS_RESTAURANT_OPEN:
        'Delivery stops {{startsAt, day}} from {{startsAt, clock}} until dispatch restarts ($t(server.enum.dispatchStopReason.{{reason}})).',
      // Row 387: the rider's own Offline records on the Shifts screen.
      SHIFT_WENT_OFFLINE:
        'You went Offline at {{offlineAt, clock}} during your shift {{shiftStartsAt, day}}, {{startTime}} to {{endTime}}: $t(server.enum.riderOfflineCause.{{cause}}).',
      SHIFT_WENT_OFFLINE_NO_CAUSE:
        'You went Offline at {{offlineAt, clock}} during your shift {{shiftStartsAt, day}}, {{startTime}} to {{endTime}}.',
      SHIFT_OFFLINE_NO_EFFECT: 'This changes nothing about your offers or pay.',
      // Row 387: why a webhook message failed. They follow "Last answer:", so no capital and no full stop.
      WEBHOOK_NO_ADDRESS: 'no address',
      WEBHOOK_CANNOT_SIGN: 'cannot sign',
      WEBHOOK_INTERNAL_ERROR: 'internal error',
      WEBHOOK_NO_ANSWER: 'no answer in {{seconds}} s',
      WEBHOOK_CONNECTION_REFUSED: 'connection refused',
      WEBHOOK_ADDRESS_NOT_FOUND: 'address not found',
      WEBHOOK_NOT_PUBLIC: 'address not public',
      WEBHOOK_CONNECTION_ERROR: 'connection error',
      WEBHOOK_REDIRECT: 'redirect {{status}}',
    },

    // The dispatch board's row sentences (an attention row's `detailCode` and `detailParams`, beside its
    // English `detail`). A row's `note`, when it has one, is the person's own words and goes on a second
    // line as written.
    board: {
      NOT_OFFERED_YET: 'Not offered yet, food ready {{readyAt, clock}}',
      NO_COURIER_ACCEPTED: 'No rider yet',
      WAITING_DISPATCH_STOPPED: 'Waiting, dispatch is stopped',
      OFFERED: 'Offered to {{rider}}, unanswered',
      OFFERED_PAIR: 'Offered to {{rider}} together with {{otherOrder}}, unanswered',
      OFFERED_ADD_ON:
        'Offered to {{rider}} as one more order on the way with {{job}} (+{{extraKm, decimal}} km, +{{extraMinutes}} min), unanswered',
      OFFERED_ADD_ON_NO_FIGURES: 'Offered to {{rider}} as one more order on the way with {{job}}, unanswered',
      // Spec 0069 (AC-2): an offer with no deadline left unanswered past the co-op's offerStuckMinutes.
      STUCK_OFFER: 'Stuck offer: {{rider}} has not answered',
      STUCK_OFFER_PAIR: 'Stuck offer: {{rider}} has not answered, together with {{otherOrder}}',
      STUCK_OFFER_ADD_ON: 'Stuck offer: {{rider}} has not answered, one more order with {{job}}',
      RESTAURANT_LATE: '{{rider}} waiting at {{restaurant}}, food was due {{promisedAt, clock}}',
      RIDER_REPORT: '{{rider}} reported: $t(server.enum.deliveryIssueReason.{{reason}})',
      REMOVAL_PAID: '{{rider}} asks to come off this order: {{label}} (Paid)',
      REMOVAL_NOT_PAID: '{{rider}} asks to come off this order: {{label}} (Not paid)',
      REMOVAL_PAID_PICKED_UP:
        '{{rider}} asks to come off this order: {{label}} (Paid). Food already picked up: approving cancels the order.',
      REMOVAL_NOT_PAID_PICKED_UP:
        '{{rider}} asks to come off this order: {{label}} (Not paid). Food already picked up: approving cancels the order.',
      // Spec 0109 (AC-9, AC-10): money unfinished more than a day after it was earned; after 30 days nothing retries it.
      PAY_OWED: 'Pay still owed to the rider. The app keeps trying.',
      PAY_OWED_STOPPED: 'Pay still owed to the rider. The app stopped trying, it needs fixing by hand.',
      MONEY_RECORDS_UNFINISHED: 'Payment records unfinished. The app keeps trying.',
      MONEY_RECORDS_UNFINISHED_STOPPED: 'Payment records unfinished. The app stopped trying, they need fixing by hand.',
    },

    // Row 251: lines the server writes into a chat thread, in the thread owner's language.
    chat: {
      REPORT_LINE: 'Reported: $t(server.enum.deliveryIssueReason.{{reason}})',
      // Spec 0078 (AC-17): no name and no number, only that it happened and why.
      SAVED_CUSTOMER_ERASED: 'The co-op deleted one of your saved customers, because they asked us to erase their data.',
    },
    // Mails (cross check 8), in the reader's User.language.
    mail: {
      resetSubject: 'Password reset code for {{coop}}',
      resetBody:
        "Type this code in the app to set a new password. It works for 15 minutes. If you didn't ask for it, ignore this email.",
      // Row 246: a restaurant's reset, typed on the website's sign in page.
      resetBodyWebsite:
        "Type this code on the sign in page to set a new password. It works for 15 minutes. If you didn't ask for it, ignore this email.",
      emailChangedSubject: 'Your login email for {{coop}} was changed',
      emailChangedBody:
        'Your login email for {{coop}} was changed to {{newEmail}}. If you did not expect this, contact the co-op.',
      coopFallback: 'the co-op',
    },
  },
}

// The shape every language file must have: the same keys, each a string.
export type Translations = typeof en
