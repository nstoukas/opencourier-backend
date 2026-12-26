import { EnumAddOnMoment, EnumTwoOrderPolicy } from 'src/shared-types/stacking'
import { MetadataPublicDto } from './metadata.public.dto'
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

describe('MetadataPublicDto (AC-5 & AC-6)', () => {
  const baseData: InstanceConfigSettings = {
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

  // AC-6: The public instance metadata shows quoteBaseFee and quoteRatePerDistanceUnit, including 0 as 0
  it('carries quoteBaseFee and quoteRatePerDistanceUnit, including 0 as 0 (AC-6)', () => {
    const dto = new MetadataPublicDto(baseData)
    expect(dto.config.quoteBaseFee).toBe(200)
    expect(dto.config.quoteRatePerDistanceUnit).toBe(150)

    const dtoZero = new MetadataPublicDto({
      ...baseData,
      quoteBaseFee: 0,
      quoteRatePerDistanceUnit: 0,
    })
    expect(dtoZero.config.quoteBaseFee).toBe(0)
    expect(dtoZero.config.quoteRatePerDistanceUnit).toBe(0)
  })

  // AC-5: defaultMinimumCourierPay no longer exists on public metadata
  it('has no defaultMinimumCourierPay on config DTO (AC-5)', () => {
    const dto = new MetadataPublicDto(baseData)
    expect((dto.config as any).defaultMinimumCourierPay).toBeUndefined()
  })

  // Spec 0002, AC-10: public metadata exposes offer expiry settings
  it('exposes offerExpiryEnabled, offerExpirySeconds, and noCourierRetrySeconds on public metadata (AC-10)', () => {
    const dto = new MetadataPublicDto(baseData)
    expect(dto.config.offerExpiryEnabled).toBe(false)
    expect(dto.config.offerExpirySeconds).toBe(60)
    expect(dto.config.noCourierRetrySeconds).toBe(30)
  })

  // Spec 0005, AC-7: public metadata exposes savedCustomerRetentionMonths
  it('exposes savedCustomerRetentionMonths on public metadata (AC-7)', () => {
    const dto = new MetadataPublicDto(baseData)
    expect(dto.config.savedCustomerRetentionMonths).toBe(12)
  })

  // Row 72, decision 72.2: The dispatch line is for riders, not public metadata
  it('does NOT include dispatchPhoneNumber on public metadata even when settings hold one (row 72, decision 72.2)', () => {
    const dtoWithPhone = new MetadataPublicDto({
      ...baseData,
      dispatchPhoneNumber: '+302421012345',
    })
    expect((dtoWithPhone as any).dispatchPhoneNumber).toBeUndefined()
    expect((dtoWithPhone.config as any).dispatchPhoneNumber).toBeUndefined()
  })

  // Spec 0017, decision 28.7: restaurantHistoryDays is not added to public metadata
  it('does NOT include restaurantHistoryDays on public metadata (decision 28.7)', () => {
    const dto = new MetadataPublicDto(baseData)
    expect((dto as any).restaurantHistoryDays).toBeUndefined()
    expect((dto.config as any).restaurantHistoryDays).toBeUndefined()
  })

  // Spec 0021, AC-11: arrivalRadiusMetres is for riders, not public metadata
  it('does NOT include arrivalRadiusMetres on public metadata (spec 0021 AC-11)', () => {
    const dto = new MetadataPublicDto(baseData)
    expect((dto as any).arrivalRadiusMetres).toBeUndefined()
    expect((dto.config as any).arrivalRadiusMetres).toBeUndefined()
  })

  // Spec 0022, AC-11: sosLocationRetentionDays is an admin setting, not on public metadata
  it('does NOT include sosLocationRetentionDays on public metadata (spec 0022 AC-11)', () => {
    const dto = new MetadataPublicDto(baseData)
    expect((dto as any).sosLocationRetentionDays).toBeUndefined()
    expect((dto.config as any).sosLocationRetentionDays).toBeUndefined()
  })

  // Spec 0026 (precisions): neither shift setting is public; row 78 adds the rider's read through
  // courier GET config/contact.
  it('does NOT include shiftsEnabled or shiftDropNoticeHours on public metadata (spec 0026)', () => {
    const dto = new MetadataPublicDto({ ...baseData, shiftsEnabled: true, shiftDropNoticeHours: 48 })
    for (const key of ['shiftsEnabled', 'shiftDropNoticeHours']) {
      expect((dto as any)[key]).toBeUndefined()
      expect((dto.config as any)[key]).toBeUndefined()
    }
    expect(JSON.stringify(dto)).not.toMatch(/shift/i)
  })

  // Spec 0034: chat settings are not public metadata
  it('does NOT include chatQuickRepliesDispatch, chatQuickRepliesCourier or chatRetentionDays on public metadata (spec 0034)', () => {
    const dto = new MetadataPublicDto(baseData)
    for (const key of ['chatQuickRepliesDispatch', 'chatQuickRepliesCourier', 'chatRetentionDays']) {
      expect((dto as any)[key]).toBeUndefined()
      expect((dto.config as any)[key]).toBeUndefined()
    }
  })

  // Row 260: dispatch's presets for restaurants are admin only too
  it('does NOT include chatQuickRepliesDispatchPartner on public metadata (row 260)', () => {
    const dto = new MetadataPublicDto({
      ...baseData,
      chatQuickRepliesDispatchPartner: [{ el: 'Ο διανομέας έρχεται', en: 'The rider is on the way' }],
    })
    expect((dto as any).chatQuickRepliesDispatchPartner).toBeUndefined()
    expect((dto.config as any).chatQuickRepliesDispatchPartner).toBeUndefined()
    expect(JSON.stringify(dto)).not.toContain('The rider is on the way')
  })

  // Spec 0053: addressNoteRetentionDays is not public metadata
  it('does NOT include addressNoteRetentionDays on public metadata (spec 0053)', () => {
    const dto = new MetadataPublicDto(baseData)
    expect((dto as any).addressNoteRetentionDays).toBeUndefined()
    expect((dto.config as any).addressNoteRetentionDays).toBeUndefined()
  })

  // Row 390: the policies' names are the co-op's own, not public metadata.
  it('does NOT include reassignmentPayoutPolicyNames on public metadata (row 390)', () => {
    const dto = new MetadataPublicDto({
      ...baseData,
      reassignmentPayoutPolicyNames: { RAIN: { el: 'Βροχή κρυφή', en: 'Hidden rain' } },
    })
    expect((dto as any).reassignmentPayoutPolicyNames).toBeUndefined()
    expect((dto.config as any).reassignmentPayoutPolicyNames).toBeUndefined()
    expect(JSON.stringify(dto)).not.toContain('Hidden rain')
  })
})
