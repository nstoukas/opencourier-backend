import { EnumDistanceUnit, PrismaClient } from '@prisma/types'
import {
  EnumCourierCompensationCalculationType,
  EnumCourierDietaryRestrictions,
  EnumCourierMatcherType,
  EnumDeliveryDurationCalculationType,
  EnumGeoCalculationType,
  EnumQuoteCalculationType,
  EnumQuoteToDeliveryConversionServiceType,
  FALLBACK_REASSIGNMENT_PAYOUT_POLICIES,
  FALLBACK_REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
} from 'src/shared-types/index'
import { SEEDED_INSTANCE_CURRENCY } from './instance-currency'
import {
  DEFAULT_NO_COURIER_RETRY_SECONDS,
  DEFAULT_OFFER_EXPIRY_ENABLED,
  DEFAULT_WAIT_LIMIT_MINUTES,
  DEFAULT_SPLIT_ANSWER_MINUTES,
  DEFAULT_RETURN_TRIP_PAY_PERCENT,
  DEFAULT_WEATHER_SUPPLEMENT_PERCENT,
  DEFAULT_BOX_UNITS_SMALL,
  DEFAULT_BOX_UNITS_MEDIUM,
  DEFAULT_BOX_UNITS_LARGE,
  DEFAULT_BOX_DEFAULT_SIZE,
  DEFAULT_FAIRNESS_WEIGHT_ROAD_TIME,
  DEFAULT_FAIRNESS_WEIGHT_EARNINGS,
  DEFAULT_FAIRNESS_WEIGHT_WAITING,
  DEFAULT_FAIRNESS_WEIGHT_SHIFT,
  DEFAULT_FAIRNESS_CANDIDATE_LIMIT,
  DEFAULT_FAIRNESS_MIN_ONLINE_MINUTES,
  DEFAULT_WAIT_PAY_CENTS_PER_MINUTE,
  DEFAULT_WAIT_PAY_ENABLED,
  DEFAULT_WAIT_PAY_FREE_MINUTES,
  DEFAULT_SHIFT_BREAK_MINUTES,
  DEFAULT_FEE_PERCENTAGE_CEILING,
  DEFAULT_OFFER_LEAD_MINUTES,
  DEFAULT_OFFER_TIMING_CANDIDATES,
  DEFAULT_OFFER_TIMING_ENABLED,
  DEFAULT_STACKING_ENABLED,
  DEFAULT_TWO_ORDER_POLICY,
  DEFAULT_TWO_ORDER_DELAY_LIMIT_MINUTES,
  DEFAULT_ADD_ON_OFFERS_ENABLED,
  DEFAULT_ADD_ON_MOMENT,
  DEFAULT_OFFER_EXPIRY_SECONDS,
  DEFAULT_SAVED_CUSTOMER_RETENTION_MONTHS,
  DEFAULT_RESTAURANT_HISTORY_DAYS,
  DEFAULT_HAND_BACK_SECONDS,
  DEFAULT_OFFER_SKIP_MINUTES,
  DEFAULT_STACK_PAIR_BLOCK_MINUTES,
  DEFAULT_SOS_LOCATION_RETENTION_DAYS,
  DEFAULT_ARRIVAL_RADIUS_METRES,
  DEFAULT_POSITION_MAX_AGE_MINUTES,
  DEFAULT_OFFER_STUCK_MINUTES,
  DEFAULT_SHIFTS_ENABLED,
  DEFAULT_SHIFT_DROP_NOTICE_HOURS,
  DEFAULT_CHAT_QUICK_REPLIES_DISPATCH,
  DEFAULT_CHAT_QUICK_REPLIES_DISPATCH_PARTNER,
  DEFAULT_CHAT_QUICK_REPLIES_COURIER,
  DEFAULT_CHAT_RETENTION_DAYS,
  DEFAULT_ADDRESS_NOTE_RETENTION_DAYS,
  DEFAULT_REVIEW_ANSWER_DAYS,
  DEFAULT_REVIEW_CORRECTION_MAX_CENTS,
  DEFAULT_CUSTOMER_DETAILS_RETENTION_MONTHS,
  DEFAULT_UNUSED_QUOTE_RETENTION_DAYS,
  DEFAULT_CASE_TEXT_RETENTION_MONTHS,
  DEFAULT_OFFER_COMPARISON_RETENTION_MONTHS,
  DEFAULT_RECORDS_RETENTION_YEARS,
  DEFAULT_LIVE_POSITION_RETENTION_MINUTES,
} from 'src/constants'
import { SEEDED_QUOTE_RATE_PER_DISTANCE_UNIT, SEEDED_QUOTE_BASE_FEE } from './instance-pay-defaults'

export async function seedInitialInstanceConfig(prisma: PrismaClient) {
  const details = {
    name: '',
    link: '',
    websocketLink: '',
    region: null,
    imageUrl: '',
    rulesUrl: '',
    rulesContent: '',
    descriptionUrl: '',
    descriptionContent: '',
    termsOfServiceUrl: '',
    termsOfServiceContent: '',
    privacyPolicyUrl: '',
  }

  const initialConfigsData = {
    // Spec 0044 (AC-7): fairness is the default matcher (operator decision, 2026-11-20).
    courierMatcherType: EnumCourierMatcherType.FAIRNESS,
    quoteCalculationType: EnumQuoteCalculationType.BY_DISTANCE,
    geoCalculationType: EnumGeoCalculationType.HAVERSINE,
    deliveryDurationCalculationType: EnumDeliveryDurationCalculationType.SIMPLE,
    courierCompensationCalculationType: EnumCourierCompensationCalculationType.FROM_QUOTE_FROM,
    maxAssignmentDistance: 100,
    maxDriftDistance: 0,
    quoteExpirationMinutes: 10,
    feePercentageAmount: 10,
    feePercentageCeiling: DEFAULT_FEE_PERCENTAGE_CEILING,
    quoteRatePerDistanceUnit: SEEDED_QUOTE_RATE_PER_DISTANCE_UNIT,
    quoteBaseFee: SEEDED_QUOTE_BASE_FEE,
    defaultCourierPayRate: 1,
    defaultMaxWorkingHours: 8,
    defaultDietaryRestrictions: [EnumCourierDietaryRestrictions.NONE],
    distanceUnit: EnumDistanceUnit.KILOMETERS,
    currency: SEEDED_INSTANCE_CURRENCY,
    quoteToDeliveryConversionType: EnumQuoteToDeliveryConversionServiceType.SIMPLE,
    details,
    updatedAt: new Date().toISOString(),
    registeredRegistries: [],
    reassignmentPayoutPolicies: FALLBACK_REASSIGNMENT_PAYOUT_POLICIES,
    reassignmentPayoutDefaultPolicy: FALLBACK_REASSIGNMENT_PAYOUT_DEFAULT_POLICY,
    // Offer expiry ships off (spec 0002); a representative switches it on when the co-op decides.
    offerExpiryEnabled: DEFAULT_OFFER_EXPIRY_ENABLED,
    offerExpirySeconds: DEFAULT_OFFER_EXPIRY_SECONDS,
    noCourierRetrySeconds: DEFAULT_NO_COURIER_RETRY_SECONDS,
    offerTimingEnabled: DEFAULT_OFFER_TIMING_ENABLED,
    offerLeadMinutes: DEFAULT_OFFER_LEAD_MINUTES,
    offerTimingCandidates: DEFAULT_OFFER_TIMING_CANDIDATES,
    // Stacked orders ship off (spec 0048); the assembly decides.
    stackingEnabled: DEFAULT_STACKING_ENABLED,
    twoOrderPolicy: DEFAULT_TWO_ORDER_POLICY,
    twoOrderDelayLimitMinutes: DEFAULT_TWO_ORDER_DELAY_LIMIT_MINUTES,
    // Mid job add ons ship off too (spec 0048, row 81).
    addOnOffersEnabled: DEFAULT_ADD_ON_OFFERS_ENABLED,
    addOnMoment: DEFAULT_ADD_ON_MOMENT,
    waitPayEnabled: DEFAULT_WAIT_PAY_ENABLED,
    waitPayFreeMinutes: DEFAULT_WAIT_PAY_FREE_MINUTES,
    shiftBreakMinutes: DEFAULT_SHIFT_BREAK_MINUTES,
    waitPayCentsPerMinute: DEFAULT_WAIT_PAY_CENTS_PER_MINUTE,
    waitLimitMinutes: DEFAULT_WAIT_LIMIT_MINUTES,
    splitAnswerMinutes: DEFAULT_SPLIT_ANSWER_MINUTES,
    returnTripPayPercent: DEFAULT_RETURN_TRIP_PAY_PERCENT,
    weatherSupplementPercent: DEFAULT_WEATHER_SUPPLEMENT_PERCENT,
    // Spec 0043: placeholders until the field study (row 7).
    boxUnitsSmall: DEFAULT_BOX_UNITS_SMALL,
    boxUnitsMedium: DEFAULT_BOX_UNITS_MEDIUM,
    boxUnitsLarge: DEFAULT_BOX_UNITS_LARGE,
    boxDefaultSize: DEFAULT_BOX_DEFAULT_SIZE,
    // Spec 0044: the operator's starting weights (2026-11-20).
    fairnessWeightRoadTime: DEFAULT_FAIRNESS_WEIGHT_ROAD_TIME,
    fairnessWeightEarnings: DEFAULT_FAIRNESS_WEIGHT_EARNINGS,
    fairnessWeightWaiting: DEFAULT_FAIRNESS_WEIGHT_WAITING,
    fairnessWeightShift: DEFAULT_FAIRNESS_WEIGHT_SHIFT,
    fairnessCandidateLimit: DEFAULT_FAIRNESS_CANDIDATE_LIMIT,
    fairnessMinOnlineMinutes: DEFAULT_FAIRNESS_MIN_ONLINE_MINUTES,
    savedCustomerRetentionMonths: DEFAULT_SAVED_CUSTOMER_RETENTION_MONTHS,
    restaurantHistoryDays: DEFAULT_RESTAURANT_HISTORY_DAYS,
    handBackSeconds: DEFAULT_HAND_BACK_SECONDS,
    offerSkipMinutes: DEFAULT_OFFER_SKIP_MINUTES,
    stackPairBlockMinutes: DEFAULT_STACK_PAIR_BLOCK_MINUTES,
    sosLocationRetentionDays: DEFAULT_SOS_LOCATION_RETENTION_DAYS,
    arrivalRadiusMetres: DEFAULT_ARRIVAL_RADIUS_METRES,
    // Spec 0066: off until a representative turns it on, once every rider's app refreshes its position.
    positionMaxAgeMinutes: DEFAULT_POSITION_MAX_AGE_MINUTES,
    offerStuckMinutes: DEFAULT_OFFER_STUCK_MINUTES,
    // Shifts ship off (spec 0026); the assembly decides whether to run them.
    shiftsEnabled: DEFAULT_SHIFTS_ENABLED,
    shiftDropNoticeHours: DEFAULT_SHIFT_DROP_NOTICE_HOURS,
    // No dispatch line until a representative types one on Instance configuration (row 72).
    dispatchPhoneNumber: '',
    // Spec 0072: no town until a representative types one (the Volos instance script sets «Βόλος»).
    townName: '',
    // Chat (spec 0034): the presets and how long messages are kept.
    chatQuickRepliesDispatch: DEFAULT_CHAT_QUICK_REPLIES_DISPATCH,
    chatQuickRepliesDispatchPartner: DEFAULT_CHAT_QUICK_REPLIES_DISPATCH_PARTNER,
    chatQuickRepliesCourier: DEFAULT_CHAT_QUICK_REPLIES_COURIER,
    chatRetentionDays: DEFAULT_CHAT_RETENTION_DAYS,
    // Address notes (spec 0053): days a courier note is kept without an upvote.
    addressNoteRetentionDays: DEFAULT_ADDRESS_NOTE_RETENTION_DAYS,
    // Review requests (spec 0038): the days to answer, and the largest pay correction in cents.
    reviewAnswerDays: DEFAULT_REVIEW_ANSWER_DAYS,
    reviewCorrectionMaxCents: DEFAULT_REVIEW_CORRECTION_MAX_CENTS,
    // Privacy periods (spec 0078), until the lawyer confirms them.
    customerDetailsRetentionMonths: DEFAULT_CUSTOMER_DETAILS_RETENTION_MONTHS,
    unusedQuoteRetentionDays: DEFAULT_UNUSED_QUOTE_RETENTION_DAYS,
    caseTextRetentionMonths: DEFAULT_CASE_TEXT_RETENTION_MONTHS,
    offerComparisonRetentionMonths: DEFAULT_OFFER_COMPARISON_RETENTION_MONTHS,
    recordsRetentionYears: DEFAULT_RECORDS_RETENTION_YEARS,
    livePositionRetentionMinutes: DEFAULT_LIVE_POSITION_RETENTION_MINUTES,
    // Spec 0078 (AC-23): the co-op's details for the privacy notices start empty; a representative types them.
    privacyControllerName: '',
    privacyControllerAddress: '',
    privacyEmail: '',
    privacyPhone: '',
  }

  for (const [key, value] of Object.entries(initialConfigsData)) {
    const stringValue = typeof value === 'object' ? JSON.stringify(value) : String(value)

    const existingConfig = await prisma.config.findUnique({
      where: {
        key,
      },
    })
    if (existingConfig) {
      console.log(`Config with key ${key} already exists. Skipping...`)
      continue
    }

    await prisma.config.create({
      data: {
        key,
        value: stringValue,
        type: typeof value,
      },
    })

    console.log(`Created config: ${key}, value: ${stringValue}`)
  }
}
