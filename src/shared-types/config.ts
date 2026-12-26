import { BoxSize, EnumDistanceUnit } from '@prisma/types'
import { EnumCourierDietaryRestrictions } from './courier'
import { EnumCourierCompensationCalculationType } from './courier-compensation-calculation'
import { EnumCourierMatcherType } from './courier-matching'
import { EnumAddOnMoment, EnumTwoOrderPolicy } from './stacking'
import { EnumDeliveryDurationCalculationType } from './delivery-duration'
import { EnumGeoCalculationType } from './geo-calculation'
import { EnumQuoteCalculationType } from './quote-calculation'
import { EnumCurrency } from './currency'
import { FeatureCollection, Polygon, MultiPolygon } from 'geojson'

export type InstanceConfigSettings = {
  courierMatcherType: EnumCourierMatcherType
  quoteCalculationType: EnumQuoteCalculationType
  geoCalculationType: EnumGeoCalculationType
  deliveryDurationCalculationType: EnumDeliveryDurationCalculationType
  courierCompensationCalculationType: EnumCourierCompensationCalculationType
  maxAssignmentDistance: number | null
  maxDriftDistance: number | null
  quoteExpirationMinutes: number | null
  feePercentageAmount: number | null
  // Spec 0041: the highest fee % a save accepts, a whole number from 0 to 100.
  feePercentageCeiling: number
  // Price of one Config.distanceUnit of travel, in minor currency units (e.g. 150 = EUR 1.50
  // per kilometre when distanceUnit is KILOMETERS). A fairness parameter: it lives here, in
  // the Config table, so members can vote it — never in code.
  quoteRatePerDistanceUnit: number | null
  // Fixed part of every delivery's price, in whole cents (200 = EUR 2.00), paid to the rider in
  // full on top of the distance part. Set by the co-op like the rate above (spec 0001).
  quoteBaseFee: number | null
  defaultCourierPayRate: number | null
  defaultMaxWorkingHours: number | null
  defaultDietaryRestrictions: EnumCourierDietaryRestrictions | null
  distanceUnit: EnumDistanceUnit | null
  currency: EnumCurrency | null
  details: InstanceDetails
  updatedAt: string | null
  registeredRegistries: string[]
  reassignmentPayoutPolicies: Record<string, number>
  // Row 390: each policy's name in both languages, by its code. A removed policy keeps its name.
  reassignmentPayoutPolicyNames: Record<string, PayoutPolicyName>
  reassignmentPayoutDefaultPolicy: string
  // Offer expiry (spec 0002), set by co-op representatives. When on, the server ends an
  // automatic offer nobody answered after offerExpirySeconds and offers the delivery to the next
  // rider. noCourierRetrySeconds is how often a delivery nobody could take is matched again.
  offerExpiryEnabled: boolean
  offerExpirySeconds: number
  noCourierRetrySeconds: number
  // Offers timed to food readiness (spec 0031), set by co-op representatives. Off by default.
  offerTimingEnabled: boolean
  offerLeadMinutes: number
  offerTimingCandidates: number
  // Stacked orders (spec 0048, AC-1), set by co-op representatives. Off by default.
  stackingEnabled: boolean
  twoOrderPolicy: EnumTwoOrderPolicy
  twoOrderDelayLimitMinutes: number
  // Mid job add ons (spec 0048, AC-1, row 81), set by co-op representatives. Off by default.
  addOnOffersEnabled: boolean
  addOnMoment: EnumAddOnMoment
  // Restaurant delay pay (spec 0033), set by co-op representatives.
  waitPayEnabled: boolean
  waitPayFreeMinutes: number
  waitPayCentsPerMinute: number
  waitLimitMinutes: number
  // Spec 0047 (AC-2): minutes after a split flag before the rider may leave, if no admin answered.
  splitAnswerMinutes: number
  // Time worked (spec 0040): the longest Offline that still counts as a break inside a shift.
  shiftBreakMinutes: number
  returnTripPayPercent: number
  // Spec 0112: what harsh weather adds to an order's pay, in percent; 0 means it can't be switched on.
  weatherSupplementPercent: number
  // Box model (spec 0043): the box units each size takes, and the size an order with none sent counts as.
  boxUnitsSmall: number
  boxUnitsMedium: number
  boxUnitsLarge: number
  boxDefaultSize: BoxSize
  // Fairness matcher (spec 0044): the three weights, the riders scored, the minimum time online today.
  fairnessWeightRoadTime: number
  fairnessWeightEarnings: number
  fairnessWeightWaiting: number
  fairnessWeightShift: number
  fairnessCandidateLimit: number
  fairnessMinOnlineMinutes: number
  // Saved customers (spec 0005): one nobody has ordered for in this many months is deleted.
  savedCustomerRetentionMonths: number
  // Order history (spec 0017): a restaurant sees its ended orders from this many days back.
  restaurantHistoryDays: number
  sosLocationRetentionDays: number
  // The free hand back (spec 0020): seconds after accepting; 0 switches it off.
  handBackSeconds: number
  // The skip list (row 144): minutes a rider who declined or missed an offer is not offered that delivery again.
  offerSkipMinutes: number
  // Row 147: minutes a declined or missed pair is not offered together again; 0 means no block.
  stackPairBlockMinutes: number
  // Arrival detection (spec 0021): metres from a stop that count as arrived; 0 switches it off.
  arrivalRadiusMetres: number
  // Spec 0066: minutes after which a rider's last position is too old for automatic matching; 0 = off.
  positionMaxAgeMinutes: number
  // Spec 0069: minutes after which the board marks an unanswered offer with no deadline as stuck; 0 = never.
  offerStuckMinutes: number
  // Shifts (spec 0026): the co-op switch, and the hours before a shift's start it may still be dropped.
  shiftsEnabled: boolean
  shiftDropNoticeHours: number
  // The co-op's dispatch line riders call from the job screen (row 72); null when none is set.
  dispatchPhoneNumber: string | null
  // Spec 0072: the town riders see as the drop off area when no neighbourhood is known, in Greek; '' when none is set.
  townName: string
  // Spec 0015: the payout policy (a key of reassignmentPayoutPolicies) that pays a rider whose
  // job is cancelled after they accepted it. The stored key, or the fallback when none is stored.
  cancellationPayoutPolicy: string
  // Chat (spec 0034): the one tap presets for dispatch and for riders, and how many days messages are kept.
  // Each preset in both languages since spec 0054 (AC-7).
  chatQuickRepliesDispatch: ChatPreset[]
  // Row 260: dispatch's presets in a restaurant's thread; the list above is used in riders' threads.
  chatQuickRepliesDispatchPartner: ChatPreset[]
  chatQuickRepliesCourier: ChatPreset[]
  chatRetentionDays: number
  // Address notes (spec 0053): days a note about a place (rider, admin or restaurant) is kept when no rider
  // other than its author upvotes it.
  addressNoteRetentionDays: number
  // Review requests (spec 0038): whole days a person has to answer, and the largest pay correction in cents.
  reviewAnswerDays: number
  reviewCorrectionMaxCents: number
  // Privacy periods (spec 0078): how long personal data is kept before the nightly jobs erase it.
  // AC-1: months after a delivery ended before its customer's details are erased.
  customerDetailsRetentionMonths: number
  // AC-6: days a quote no delivery used is kept.
  unusedQuoteRetentionDays: number
  // AC-7: months after a case closed before its free text and photo are erased.
  caseTextRetentionMonths: number
  // AC-8: months the list of the other riders compared for an offer is kept.
  offerComparisonRetentionMonths: number
  // AC-9, AC-11, AC-19: years work records, and a former rider's or restaurant's name, are kept.
  recordsRetentionYears: number
  // AC-10: minutes a rider's live position is kept when their phone stops refreshing it.
  livePositionRetentionMinutes: number
  // AC-23: the co-op's four details, printed in the privacy notices through their markers; '' until a representative
  // types them.
  privacyControllerName: string
  privacyControllerAddress: string
  privacyEmail: string
  privacyPhone: string
}

export type InstanceDetails = {
  name: string
  link: string
  websocketLink: string
  region: FeatureCollection | Polygon | MultiPolygon | null
  imageUrl: string
  rulesUrl: string
  rulesContent: string
  descriptionUrl: string
  descriptionContent: string
  termsOfServiceUrl: string
  termsOfServiceContent: string
  privacyPolicyUrl: string
}

export type InstanceCourierDefaults = {
  defaultCourierPayRate: number | null
  defaultMaxWorkingHours: number | null
  defaultDietaryRestrictions: EnumCourierDietaryRestrictions | null
}

export type InstanceConfigSettingOptions = {
  courierMatcherType: EnumCourierMatcherType[]
  quoteCalculationType: EnumQuoteCalculationType[]
  geoCalculationType: EnumGeoCalculationType[]
  deliveryDurationCalculationType: EnumDeliveryDurationCalculationType[]
  courierCompensationCalculationType: EnumCourierCompensationCalculationType[]
  defaultDietaryRestrictions: EnumCourierDietaryRestrictions[]
  distanceUnit: EnumDistanceUnit[]
  currency: EnumCurrency[]
}

export enum ConfigKey {
  COURIER_APP_MIN_VERSION = 'courierAppMinVersion',
  PARTNER_APP_MIN_VERSION = 'partnerAppMinVersion',
  COURIER_MATCHER_TYPE = 'courierMatcherType',
  QUOTE_CALCULATION_TYPE = 'quoteCalculationType',
  QUOTE_RATE_PER_DISTANCE_UNIT = 'quoteRatePerDistanceUnit',
  QUOTE_BASE_FEE = 'quoteBaseFee',
  QUOTE_TO_DELIVERY_CONVERSION_TYPE = 'quoteToDeliveryConversionType',
  DELIVERY_DURATION_CALCULATION_TYPE = 'deliveryDurationCalculationType',
  GEO_CALCULATION_TYPE = 'geoCalculationType',
  COURIER_COMPENSATION_CALCULATION_TYPE = 'courierCompensationCalculationType',
  FEE_PERCENTAGE_AMOUNT = 'feePercentageAmount',
  FEE_PERCENTAGE_CEILING = 'feePercentageCeiling',
  MAX_ASSIGNMENT_DISTANCE = 'maxAssignmentDistance',
  QUOTE_EXPIRATION_MINUTES = 'quoteExpirationMinutes',
  DEFAULT_COURIER_PAY_RATE = 'defaultCourierPayRate',
  DEFAULT_MAX_WORKING_HOURS = 'defaultMaxWorkingHours',
  DEFAULT_DIETARY_RESTRICTIONS = 'defaultDietaryRestrictions',
  DISTANCE_UNIT = 'distanceUnit',
  CURRENCY = 'currency',
  MAX_DRIFT_DISTANCE = 'maxDriftDistance',
  DETAILS = 'details',
  UPDATED_AT = 'updatedAt',
  REGISTERED_REGISTRIES = 'registeredRegistries',
  REASSIGNMENT_PAYOUT_POLICIES = 'reassignmentPayoutPolicies',
  REASSIGNMENT_PAYOUT_POLICY_NAMES = 'reassignmentPayoutPolicyNames',
  REASSIGNMENT_PAYOUT_DEFAULT_POLICY = 'reassignmentPayoutDefaultPolicy',
  OFFER_EXPIRY_ENABLED = 'offerExpiryEnabled',
  OFFER_EXPIRY_SECONDS = 'offerExpirySeconds',
  NO_COURIER_RETRY_SECONDS = 'noCourierRetrySeconds',
  OFFER_TIMING_ENABLED = 'offerTimingEnabled',
  OFFER_LEAD_MINUTES = 'offerLeadMinutes',
  OFFER_TIMING_CANDIDATES = 'offerTimingCandidates',
  STACKING_ENABLED = 'stackingEnabled',
  TWO_ORDER_POLICY = 'twoOrderPolicy',
  TWO_ORDER_DELAY_LIMIT_MINUTES = 'twoOrderDelayLimitMinutes',
  ADD_ON_OFFERS_ENABLED = 'addOnOffersEnabled',
  ADD_ON_MOMENT = 'addOnMoment',
  WAIT_PAY_ENABLED = 'waitPayEnabled',
  WAIT_PAY_FREE_MINUTES = 'waitPayFreeMinutes',
  SHIFT_BREAK_MINUTES = 'shiftBreakMinutes',
  WAIT_PAY_CENTS_PER_MINUTE = 'waitPayCentsPerMinute',
  WAIT_LIMIT_MINUTES = 'waitLimitMinutes',
  SPLIT_ANSWER_MINUTES = 'splitAnswerMinutes',
  RETURN_TRIP_PAY_PERCENT = 'returnTripPayPercent',
  WEATHER_SUPPLEMENT_PERCENT = 'weatherSupplementPercent',
  BOX_UNITS_SMALL = 'boxUnitsSmall',
  BOX_UNITS_MEDIUM = 'boxUnitsMedium',
  BOX_UNITS_LARGE = 'boxUnitsLarge',
  BOX_DEFAULT_SIZE = 'boxDefaultSize',
  FAIRNESS_WEIGHT_ROAD_TIME = 'fairnessWeightRoadTime',
  FAIRNESS_WEIGHT_EARNINGS = 'fairnessWeightEarnings',
  FAIRNESS_WEIGHT_WAITING = 'fairnessWeightWaiting',
  FAIRNESS_WEIGHT_SHIFT = 'fairnessWeightShift',
  FAIRNESS_CANDIDATE_LIMIT = 'fairnessCandidateLimit',
  FAIRNESS_MIN_ONLINE_MINUTES = 'fairnessMinOnlineMinutes',
  SAVED_CUSTOMER_RETENTION_MONTHS = 'savedCustomerRetentionMonths',
  RESTAURANT_HISTORY_DAYS = 'restaurantHistoryDays',
  HAND_BACK_SECONDS = 'handBackSeconds',
  OFFER_SKIP_MINUTES = 'offerSkipMinutes',
  STACK_PAIR_BLOCK_MINUTES = 'stackPairBlockMinutes',
  SOS_LOCATION_RETENTION_DAYS = 'sosLocationRetentionDays',
  ARRIVAL_RADIUS_METRES = 'arrivalRadiusMetres',
  POSITION_MAX_AGE_MINUTES = 'positionMaxAgeMinutes',
  OFFER_STUCK_MINUTES = 'offerStuckMinutes',
  SHIFTS_ENABLED = 'shiftsEnabled',
  SHIFT_DROP_NOTICE_HOURS = 'shiftDropNoticeHours',
  DISPATCH_PHONE_NUMBER = 'dispatchPhoneNumber',
  TOWN_NAME = 'townName',
  CANCELLATION_PAYOUT_POLICY = 'cancellationPayoutPolicy',
  CHAT_QUICK_REPLIES_DISPATCH = 'chatQuickRepliesDispatch',
  CHAT_QUICK_REPLIES_DISPATCH_PARTNER = 'chatQuickRepliesDispatchPartner',
  CHAT_QUICK_REPLIES_COURIER = 'chatQuickRepliesCourier',
  CHAT_RETENTION_DAYS = 'chatRetentionDays',
  ADDRESS_NOTE_RETENTION_DAYS = 'addressNoteRetentionDays',
  REVIEW_ANSWER_DAYS = 'reviewAnswerDays',
  REVIEW_CORRECTION_MAX_CENTS = 'reviewCorrectionMaxCents',
  CUSTOMER_DETAILS_RETENTION_MONTHS = 'customerDetailsRetentionMonths',
  UNUSED_QUOTE_RETENTION_DAYS = 'unusedQuoteRetentionDays',
  CASE_TEXT_RETENTION_MONTHS = 'caseTextRetentionMonths',
  OFFER_COMPARISON_RETENTION_MONTHS = 'offerComparisonRetentionMonths',
  RECORDS_RETENTION_YEARS = 'recordsRetentionYears',
  LIVE_POSITION_RETENTION_MINUTES = 'livePositionRetentionMinutes',
  PRIVACY_CONTROLLER_NAME = 'privacyControllerName',
  PRIVACY_CONTROLLER_ADDRESS = 'privacyControllerAddress',
  PRIVACY_EMAIL = 'privacyEmail',
  PRIVACY_PHONE = 'privacyPhone',
  // Spec 0078 (AC-9): not a setting. The latest moment the nightly job deleted work records up to; only it writes this.
  RECORDS_ERASED_BEFORE = 'recordsErasedBefore',
}

// Fallbacks used ONLY when the Config row is missing (same role as DEFAULT_CURRENCY).
// The operative, member-votable values live in the Config table.
// Policy values are percentage of totalCompensation (piece-rate):
// FULL_COMPENSATION = 100% (worker-centered default), HALF_COMPENSATION = 50%, NO_COMPENSATION = 0%.
// Tips are excluded as they stay with whoever completes the delivery.
export const FALLBACK_REASSIGNMENT_PAYOUT_POLICIES: Record<string, number> = {
  FULL_COMPENSATION: 100,
  HALF_COMPENSATION: 50,
  NO_COMPENSATION: 0,
}
export const FALLBACK_REASSIGNMENT_PAYOUT_DEFAULT_POLICY = 'FULL_COMPENSATION'
// Spec 0015: a cancelled job pays in full until the co-op votes otherwise (value 4).
export const FALLBACK_CANCELLATION_PAYOUT_POLICY = 'FULL_COMPENSATION'

export type ConfigMap = {
  [key in ConfigKey]?: string | number | boolean | null | InstanceDetails | string[]
}

// Spec 0054 (AC-7): one chat preset in Greek and English. One may be empty (not written yet); the reader
// then sees the other (chatPresetText).
export type ChatPreset = { el: string; en: string }

// Row 390: a payout policy's name. Both are always filled in.
export type PayoutPolicyName = { el: string; en: string }
