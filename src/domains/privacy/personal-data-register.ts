// Spec 0078 (AC-29): the one personal data register. Every database column is listed here once, under what it
// is. The nightly erasing follows it; the copies people ask for and the cleaned backup will follow it too.
//
// Adding a column to prisma/schema.prisma? Add its name here, under the kind that fits, or the test beside this
// file fails. Ask: could this value tell someone who a person is, where they live, or what they said? If yes, it
// is not a RECORD, and the part of spec 0078 that erases its kind must cover it too.
import { Prisma } from '@prisma/types'

export type PersonalDataKind =
  // Not about who a person is: ids of things, dates, amounts, codes, the co-op's own settings. Kept.
  | 'RECORD'
  // An id naming the rider, the restaurant's login or the admin a record belongs to. Kept: it names nobody once
  // that person's own row is erased.
  | 'PERSON_ID'
  // A customer's details: erased from a delivery customerDetailsRetentionMonths after it ended.
  | 'CUSTOMER'
  // A door, a customer's or a restaurant's. A Location row can be shared, so it is replaced, never changed.
  | 'ADDRESS'
  // A rider's name, contacts, preferences and own figures. Contacts and preferences go when the rider is deactivated,
  // the name recordsRetentionYears later, the riders compared for an offer after offerComparisonRetentionMonths.
  | 'RIDER'
  // Where a rider is, or was during an SOS. The live position goes livePositionRetentionMinutes after the phone's last
  // report.
  | 'POSITION'
  // A restaurant's name, contacts and webhook. Erased only when it asks.
  | 'RESTAURANT'
  // An admin's name or login, copied into a record.
  | 'ADMIN'
  // Emails, passwords, keys and push tokens.
  | 'LOGIN'
  // People's own words, or a photo. They may name anyone. Erased caseTextRetentionMonths after a case closed or a short
  // reason was written (closed-cases.ts, case-text-erasure.repository.ts); chat and address notes have their own period.
  | 'FREE_TEXT'
  // An event's sentence and its values: mostly codes and amounts, sometimes someone's words (event-notes.ts) or a
  // customer's door (customer-erasing.ts). Only those two are erased, never the event.
  | 'EVENT_TEXT'
  // A folded copy of other columns, kept in step by a database trigger, so erasing those erases it.
  | 'SEARCH_COPY'

// `Partial<Record<K, V>>` is an object whose keys may be any of K: a table lists only the kinds it has.
export type TableRegister = Partial<Record<PersonalDataKind, readonly string[]>>

// `Record<Prisma.ModelName, ...>` needs an entry for every table, so a new table missing here fails typecheck.
export const PERSONAL_DATA_REGISTER: Record<Prisma.ModelName, TableRegister> = {
  // ---- People and their logins ----
  User: {
    LOGIN: ['email', 'password', 'username', 'apiKeyHash'],
    ADMIN: ['displayName'],
    RECORD: [
      'id',
      'role',
      'apiKeyCreatedAt',
      'apiKeyRemovedByResetAt',
      'credentialsChangedAt',
      'closedAt',
      'language',
      'createdAt',
      'updatedAt',
    ],
  },
  Courier: {
    RIDER: ['firstName', 'lastName', 'phoneNumber', 'emergencyContactName', 'emergencyContactPhone', 'stripeAccountId'],
    // Prisma cannot read `currentLocation` (a PostGIS point), so its own column list leaves it out.
    POSITION: ['currentLocation', 'currentLocationAt'],
    SEARCH_COPY: ['searchFold'],
    PERSON_ID: ['userId', 'deactivatedByUserId'],
    RECORD: [
      'id',
      'node_uri',
      'status',
      'deliverySetting',
      'rejectedOffers',
      'deactivatedAt',
      'personalErasedAt',
      'stripeAccountStatus',
      'createdAt',
      'updatedAt',
    ],
  },
  CourierSetting: {
    // `deliveryPolygon` is the other column Prisma cannot read.
    RIDER: [
      'deliveryPolygon',
      'vehicleType',
      'preferredAreas',
      'shiftAvailability',
      'deliveryPreferences',
      'foodPreferences',
      'earningGoals',
      'deliverySpeed',
      'restaurantTypes',
      'cuisineTypes',
      'preferredRestaurantPartners',
      'dietaryRestrictions',
      'payRate',
    ],
    PERSON_ID: ['courierId'],
    RECORD: ['id', 'createdAt', 'updatedAt'],
  },
  CourierDevice: {
    LOGIN: ['token'],
    PERSON_ID: ['courierId'],
    RECORD: ['id', 'loginId', 'platform', 'createdAt'],
  },
  // The phones signed in to a rider's account (spec 0117). Each goes when it signs out, or the night after its login ends.
  CourierLogin: {
    RIDER: ['phoneModel'],
    PERSON_ID: ['courierId'],
    RECORD: ['id', 'platform', 'createdAt', 'expiresAt'],
  },
  CourierStatusChange: {
    PERSON_ID: ['courierId', 'adminUserId'],
    RECORD: ['id', 'fromStatus', 'toStatus', 'cause', 'createdAt'],
  },
  CourierAccountChange: {
    // The field's value before and after: a name, a phone, an emergency contact.
    RIDER: ['oldValue', 'newValue'],
    FREE_TEXT: ['reason'],
    PERSON_ID: ['courierId', 'actorUserId'],
    RECORD: ['id', 'actorIsRider', 'kind', 'field', 'createdAt'],
  },
  Partner: {
    RESTAURANT: ['name', 'logo', 'phoneNumber', 'webhookUrl'],
    // Spec 0079: the encrypted secrets that sign messages to the restaurant's own system; erased with its address.
    LOGIN: ['webhookSecretEncrypted', 'webhookPreviousSecretEncrypted'],
    FREE_TEXT: ['disabledReason'],
    PERSON_ID: ['userId'],
    RECORD: [
      'id',
      'webhookSecretCreatedAt',
      'webhookPreviousSecretUntil',
      'usualPrepMinutes',
      'busyExtraMinutes',
      'pausedUntil',
      'disabledAt',
      'personalErasedAt',
      'createdAt',
      'updatedAt',
      'pickupLocationId',
    ],
  },
  PartnerAvailabilityChange: {
    FREE_TEXT: ['reason'],
    PERSON_ID: ['actorUserId'],
    RECORD: ['id', 'partnerId', 'action', 'actorRole', 'extraMinutes', 'pausedUntil', 'createdAt'],
  },
  SavedCustomer: {
    CUSTOMER: [
      'name',
      'phone',
      'notes',
      'addressLine1',
      'addressLine2',
      'city',
      'zipCode',
      'latitude',
      'longitude',
      'formattedAddress',
      'floor',
      'doorbell',
    ],
    RECORD: ['id', 'lastUsedAt', 'pinMovedByRiderAt', 'createdAt', 'updatedAt', 'partnerId'],
  },

  // ---- Deliveries ----
  // The CUSTOMER columns of Delivery and DeliveryQuote are exactly what the customer eraser blanks
  // (customer-erasing.ts; the register's test compares the two), plus `dropoffLocationId`, which it points at an
  // area only row instead.
  Delivery: {
    CUSTOMER: [
      'dropoffName',
      'dropoffPhoneNumber',
      'dropoffBusinessName',
      'dropoffNotes',
      'dropoffSellerNotes',
      'dropoffVerification',
      'dropoffFloor',
      'dropoffDoorbell',
      'dropoffCorrectedLatitude',
      'dropoffCorrectedLongitude',
      'dropoffLocationId',
      'customerNotes',
      'undeliverableReason',
      'pickupNotes',
      'pickupVerification',
      'returnVerification',
      'externalUserInfo',
      'orderItems',
      'imageType',
      'imageName',
      'imageData',
    ],
    RESTAURANT: ['pickupName', 'pickupPhoneNumber', 'pickupBusinessName'],
    SEARCH_COPY: ['searchFold'],
    PERSON_ID: ['courierId', 'matchedCourierId', 'rejectedByCouriers'],
    // `orderReference` and `externalId` are the restaurant's own numbers, needed for bills and legs.
    RECORD: [
      'id',
      'pickupLocationId',
      'pickupReadyAt',
      'pickupDeadlineAt',
      'dropoffReadyAt',
      'dropoffEta',
      'dropoffDeadlineAt',
      'dropoffPointCorrectedAt',
      'acceptedAt',
      'handBackUntil',
      'readyAt',
      'foodReadyAt',
      'boxSize',
      'boxUnits',
      'boxSizeAssumed',
      'deliverableAction',
      'undeliverableAction',
      'deliveryTypes',
      'requiresDropoffSignature',
      'requiresId',
      'orderReference',
      'orderTotalValue',
      'legNumber',
      'legCount',
      'status',
      'currencyCode',
      'pickupTypes',
      'idempotencyKey',
      'externalStoreId',
      'externalId',
      'partnerId',
      'deliveryQuoteId',
      'totalCost',
      'fee',
      'feePercentage',
      'pay',
      'tips',
      'totalCompensation',
      'offeredAt',
      'offerExpiresAt',
      'offerGroupId',
      'stopSequence',
      'addOnExtraMetres',
      'addOnExtraSeconds',
      'cancelledBy',
      'cancelledFromStatus',
      'cancelledAt',
      'cancellationPayoutPolicy',
      'foodOutcome',
      'foodOutcomeAt',
      'customerErasedAt',
      'createdAt',
      'updatedAt',
      'promisedReadyAt',
      'arrivedAtPickupAt',
      'undispatchedAt',
      'waitPayOwedAt',
    ],
  },
  DeliveryQuote: {
    CUSTOMER: ['dropoffName', 'dropoffPhoneNumber', 'dropoffLocationId'],
    RESTAURANT: ['pickupName', 'pickupPhoneNumber'],
    RECORD: [
      'id',
      'quote',
      'quoteRangeFrom',
      'quoteRangeTo',
      'feePercentage',
      'source',
      'baseFee',
      'distanceFee',
      'weatherPercent',
      'weatherFee',
      'weatherSupplementId',
      'currency',
      'duration',
      'distance',
      'distanceUnit',
      'expiresAt',
      'pickupReadyAt',
      'pickupDeadlineAt',
      'dropoffReadyAt',
      'dropoffEta',
      'dropoffDeadlineAt',
      'orderTotalValue',
      'createdAt',
      'updatedAt',
      'pickupLocationId',
      'partnerId',
      'deliveryId',
    ],
  },
  Location: {
    ADDRESS: [
      'addressLine1',
      'addressLine2',
      'street',
      'houseNumber',
      'zipCode',
      'formattedAddress',
      'longitude',
      'latitude',
    ],
    RECORD: ['id', 'city', 'state', 'stateCode', 'countryCode', 'area', 'isAreaOnly', 'createdAt', 'updatedAt'],
  },
  DeliveryEvent: {
    EVENT_TEXT: ['message', 'messageParams'],
    PERSON_ID: ['courierId', 'adminUserId'],
    RECORD: [
      'id',
      'transitionSuccessful',
      'type',
      'actor',
      'eventSource',
      'oldStatus',
      'newStatus',
      'messageCode',
      'deliveryId',
      'occurredAt',
      'createdAt',
      'updatedAt',
    ],
  },
  OfferReason: {
    // `values`: the offered rider's own figures. `candidates`: the other riders compared (AC-8).
    RIDER: ['values', 'candidates'],
    PERSON_ID: ['courierId'],
    RECORD: [
      'id',
      'deliveryEventId',
      'deliveryId',
      'strategy',
      'weights',
      'score',
      'candidateCount',
      'ridersInRange',
      'leftOutNoRecentPosition',
      'kind',
      'createdAt',
    ],
  },

  // ---- Notes about places ----
  LocationNote: {
    FREE_TEXT: ['note'],
    ADDRESS: ['latitude', 'longitude'],
    PERSON_ID: ['courierId'],
    RECORD: ['id', 'actor', 'locationId', 'deliveryId', 'lastConfirmedAt', 'createdAt', 'updatedAt'],
  },
  LocationNoteFlag: {
    FREE_TEXT: ['reason'],
    PERSON_ID: ['courierId'],
    RECORD: ['id', 'locationNoteId', 'createdAt'],
  },
  LocationNoteReaction: {
    PERSON_ID: ['courierId'],
    RECORD: ['id', 'reaction', 'locationNoteId', 'createdAt', 'updatedAt'],
  },
  AddressNoteDeletion: {
    PERSON_ID: ['adminUserId'],
    RECORD: ['id', 'locationNoteId', 'createdAt'],
  },

  // ---- Cases ----
  Complaint: {
    // `photoKey` names the stored photo, which is deleted with it.
    FREE_TEXT: ['text', 'riderReply', 'outcome', 'withdrawnReason', 'photoKey'],
    PERSON_ID: [
      'openFor',
      'filerCourierId',
      'filerAdminId',
      'aboutCourierId',
      'replyEnteredByUserId',
      'decidedByUserId',
      'withdrawnByUserId',
    ],
    RECORD: [
      'id',
      'filedBy',
      'about',
      'category',
      'status',
      'createdAt',
      'deliveryId',
      'filerPartnerId',
      'repliedAt',
      'replyEnteredForRider',
      'finding',
      'decidedAt',
      'withdrawnAt',
      'textErasedAt',
    ],
  },
  ReviewRequest: {
    FREE_TEXT: ['note', 'answer'],
    PERSON_ID: ['openFor', 'courierId', 'answeredByUserId'],
    RECORD: [
      'id',
      'topic',
      'status',
      'createdAt',
      'dueAt',
      'answeredAt',
      'outcome',
      'withdrawnAt',
      'textErasedAt',
      'deliveryId',
    ],
  },
  DeliveryRemovalRequest: {
    FREE_TEXT: ['note', 'decisionNote'],
    PERSON_ID: ['courierId', 'decidedByUserId'],
    RECORD: [
      'id',
      'deliveryId',
      'reasonId',
      'label',
      'labelEl',
      'paidToRider',
      'chargedToRestaurant',
      'status',
      'openFor',
      'createdAt',
      'decidedAt',
      'payAmount',
      'payPolicy',
      'afterPickup',
      'settledAt',
      'textErasedAt',
    ],
  },
  DeliveryIssue: {
    FREE_TEXT: ['note'],
    PERSON_ID: ['courierId', 'handledByUserId'],
    RECORD: ['id', 'deliveryId', 'reason', 'createdAt', 'handledAt', 'textErasedAt'],
  },
  ProductReport: {
    FREE_TEXT: ['note', 'resolution'],
    PERSON_ID: ['reporterUserId', 'resolvedByUserId'],
    // `itemName` is a dish, kept on purpose.
    RECORD: ['id', 'deliveryId', 'kind', 'source', 'itemName', 'resolvedAt', 'textErasedAt', 'createdAt'],
  },
  SplitRequest: {
    FREE_TEXT: ['adminNote'],
    PERSON_ID: ['courierId', 'answeredByUserId'],
    RECORD: [
      'id',
      'deliveryId',
      'proposedLegs',
      'finalLegs',
      'status',
      'openFor',
      'createdAt',
      'answeredAt',
      'waitOwedAt',
      'textErasedAt',
    ],
  },
  SosIncident: {
    FREE_TEXT: ['note'],
    PERSON_ID: ['courierId', 'closedByUserId'],
    RECORD: [
      'id',
      'clientId',
      'deliveryId',
      'startedAt',
      'createdAt',
      'safeAt',
      'falseAlarmAt',
      'closedAt',
      'outcome',
      'pointsDeletedAt',
      'textErasedAt',
    ],
  },
  SosLocationPoint: {
    POSITION: ['latitude', 'longitude', 'accuracyMetres', 'recordedAt'],
    RECORD: ['id', 'incidentId', 'createdAt'],
  },

  // ---- Talking ----
  ChatThread: {
    PERSON_ID: ['courierId'],
    RECORD: ['id', 'partnerId', 'lastMessageAt', 'dispatchLastReadAt', 'createdAt'],
  },
  ChatMessage: {
    FREE_TEXT: ['body'],
    PERSON_ID: ['senderUserId'],
    RECORD: ['id', 'threadId', 'senderKind', 'deliveryId', 'clientMessageId', 'createdAt'],
  },
  Comment: {
    FREE_TEXT: ['text'],
    PERSON_ID: ['likers', 'courierId'],
    RECORD: ['id', 'likes', 'commentableId', 'commentableType', 'createdAt', 'updatedAt'],
  },

  // ---- Shifts ----
  ShiftSlot: {
    RECORD: [
      'id',
      'weekday',
      'startMinute',
      'endMinute',
      'riderCap',
      'minRiders',
      'createdAt',
      'updatedAt',
      'removedAt',
    ],
  },
  // The note is published to every rider as a co-op record, and its dialog asks to name no one (spec 0111). One that still
  // holds a phone, an email or a customer's name becomes a code in the cleaned copy (spec 0113).
  ShiftDateChange: {
    PERSON_ID: ['changedByUserId'],
    RECORD: ['id', 'shiftSlotId', 'date', 'closed', 'riderCap', 'note', 'createdAt', 'updatedAt'],
  },
  ShiftSlotChange: {
    PERSON_ID: ['changedByUserId'],
    RECORD: ['id', 'shiftSlotId', 'action', 'before', 'after', 'createdAt'],
  },
  ShiftBooking: {
    PERSON_ID: ['courierId'],
    RECORD: [
      'id',
      'shiftSlotId',
      'date',
      'startsAt',
      'endsAt',
      'capAtBooking',
      'status',
      'swapOfferedAt',
      'createdAt',
      'endedAt',
    ],
  },
  ShiftBookingEvent: {
    PERSON_ID: ['courierId', 'otherCourierId', 'adminUserId', 'followedUpByUserId'],
    RECORD: [
      'id',
      'shiftBookingId',
      'type',
      'createdAt',
      'courierStatusChangeId',
      'cause',
      'offlineAt',
      'followedUpAt',
    ],
  },

  // ---- Money ----
  CourierCompensation: {
    FREE_TEXT: ['message'],
    PERSON_ID: ['courierId'],
    RECORD: [
      'id',
      'amount',
      'currencyCode',
      'reason',
      'policy',
      'deliveryId',
      'cancellationOf',
      'waitOf',
      'removalOf',
      'returnOf',
      'reviewOf',
      'splitWaitOf',
      'waitMinutes',
      'stopReturnOf',
      'settledAt',
      'createdAt',
    ],
  },
  PartnerCharge: {
    ADMIN: ['waivedByLabel'],
    FREE_TEXT: ['waiveReason'],
    PERSON_ID: ['waivedByUserId'],
    RECORD: [
      'id',
      'partnerId',
      'deliveryId',
      'cancellationOf',
      'waitOf',
      'removalOf',
      'splitLegOf',
      'splitWaitOf',
      'amount',
      'currencyCode',
      'reason',
      'createdAt',
      'invoicedAt',
      'billId',
      'waitMinutes',
      'waivedAt',
      'waivedCause',
    ],
  },
  PartnerBill: {
    ADMIN: ['billedByLabel', 'undoneByLabel'],
    FREE_TEXT: ['undoReason'],
    PERSON_ID: ['billedByUserId', 'undoneByUserId'],
    RECORD: ['id', 'partnerId', 'month', 'reference', 'createdAt', 'undoneAt'],
  },
  PartnerBillLine: { RECORD: ['id', 'billId', 'chargeId'] },
  // Spec 0108: who gave dashboard access to whom.
  DashboardLoginChange: {
    PERSON_ID: ['userId', 'actorUserId'],
    RECORD: ['id', 'kind', 'oldRole', 'newRole', 'createdAt'],
  },
  StatementDownload: {
    PERSON_ID: ['adminUserId', 'courierId'],
    RECORD: ['id', 'month', 'format', 'createdAt'],
  },
  Earning: {
    PERSON_ID: ['courierId'],
    RECORD: ['id', 'total', 'pending', 'received', 'payoutMethod', 'createdAt', 'updatedAt'],
  },
  Payout: {
    PERSON_ID: ['courierId'],
    RECORD: ['id', 'amount', 'arrivalDate', 'description', 'statementDescriptor', 'status', 'paymentId'],
  },
  Transfer: {
    // The rider's account at the payment provider.
    RIDER: ['destination', 'destinationPayment'],
    PERSON_ID: ['courierId'],
    RECORD: ['id', 'createdAt', 'updatedAt', 'transferId', 'amount', 'amountReversed', 'reversed', 'paymentId'],
  },
  Payment: {
    RECORD: ['id', 'createdAt', 'updatedAt', 'capturedAt', 'canceledAt', 'amount', 'status', 'deliveryId', 'provider'],
  },
  StripePaymentData: {
    // The card a customer paid with, at the payment provider. No payment is taken yet (rows 38 to 43).
    CUSTOMER: ['paymentMethodId'],
    RECORD: ['id', 'paymentIntentId', 'latestChargeId', 'paymentId'],
  },
  Refund: {
    RECORD: ['id', 'createdAt', 'updatedAt', 'refundId', 'amount', 'description', 'reason', 'status', 'paymentId'],
  },

  // ---- The co-op's own settings and records ----
  Config: { RECORD: ['key', 'type', 'value'] },
  SettingChange: {
    PERSON_ID: ['changedByUserId'],
    RECORD: ['id', 'key', 'subject', 'oldValue', 'newValue', 'createdAt', 'reason'],
  },
  RemovalReason: {
    RECORD: [
      'id',
      'label',
      'labelEl',
      'paidToRider',
      'chargedToRestaurant',
      'needsNote',
      'position',
      'removedAt',
      'createdAt',
      'updatedAt',
    ],
  },
  DispatchStop: {
    FREE_TEXT: ['reasonText'],
    PERSON_ID: ['createdByUserId', 'endedByUserId', 'cancelledByUserId'],
    RECORD: ['id', 'reason', 'startsAt', 'endsAt', 'createdAt', 'startedAt', 'endedAt', 'cancelledAt', 'endWorkDoneAt'],
  },
  WeatherSupplement: {
    PERSON_ID: ['startedByUserId', 'endedByUserId'],
    RECORD: ['id', 'weather', 'percent', 'startsAt', 'endsAt', 'endedAt'],
  },
  WeatherSupplementEndChange: {
    PERSON_ID: ['changedByUserId'],
    RECORD: ['id', 'weatherSupplementId', 'oldEndsAt', 'newEndsAt', 'createdAt'],
  },
  // PostGIS's own table of map projections.
  spatial_ref_sys: { RECORD: ['srid', 'auth_name', 'auth_srid', 'srtext', 'proj4text'] },

  // ---- Privacy (spec 0078) ----
  PrivacyNoticeVersion: {
    PERSON_ID: ['approvedByUserId'],
    RECORD: ['id', 'audience', 'contentEl', 'contentEn', 'createdAt', 'updatedAt', 'approvedAt', 'showAgain'],
  },
  DataRequest: {
    // Held only while the request is open (a CHECK in the database).
    CUSTOMER: ['phone'],
    PERSON_ID: ['courierId', 'closedByUserId'],
    RECORD: [
      'id',
      'kind',
      'subjectKind',
      'partnerId',
      'receivedAt',
      'dueAt',
      'identityConfirmedAt',
      'status',
      'outcome',
      'refusalReason',
      'closedAt',
      'createdAt',
    ],
  },
  DataRequestAction: {
    PERSON_ID: ['adminUserId'],
    RECORD: ['id', 'requestId', 'action', 'counts', 'createdAt'],
  },
  ErasedRecord: { RECORD: ['id', 'requestId', 'recordType', 'recordId', 'createdAt', 'erasedAt'] },
  RetentionRun: { RECORD: ['id', 'job', 'startedAt', 'finishedAt', 'succeeded', 'erasedCount'] },
  // Spec 0079: messages to restaurants' own systems. No customer data (the body is built when sent); deleted 7 days
  // after delivery, 30 after giving up (partner-webhook-message-retention). The admin who sent one again is an id.
  PartnerWebhookMessage: {
    PERSON_ID: ['resentByUserId'],
    RECORD: [
      'id',
      'deliveryId',
      'partnerId',
      'sequence',
      'eventType',
      'oldStatus',
      'newStatus',
      'occurredAt',
      'status',
      'tries',
      'nextTryAt',
      'lastTryAt',
      'lastAnswer',
      'deliveredAt',
      'givenUpAt',
      'resentAt',
      'createdAt',
    ],
  },
}

// Personal data kept outside the database. No test can find these, so this list is kept by hand, for the notices
// (spec 0078, AC-26) and for whoever adds a new place:
// - Redis: password reset codes (gone after 15 minutes) and job payloads, which hold ids only.
// - The photo storage (MinIO, bucket `complaints`): complaint photos, deleted with their complaint's text.
// - Server logs: ids and counts only, kept 30 days.
// - Each app's own storage on the phone or in the browser: the login, the language, and in the courier app the
//   areas of past jobs for up to two months (spec 0042).
