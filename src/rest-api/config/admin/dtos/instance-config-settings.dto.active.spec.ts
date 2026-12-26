import { EnumAddOnMoment, EnumTwoOrderPolicy } from 'src/shared-types/stacking'
import { InstanceConfigSettingsDto } from './instance-config-settings.dto'
import {
  EnumCourierCompensationCalculationType,
  EnumCourierDietaryRestrictions,
  EnumCourierMatcherType,
  EnumCurrency,
  EnumDeliveryDurationCalculationType,
  EnumDistanceUnit,
  EnumGeoCalculationType,
  EnumQuoteCalculationType,
  InstanceConfigSettings,
  InstanceDetails,
} from 'src/shared-types'

describe('InstanceConfigSettingsDto', () => {
  // Baseline valid config data fixture
  const baseConfigData: InstanceConfigSettings = {
    courierMatcherType: EnumCourierMatcherType.STATIC,
    quoteCalculationType: EnumQuoteCalculationType.BY_DISTANCE,
    geoCalculationType: EnumGeoCalculationType.HAVERSINE,
    deliveryDurationCalculationType: EnumDeliveryDurationCalculationType.OSRM,
    courierCompensationCalculationType: EnumCourierCompensationCalculationType.FROM_QUOTE_FROM,
    defaultDietaryRestrictions: EnumCourierDietaryRestrictions.NONE,
    distanceUnit: EnumDistanceUnit.KILOMETERS,
    currency: EnumCurrency.EUR,
    maxAssignmentDistance: 20,
    maxDriftDistance: 5,
    quoteExpirationMinutes: 15,
    feePercentageAmount: 10,
    feePercentageCeiling: 25,
    quoteRatePerDistanceUnit: 150,
    quoteBaseFee: 200,
    defaultCourierPayRate: 300,
    defaultMaxWorkingHours: 8,
    details: {} as InstanceDetails,
    updatedAt: '2026-09-30T12:00:00.000Z',
    registeredRegistries: [],
    reassignmentPayoutPolicies: { FULL: 100 },
    reassignmentPayoutPolicyNames: {},
    reassignmentPayoutDefaultPolicy: 'FULL',
    offerExpiryEnabled: false,
    offerExpirySeconds: 60,
    noCourierRetrySeconds: 30,
    offerTimingEnabled: false,
    offerLeadMinutes: 3,
    offerTimingCandidates: 5,
    stackingEnabled: false,
    twoOrderPolicy: EnumTwoOrderPolicy.SHORTAGE_ONLY,
    twoOrderDelayLimitMinutes: 10,
    addOnOffersEnabled: false,
    addOnMoment: EnumAddOnMoment.BEFORE_PICKUP,
    savedCustomerRetentionMonths: 12,
    restaurantHistoryDays: 30,
    handBackSeconds: 60,
    offerSkipMinutes: 20,
    stackPairBlockMinutes: 20,
    sosLocationRetentionDays: 30,
    arrivalRadiusMetres: 50,
    positionMaxAgeMinutes: 0,
    offerStuckMinutes: 10,
    shiftsEnabled: false,
    shiftDropNoticeHours: 12,
    dispatchPhoneNumber: null,
    townName: '',
    cancellationPayoutPolicy: 'FULL_COMPENSATION',
    waitPayEnabled: false,
    waitPayFreeMinutes: 5,
    waitPayCentsPerMinute: 10,
    waitLimitMinutes: 10,
    // Spec 0047: the split answer time is a setting too.
    splitAnswerMinutes: 10,
    shiftBreakMinutes: 30,
    returnTripPayPercent: 100,
    weatherSupplementPercent: 0,
    chatQuickRepliesDispatch: [{ el: 'Περίμενε 5 λεπτά ακόμα', en: 'Wait 5 more minutes' }],
    chatQuickRepliesDispatchPartner: [],
    chatQuickRepliesCourier: [{ el: 'Θα αργήσω λίγο', en: 'I will be a little late' }],
    chatRetentionDays: 90,
    addressNoteRetentionDays: 182,
    reviewAnswerDays: 14,
    reviewCorrectionMaxCents: 5000,
    customerDetailsRetentionMonths: 6,
    unusedQuoteRetentionDays: 7,
    caseTextRetentionMonths: 24,
    offerComparisonRetentionMonths: 24,
    recordsRetentionYears: 5,
    livePositionRetentionMinutes: 60,
    privacyControllerName: '',
    privacyControllerAddress: '',
    privacyEmail: '',
    privacyPhone: '',
    boxUnitsSmall: 30,
    boxUnitsMedium: 50,
    boxUnitsLarge: 100,
    boxDefaultSize: 'MEDIUM',
    fairnessWeightRoadTime: 50,
    fairnessWeightEarnings: 30,
    fairnessWeightWaiting: 20,
    fairnessWeightShift: 0,
    fairnessCandidateLimit: 10,
    fairnessMinOnlineMinutes: 30,
  }

  it('preserves 0 for saved numeric settings instead of mapping 0 to null', () => {
    // Input data with zero values for numeric settings
    const dataWithZeros: InstanceConfigSettings = {
      ...baseConfigData,
      maxAssignmentDistance: 0,
      maxDriftDistance: 0,
      quoteExpirationMinutes: 0,
      feePercentageAmount: 0,
      feePercentageCeiling: 0,
      quoteRatePerDistanceUnit: 0,
      quoteBaseFee: 0,
      defaultCourierPayRate: 0,
      defaultMaxWorkingHours: 0,
    }

    const dto = new InstanceConfigSettingsDto(dataWithZeros)

    // Using ?? null ensures zero is preserved as 0
    expect(dto.maxAssignmentDistance).toBe(0)
    expect(dto.maxDriftDistance).toBe(0)
    expect(dto.quoteExpirationMinutes).toBe(0)
    expect(dto.feePercentageAmount).toBe(0)
    expect(dto.feePercentageCeiling).toBe(0)
    expect(dto.quoteRatePerDistanceUnit).toBe(0)
    expect(dto.quoteBaseFee).toBe(0)
    expect(dto.defaultCourierPayRate).toBe(0)
    expect(dto.defaultMaxWorkingHours).toBe(0)
  })

  it('maps undefined or null numeric settings to null', () => {
    // Input data with null/undefined values for numeric settings
    const dataWithNulls: InstanceConfigSettings = {
      ...baseConfigData,
      maxAssignmentDistance: null,
      maxDriftDistance: null,
      quoteExpirationMinutes: null,
      feePercentageAmount: null,
      quoteRatePerDistanceUnit: null,
      quoteBaseFee: null,
      defaultCourierPayRate: null,
      defaultMaxWorkingHours: null,
    }

    const dto = new InstanceConfigSettingsDto(dataWithNulls)

    expect(dto.maxAssignmentDistance).toBeNull()
    expect(dto.maxDriftDistance).toBeNull()
    expect(dto.quoteExpirationMinutes).toBeNull()
    expect(dto.feePercentageAmount).toBeNull()
    expect(dto.quoteRatePerDistanceUnit).toBeNull()
    expect(dto.quoteBaseFee).toBeNull()
    expect(dto.defaultCourierPayRate).toBeNull()
    expect(dto.defaultMaxWorkingHours).toBeNull()
  })

  // AC-5: Verifies that InstanceConfigSettingsDto has no defaultMinimumCourierPay property
  it('has no defaultMinimumCourierPay property on dto (AC-5)', () => {
    const dto = new InstanceConfigSettingsDto(baseConfigData)
    expect((dto as any).defaultMinimumCourierPay).toBeUndefined()
  })

  // Spec 0002, AC-10: InstanceConfigSettingsDto exposes offer expiry settings
  it('exposes offerExpiryEnabled, offerExpirySeconds, and noCourierRetrySeconds (AC-10)', () => {
    const dto = new InstanceConfigSettingsDto(baseConfigData)
    expect(dto.offerExpiryEnabled).toBe(false)
    expect(dto.offerExpirySeconds).toBe(60)
    expect(dto.noCourierRetrySeconds).toBe(30)
  })

  // Spec 0005, AC-7: InstanceConfigSettingsDto exposes savedCustomerRetentionMonths
  it('exposes savedCustomerRetentionMonths (AC-7)', () => {
    const dto = new InstanceConfigSettingsDto(baseConfigData)
    expect(dto.savedCustomerRetentionMonths).toBe(12)
  })

  // Spec 0017, AC-1: InstanceConfigSettingsDto exposes restaurantHistoryDays
  it('exposes restaurantHistoryDays (Spec 0017 AC-1)', () => {
    const dto = new InstanceConfigSettingsDto(baseConfigData)
    expect(dto.restaurantHistoryDays).toBe(30)
  })

  // Row 72, decision 72.1: InstanceConfigSettingsDto carries dispatchPhoneNumber through
  it('carries dispatchPhoneNumber through (row 72, decision 72.1)', () => {
    const dtoWithPhone = new InstanceConfigSettingsDto({
      ...baseConfigData,
      dispatchPhoneNumber: '+302421012345',
    })
    expect(dtoWithPhone.dispatchPhoneNumber).toBe('+302421012345')

    const dtoNull = new InstanceConfigSettingsDto({
      ...baseConfigData,
      dispatchPhoneNumber: null,
    })
    expect(dtoNull.dispatchPhoneNumber).toBeNull()
  })

  // Spec 0021, AC-11: InstanceConfigSettingsDto exposes arrivalRadiusMetres
  it('exposes arrivalRadiusMetres (Spec 0021 AC-11)', () => {
    const dto = new InstanceConfigSettingsDto(baseConfigData)
    expect(dto.arrivalRadiusMetres).toBe(50)

    const dtoZero = new InstanceConfigSettingsDto({
      ...baseConfigData,
      arrivalRadiusMetres: 0,
    })
    expect(dtoZero.arrivalRadiusMetres).toBe(0)
  })

  // Spec 0022, AC-11: InstanceConfigSettingsDto exposes sosLocationRetentionDays
  it('exposes sosLocationRetentionDays (Spec 0022 AC-11)', () => {
    const dto = new InstanceConfigSettingsDto(baseConfigData)
    expect(dto.sosLocationRetentionDays).toBe(30)
  })

  // Spec 0026 (AC-5): the admin settings DTO carries both shift settings, false and 0 included.
  it('carries shiftsEnabled and shiftDropNoticeHours (spec 0026 AC-5)', () => {
    const on = new InstanceConfigSettingsDto({ ...baseConfigData, shiftsEnabled: true, shiftDropNoticeHours: 24 })
    expect(on.shiftsEnabled).toBe(true)
    expect(on.shiftDropNoticeHours).toBe(24)

    const off = new InstanceConfigSettingsDto({ ...baseConfigData, shiftsEnabled: false, shiftDropNoticeHours: 0 })
    expect(off.shiftsEnabled).toBe(false)
    expect(off.shiftDropNoticeHours).toBe(0)
  })

  // Spec 0034 (chat, AC-13 & AC-18): InstanceConfigSettingsDto exposes chat settings
  it('exposes chatQuickRepliesDispatch, chatQuickRepliesCourier, and chatRetentionDays (spec 0034)', () => {
    const dto = new InstanceConfigSettingsDto(baseConfigData)
    expect(dto.chatQuickRepliesDispatch).toEqual([{ el: 'Περίμενε 5 λεπτά ακόμα', en: 'Wait 5 more minutes' }])
    expect(dto.chatQuickRepliesCourier).toEqual([{ el: 'Θα αργήσω λίγο', en: 'I will be a little late' }])
    expect(dto.chatRetentionDays).toBe(90)
  })

  // Row 260: the admin settings answer carries dispatch's presets for restaurants, apart from the riders' list.
  it('exposes chatQuickRepliesDispatchPartner apart from chatQuickRepliesDispatch (row 260)', () => {
    const restaurantPresets = [{ el: 'Ο διανομέας έρχεται', en: 'The rider is on the way' }]
    const dto = new InstanceConfigSettingsDto({ ...baseConfigData, chatQuickRepliesDispatchPartner: restaurantPresets })
    expect(dto.chatQuickRepliesDispatchPartner).toEqual(restaurantPresets)
    expect(dto.chatQuickRepliesDispatch).toEqual([{ el: 'Περίμενε 5 λεπτά ακόμα', en: 'Wait 5 more minutes' }])
  })

  // Spec 0038 (AC-3, AC-7): InstanceConfigSettingsDto exposes review settings
  it('exposes reviewAnswerDays and reviewCorrectionMaxCents (spec 0038)', () => {
    const dto = new InstanceConfigSettingsDto(baseConfigData)
    expect(dto.reviewAnswerDays).toBe(14)
    expect(dto.reviewCorrectionMaxCents).toBe(5000)
  })

  // Spec 0041 (AC-1): InstanceConfigSettingsDto exposes feePercentageCeiling
  it('exposes feePercentageCeiling (spec 0041 AC-1)', () => {
    const dto = new InstanceConfigSettingsDto(baseConfigData)
    expect(dto.feePercentageCeiling).toBe(25)

    const dtoCustom = new InstanceConfigSettingsDto({
      ...baseConfigData,
      feePercentageCeiling: 40,
    })
    expect(dtoCustom.feePercentageCeiling).toBe(40)
  })

  // Spec 0053 (AC-6): InstanceConfigSettingsDto exposes addressNoteRetentionDays
  it('exposes addressNoteRetentionDays (spec 0053 AC-6)', () => {
    const dto = new InstanceConfigSettingsDto(baseConfigData)
    expect(dto.addressNoteRetentionDays).toBe(182)

    const dtoCustom = new InstanceConfigSettingsDto({
      ...baseConfigData,
      addressNoteRetentionDays: 90,
    })
    expect(dtoCustom.addressNoteRetentionDays).toBe(90)
  })

  it('exposes reassignmentPayoutPolicyNames (row 390)', () => {
    const names = { RAIN: { el: 'Βροχή', en: 'Rain' } }
    const dto = new InstanceConfigSettingsDto({ ...baseConfigData, reassignmentPayoutPolicyNames: names })
    expect(dto.reassignmentPayoutPolicyNames).toEqual(names)
  })
})
