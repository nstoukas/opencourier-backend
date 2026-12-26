import { EnumHarshWeather } from '@prisma/types'
import { EnumAddOnMoment, EnumTwoOrderPolicy } from 'src/shared-types/stacking'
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
import { WorkRulesService, earningsFigureSentences } from './work-rules.service'
import { RIDER_REACH_MONTHS } from 'src/services/time-worked/time-worked.service'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { SettingChangeRepository } from 'src/persistence/repositories/setting-change.repository'
import {
  RIDER_FACING_SETTINGS,
  RIDER_FACING_SETTING_KEYS,
  formatCents,
  policyName,
} from 'src/shared-types/rider-facing-settings'

describe('WorkRulesService (spec 0038, AC-11, AC-13)', () => {
  let service: WorkRulesService
  let mockConfigDomainService: jest.Mocked<ConfigDomainService>
  let mockRemovalRequestRepository: jest.Mocked<RemovalRequestRepository>
  let mockSettingChangeRepository: jest.Mocked<SettingChangeRepository>

  const baseSettings: InstanceConfigSettings = {
    courierMatcherType: EnumCourierMatcherType.NEAREST_COURIER,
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
    updatedAt: '2026-11-19T10:00:00.000Z',
    registeredRegistries: [],
    reassignmentPayoutPolicies: { FULL_COMPENSATION: 100, HALF_COMPENSATION: 50 },
    reassignmentPayoutPolicyNames: {},
    reassignmentPayoutDefaultPolicy: 'FULL_COMPENSATION',
    offerExpiryEnabled: true,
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
    shiftsEnabled: true,
    shiftDropNoticeHours: 12,
    dispatchPhoneNumber: '+302421012345',
    townName: '',
    cancellationPayoutPolicy: 'FULL_COMPENSATION',
    waitPayEnabled: true,
    waitPayFreeMinutes: 5,
    waitPayCentsPerMinute: 10,
    waitLimitMinutes: 10,
    // Spec 0047: the split answer time is a setting too.
    splitAnswerMinutes: 10,
    shiftBreakMinutes: 30,
    returnTripPayPercent: 100,
    weatherSupplementPercent: 0,
    chatQuickRepliesDispatch: [{ el: 'Προεπιλογή 1', en: 'Preset 1' }],
    chatQuickRepliesDispatchPartner: [],
    chatQuickRepliesCourier: [{ el: 'Προεπιλογή 2', en: 'Preset 2' }],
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

  beforeEach(() => {
    mockConfigDomainService = {
      instanceConfig: {
        getInstanceConfigSettings: jest.fn().mockResolvedValue(baseSettings),
      },
    } as unknown as jest.Mocked<ConfigDomainService>

    mockRemovalRequestRepository = {
      findActiveReasons: jest.fn().mockResolvedValue([
        { label: 'Moped breakdown', paidToRider: true },
        { label: 'Customer absent', paidToRider: false },
      ]),
    } as unknown as jest.Mocked<RemovalRequestRepository>

    mockSettingChangeRepository = {
      findPage: jest.fn().mockResolvedValue({ data: [], pagination: {} }),
      findOldest: jest.fn().mockResolvedValue(null),
    } as unknown as jest.Mocked<SettingChangeRepository>

    service = new WorkRulesService(mockConfigDomainService, mockRemovalRequestRepository, mockSettingChangeRepository)
  })

  describe('howItWorks (AC-11)', () => {
    it('builds explanation page with today numbers from live settings', async () => {
      const result = await service.howItWorks()

      // Offers section
      expect(result.offers[0]).toContain('nearest free rider')
      expect(result.offers[0]).toContain('20 km')
      expect(result.offers).toContain('A rider already on a job gets no second offer.')
      expect(result.offers).toContain('You have 60 seconds to answer an offer; then it goes to the next rider.')
      expect(result.offers).toContain(
        'If you decline or miss an offer, that order is not offered to you again for 20 minutes.'
      )
      expect(result.offers.some((line) => line.includes('at least'))).toBe(false)

      // Pay section
      expect(result.pay[0]).toContain('base of €2.00 plus €1.50 per km')
      expect(
        result.pay.some((line) => line.includes('first 5 minutes are not paid, then each minute pays €0.10'))
      ).toBe(true)
      expect(result.pay.some((line) => line.includes('leave a restaurant that is 10 minutes late'))).toBe(true)
      expect(
        result.pay.some((line) => line.includes('Being taken off an order pays you for these reasons: Moped breakdown'))
      ).toBe(true)
      expect(result.pay.some((line) => line.includes('These reasons do not pay: Customer absent'))).toBe(true)
      expect(result.pay.some((line) => line.includes('add up to €50.00. A review never lowers your pay'))).toBe(true)

      // Fixed sections
      expect(result.personDecides).toBeDefined()
      expect(result.appRecords).toBeDefined()
      expect(
        result.appRecords.some((line) => line.includes('Address notes describe the place, never the person'))
      ).toBe(true)
      expect(result.appRecords.some((line) => line.includes('182 days (about 6 months)'))).toBe(true)
      expect(result.reviewAnswerDays).toBe(14)
    })

    // Spec 0051 (AC-10): How offers and pay work lists deactivation among what a person decides, never
    // the app.
    it('lists deactivation of an account among what a person decides, never the app (spec 0051, AC-10)', async () => {
      const result = await service.howItWorks()

      const line = result.personDecides.find((sentence) => /deactivat/i.test(sentence))
      expect(line).toBeDefined()
      expect(line).toMatch(/^A person decides\b/)
      expect(line).toContain('every deactivation of an account')
      // What it listed before is still there.
      expect(line).toContain('every removal from an order')
      expect(line).toContain('every reassignment')
      expect(line).toContain('every change to your account')
      expect(line).toContain('every answer to a review request')
      expect(result.personDecides).toContain('The app never ends or limits your account on its own.')
    })

    it('updates matcher sentence when courierMatcherType is COURIER_SENIORITY', async () => {
      ;(mockConfigDomainService.instanceConfig.getInstanceConfigSettings as jest.Mock).mockResolvedValue({
        ...baseSettings,
        courierMatcherType: EnumCourierMatcherType.COURIER_SENIORITY,
      })

      const result = await service.howItWorks()
      expect(result.offers[0]).toContain('whose account is the oldest')
    })

    it('updates matcher sentence when courierMatcherType is STATIC (row 185)', async () => {
      ;(mockConfigDomainService.instanceConfig.getInstanceConfigSettings as jest.Mock).mockResolvedValue({
        ...baseSettings,
        courierMatcherType: EnumCourierMatcherType.STATIC,
      })

      const result = await service.howItWorks()
      expect(result.offers[0]).toBe('Each order is offered to the fixed test courier, free or not. Testing only.')
      expect(result.offers[0]).not.toContain('by hand')
      expect(result.offers[0]).not.toContain('Dispatch chooses')
      expect(result.offers[0]).not.toBe('Dispatch chooses the rider for each order by hand.')
    })

    it('includes timed offer sentence when offerTimingEnabled is true', async () => {
      ;(mockConfigDomainService.instanceConfig.getInstanceConfigSettings as jest.Mock).mockResolvedValue({
        ...baseSettings,
        offerTimingEnabled: true,
        offerLeadMinutes: 4,
      })

      const result = await service.howItWorks()
      expect(result.offers.some((line) => line.includes('about 4 minutes before'))).toBe(true)
    })

    it('includes stacked order rules in offers when stackingEnabled is true (review of row 80, ruling 2)', async () => {
      // 1. SHORTAGE_ONLY with 10 minutes delay limit
      ;(mockConfigDomainService.instanceConfig.getInstanceConfigSettings as jest.Mock).mockResolvedValue({
        ...baseSettings,
        stackingEnabled: true,
        twoOrderPolicy: EnumTwoOrderPolicy.SHORTAGE_ONLY,
        twoOrderDelayLimitMinutes: 10,
      })

      const shortageResult = await service.howItWorks()
      expect(shortageResult.offers).toContain(
        "Two orders may be offered to you together: two from the same restaurant, or one each from two restaurants once both have marked the food ready. This happens only when one of them found no free rider. You take or decline both at once, and with auto accept on, your phone takes a pair just as it takes a single order. Each order pays in full, exactly as it would alone. Neither customer's food arrives more than 10 minutes later than it would alone, and both orders always fit in your box."
      )

      // 2. WHENEVER_FITS with 15 minutes delay limit
      ;(mockConfigDomainService.instanceConfig.getInstanceConfigSettings as jest.Mock).mockResolvedValue({
        ...baseSettings,
        stackingEnabled: true,
        twoOrderPolicy: EnumTwoOrderPolicy.WHENEVER_FITS,
        twoOrderDelayLimitMinutes: 15,
      })

      const wheneverResult = await service.howItWorks()
      expect(wheneverResult.offers).toContain(
        "Two orders may be offered to you together: two from the same restaurant, or one each from two restaurants once both have marked the food ready. This happens whenever the two fit. You take or decline both at once, and with auto accept on, your phone takes a pair just as it takes a single order. Each order pays in full, exactly as it would alone. Neither customer's food arrives more than 15 minutes later than it would alone, and both orders always fit in your box."
      )

      // 3. stackingEnabled: false omits the rule
      ;(mockConfigDomainService.instanceConfig.getInstanceConfigSettings as jest.Mock).mockResolvedValue({
        ...baseSettings,
        stackingEnabled: false,
      })
      const offResult = await service.howItWorks()
      expect(offResult.offers.some((line) => line.includes('Two orders may be offered to you together'))).toBe(false)
    })

    it('reflects dynamic offerExpirySeconds (45s), pay values, and courierMatcherType in sentences (AC-11)', async () => {
      // 1. offerExpirySeconds: 45 with expiry on, quoteBaseFee: 350 (€3.50), NEAREST_COURIER
      ;(mockConfigDomainService.instanceConfig.getInstanceConfigSettings as jest.Mock).mockResolvedValue({
        ...baseSettings,
        offerExpiryEnabled: true,
        offerExpirySeconds: 45,
        quoteBaseFee: 350,
        courierMatcherType: EnumCourierMatcherType.NEAREST_COURIER,
      })

      let result = await service.howItWorks()
      expect(result.offers.some((line) => line.includes('45 seconds'))).toBe(true)
      expect(result.pay.some((line) => line.includes('base of €3.50'))).toBe(true)
      expect(result.offers[0]).toContain('nearest free rider')

      // 2. Switch courierMatcherType to COURIER_SENIORITY
      ;(mockConfigDomainService.instanceConfig.getInstanceConfigSettings as jest.Mock).mockResolvedValue({
        ...baseSettings,
        offerExpiryEnabled: true,
        offerExpirySeconds: 45,
        courierMatcherType: EnumCourierMatcherType.COURIER_SENIORITY,
      })
      result = await service.howItWorks()
      expect(result.offers.some((line) => line.includes('45 seconds'))).toBe(true)
      expect(result.offers[0]).toContain('whose account is the oldest')

      // 3. Switch courierMatcherType to STATIC
      ;(mockConfigDomainService.instanceConfig.getInstanceConfigSettings as jest.Mock).mockResolvedValue({
        ...baseSettings,
        offerExpiryEnabled: true,
        offerExpirySeconds: 45,
        courierMatcherType: EnumCourierMatcherType.STATIC,
      })
      result = await service.howItWorks()
      expect(result.offers.some((line) => line.includes('45 seconds'))).toBe(true)
      expect(result.offers[0]).toBe('Each order is offered to the fixed test courier, free or not. Testing only.')
      expect(result.offers[0]).not.toContain('by hand')
      expect(result.offers[0]).not.toContain('Dispatch chooses')
      expect(result.offers[0]).not.toBe('Dispatch chooses the rider for each order by hand.')
    })
  })

  describe('earningsFigures (spec 0042, AC-14)', () => {
    it('How it works includes earningsFigures naming the four figures, day rule, paid km without restaurant ride, 2 month reach with co-op for older work, admin view and no ranking', async () => {
      const result = await service.howItWorks()

      expect(result.earningsFigures).toBeDefined()
      expect(result.earningsFigures).toHaveLength(7)

      // 1. € per hour worked
      expect(result.earningsFigures[0]).toBe(
        '€ per hour worked is the money of a day or week divided by its time worked.'
      )
      // 2. € per hour on a job
      expect(result.earningsFigures[1]).toBe(
        '€ per hour on a job is the same money divided by your job time plus your paid waiting.'
      )
      // 3. € per paid km leaving out the ride to the restaurant
      expect(result.earningsFigures[2]).toBe(
        '€ per paid km is the money of the jobs you delivered divided by their km from the restaurant to the customer. The ride to the restaurant is not in it.'
      )
      // 4. Typical pickup wait (middle value)
      expect(result.earningsFigures[3]).toBe(
        'The pickup wait is the typical time from arriving at a restaurant to picking up the food: the middle value of that period’s waits.'
      )
      // 5. Day rule (Greek time, midnight, pay added later)
      expect(result.earningsFigures[4]).toBe(
        'A job’s money counts on the day you accepted it, in Greek time, even when you deliver it after midnight. Pay added later, such as a review correction, counts on its job’s day too.'
      )
      // 6. 2 month reach (from RIDER_REACH_MONTHS) and ask the co-op for older work
      expect(result.earningsFigures[5]).toBe(
        `You can open your work from the last ${RIDER_REACH_MONTHS} months. For older work, ask the co-op.`
      )
      // 7. Admins can see them, no one ranks riders
      expect(result.earningsFigures[6]).toBe(
        'Admins can see these figures and your jobs on your own page. No one ranks or compares riders by them.'
      )

      expect(result.earningsFigures).toEqual(earningsFigureSentences())
    })
  })

  describe('riderChanges (AC-13)', () => {
    it('queries only rider-facing keys and formats changes without naming persons', async () => {
      mockSettingChangeRepository.findPage.mockResolvedValue({
        data: [
          {
            id: 'change-1',
            key: 'waitPayFreeMinutes',
            oldValue: 5,
            newValue: 10,
            createdAt: new Date('2026-11-19T08:00:00Z'),
            changedBy: { id: 'admin-1', email: 'admin@coop.gr', username: 'admin' },
          } as any,
          {
            id: 'change-2',
            key: 'removalReason',
            oldValue: null,
            newValue: { label: 'Severe weather', paidToRider: true },
            createdAt: new Date('2026-11-19T09:00:00Z'),
            changedBy: { id: 'admin-1', email: 'admin@coop.gr', username: 'admin' },
          } as any,
        ],
        pagination: { totalPages: 1 } as any,
      })

      const result = await service.riderChanges({ page: 1, perPage: 20 })

      expect(mockSettingChangeRepository.findPage).toHaveBeenCalledWith({
        keys: RIDER_FACING_SETTING_KEYS,
        page: 1,
        perPage: 20,
      })

      expect(result.data).toHaveLength(2)
      // Line 1
      expect(result.data[0]?.label).toBe('Unpaid minutes of waiting')
      expect(result.data[0]?.oldText).toBe('5 minutes')
      expect(result.data[0]?.newText).toBe('10 minutes')
      // No person name on rider DTO
      expect((result.data[0] as any).changedBy).toBeUndefined()

      // Line 2
      expect(result.data[1]?.label).toBe('Reason to be taken off an order')
      expect(result.data[1]?.newText).toBe('Severe weather, pays the rider')
    })

    it('a SettingChange of reassignmentPayoutPolicies where only one percentage moved appears in rider changes list (AC-13)', async () => {
      mockSettingChangeRepository.findPage.mockResolvedValue({
        data: [
          {
            id: 'change-policy-1',
            key: 'reassignmentPayoutPolicies',
            oldValue: { FULL_COMPENSATION: 100, HALF_COMPENSATION: 50 },
            newValue: { FULL_COMPENSATION: 100, HALF_COMPENSATION: 25 },
            createdAt: new Date('2026-11-19T09:30:00Z'),
            changedBy: { id: 'admin-1', email: 'admin@coop.gr', username: 'admin' },
          } as any,
        ],
        pagination: { totalPages: 1 } as any,
      })

      const result = await service.riderChanges({ page: 1, perPage: 20 })

      expect(result.data).toHaveLength(1)
      expect(result.data[0]?.label).toBe('Pay rules for a job taken off you')
      expect(result.data[0]?.oldText).toBe('full compensation 100%, half compensation 50%')
      expect(result.data[0]?.newText).toBe('full compensation 100%, half compensation 25%')
    })
  })

  // Row 390: the rider reads a policy by the name the co-op saved.
  describe('saved policy names (row 390)', () => {
    const names = {
      FULL_COMPENSATION: { el: 'Όλη η αμοιβή', en: 'Whole pay' },
      HALF_COMPENSATION: { el: 'SOS αμοιβή', en: 'SOS pay' },
    }
    const useSettings = (extra: Partial<InstanceConfigSettings>) =>
      (mockConfigDomainService.instanceConfig.getInstanceConfigSettings as jest.Mock).mockResolvedValue({
        ...baseSettings,
        cancellationPayoutPolicy: 'FULL_COMPENSATION',
        reassignmentPayoutDefaultPolicy: 'HALF_COMPENSATION',
        ...extra,
      })

    it.each([
      ['en', 'whole pay (100%', 'SOS pay (50%'],
      ['el', 'όλη η αμοιβή (100%', 'SOS αμοιβή (50%'],
    ] as const)('"How offers and pay work" (%s) uses them, in lower case but for an acronym', async (lang, cancel, reassign) => {
      useSettings({ reassignmentPayoutPolicyNames: names })

      const result = await service.howItWorks(lang)

      expect(result.pay[4]).toContain(cancel)
      expect(result.pay[5]).toContain(reassign)
    })

    it.each([
      ['en', 'Whole pay', 'whole pay 100%, SOS pay 50%', 'whole pay 100%, SOS pay 25%'],
      ['el', 'Όλη η αμοιβή', 'όλη η αμοιβή 100%, SOS αμοιβή 50%', 'όλη η αμοιβή 100%, SOS αμοιβή 25%'],
    ] as const)('"What changed" (%s) words the menu and a chosen policy by them', async (lang, _n, before, after) => {
      useSettings({ reassignmentPayoutPolicyNames: names })
      const change = (key: string, oldValue: unknown, newValue: unknown) => ({
        id: `change-${key}`,
        key,
        oldValue,
        newValue,
        createdAt: new Date('2026-12-24T09:00:00Z'),
        changedBy: null,
      })
      mockSettingChangeRepository.findPage.mockResolvedValue({
        data: [
          change(
            'reassignmentPayoutPolicies',
            { FULL_COMPENSATION: 100, HALF_COMPENSATION: 50 },
            { FULL_COMPENSATION: 100, HALF_COMPENSATION: 25 }
          ),
          change('cancellationPayoutPolicy', 'FULL_COMPENSATION', 'HALF_COMPENSATION'),
        ] as any,
        pagination: { totalPages: 1 } as any,
      })

      const result = await service.riderChanges({ page: 1, perPage: 20 }, lang)

      expect(result.data[0]).toMatchObject({ oldText: before, newText: after })
      expect(result.data[1]!.oldText).toBe(before.split(' 100%')[0])
      expect(result.data[1]!.newText).toBe(lang === 'en' ? 'SOS pay' : 'SOS αμοιβή')
    })

    // A name alone changes nothing in a rider's work: the change list never asks for that key.
    it('never asks the history for the names setting', async () => {
      await service.riderChanges({ page: 1, perPage: 20 })

      const asked = mockSettingChangeRepository.findPage.mock.calls[0]![0] as { keys: string[] }
      expect(asked.keys).toContain('reassignmentPayoutPolicies')
      expect(asked.keys).not.toContain('reassignmentPayoutPolicyNames')
    })
  })

  describe('adminChanges (AC-13)', () => {
    it('queries all changes including admin-only settings with the admin identity', async () => {
      const recordedSince = new Date('2026-11-18T00:00:00Z')
      mockSettingChangeRepository.findOldest.mockResolvedValue({ createdAt: recordedSince } as any)
      mockSettingChangeRepository.findPage.mockResolvedValue({
        data: [
          {
            id: 'change-admin-1',
            key: 'chatRetentionDays',
            subject: null,
            oldValue: 90,
            newValue: 60,
            createdAt: new Date('2026-11-19T08:30:00Z'),
            changedBy: { id: 'admin-1', email: 'nikos@coop.gr', username: 'nikos' },
            reason: null,
          } as any,
        ],
        pagination: { totalPages: 1 } as any,
      })

      const result = await service.adminChanges({ page: 1, perPage: 20 })

      expect(mockSettingChangeRepository.findPage).toHaveBeenCalledWith({
        page: 1,
        perPage: 20,
      })
      expect(result.recordedSince).toBe(recordedSince)
      expect(result.data[0]?.key).toBe('chatRetentionDays')
      expect(result.data[0]?.changedBy).toBe('nikos@coop.gr')
      expect(result.data[0]?.reason).toBeNull()
    })

    it('carries reason on admin change history rows written by the app with no admin (Spec 0074, AC-3b)', async () => {
      mockSettingChangeRepository.findPage.mockResolvedValue({
        data: [
          {
            id: 'change-surge-1',
            key: 'quoteCalculationType',
            subject: null,
            oldValue: 'SURGE',
            newValue: 'BY_DISTANCE',
            createdAt: new Date('2026-12-13T00:00:00Z'),
            changedBy: null,
            reason: 'SURGE pricing removed (spec 0074)',
          } as any,
        ],
        pagination: { totalPages: 1 } as any,
      })

      const result = await service.adminChanges({ page: 1, perPage: 20 })

      expect(result.data).toHaveLength(1)
      expect(result.data[0]).toMatchObject({
        id: 'change-surge-1',
        key: 'quoteCalculationType',
        oldValue: 'SURGE',
        newValue: 'BY_DISTANCE',
        changedBy: null,
        reason: 'SURGE pricing removed (spec 0074)',
      })
    })

    // Row 268 (review ruling): the settings history names who saved a value "Name (login)" when they set a name,
    // so a pay or matcher change stays tied to one account (binding value 1).
    it('row 268: names the saving admin "Name (login)" when they set a display name', async () => {
      mockSettingChangeRepository.findOldest.mockResolvedValue(null)
      mockSettingChangeRepository.findPage.mockResolvedValue({
        data: [
          {
            id: 'change-admin-2',
            key: 'chatRetentionDays',
            subject: null,
            oldValue: 60,
            newValue: 30,
            createdAt: new Date('2026-11-19T09:30:00Z'),
            changedBy: { id: 'admin-1', email: 'nikos@coop.gr', username: 'nikos', displayName: 'Nikos' },
          } as any,
        ],
        pagination: { totalPages: 1 } as any,
      })

      const result = await service.adminChanges({ page: 1, perPage: 20 })

      expect(result.data[0]?.changedBy).toBe('Nikos (nikos@coop.gr)')
    })
  })

  describe('RIDER_FACING_SETTINGS completeness (AC-13)', () => {
    it('every rider facing key has a non-empty label and a working formatter', () => {
      const context = { distanceUnit: 'KILOMETERS', currency: 'EUR' }

      for (const key of RIDER_FACING_SETTING_KEYS) {
        const setting = RIDER_FACING_SETTINGS[key]
        expect(setting).toBeDefined()
        expect(typeof setting?.label).toBe('string')
        expect(setting?.label.length).toBeGreaterThan(0)
        expect(typeof setting?.format).toBe('function')

        // Must format without throwing for null, undefined, empty, number, boolean, or object
        expect(() => setting?.format(null, context)).not.toThrow()
        expect(() => setting?.format(undefined, context)).not.toThrow()
      }
    })

    it('formats offerTimingCandidates number as "<n> riders" (AC-13)', () => {
      const context = { distanceUnit: 'KILOMETERS', currency: 'EUR' }
      const format = RIDER_FACING_SETTINGS.offerTimingCandidates!.format
      expect(format(5, context)).toBe('5 riders')
      expect(format(1, context)).toBe('1 riders')
      expect(format(0, context)).toBe('0 riders')
      expect(format(null, context)).toBe('not set')
    })

    it('formats addressNoteRetentionDays as "<n> days" (spec 0053 AC-6)', () => {
      const context = { distanceUnit: 'KILOMETERS', currency: 'EUR' }
      const format = RIDER_FACING_SETTINGS.addressNoteRetentionDays!.format
      expect(format(182, context)).toBe('182 days')
      expect(format(30, context)).toBe('30 days')
      expect(format(null, context)).toBe('not set')
    })

    it('formats reassignmentPayoutPolicies as each policy with its percentage (AC-13)', () => {
      const context = { distanceUnit: 'KILOMETERS', currency: 'EUR' }
      const format = RIDER_FACING_SETTINGS.reassignmentPayoutPolicies!.format
      expect(format({ FULL_COMPENSATION: 100, HALF_COMPENSATION: 50 }, context)).toBe(
        'full compensation 100%, half compensation 50%'
      )
      expect(format({ FULL_COMPENSATION: 100, HALF_COMPENSATION: 25 }, context)).toBe(
        'full compensation 100%, half compensation 25%'
      )
      expect(format({}, context)).toBe('none')
      expect(format(null, context)).toBe('not set')
    })

    it('formats courierMatcherType STATIC as the fixed test courier (row 185)', () => {
      const context = { distanceUnit: 'KILOMETERS', currency: 'EUR' }
      const format = RIDER_FACING_SETTINGS.courierMatcherType!.format
      const formatted = format('STATIC', context)
      expect(formatted).toBe('the fixed test courier')
      expect(formatted).not.toBe('chosen by hand')
      expect(formatted).not.toContain('by hand')
      expect(formatted).not.toContain('Dispatch chooses')
    })
  })

  describe('Spec 0112 (AC-7, AC-18, AC-21): harsh weather rules sentence and periods', () => {
    const start1 = new Date('2026-12-20T10:00:00.000Z')
    const end1 = new Date('2026-12-20T14:00:00.000Z')
    const start2 = new Date('2026-12-26T08:00:00.000Z')

    const makeWeatherRepo = (rows: any[]) => ({
      findSince: jest.fn().mockResolvedValue(rows),
    })

    it('omits the harsh weather pay sentence when weatherSupplementPercent is 0, but still lists past periods with no admin names', async () => {
      jest.useFakeTimers()
      jest.setSystemTime(new Date('2026-12-26T10:00:00.000Z'))
      try {
        const repo = makeWeatherRepo([
          {
            id: 'ws-open',
            weather: EnumHarshWeather.RAIN,
            percent: 20,
            startsAt: start2,
            endsAt: null,
            endedAt: null,
            startedByUserId: 'secret-admin-id',
            endedByUserId: null,
          },
          {
            id: 'ws-past',
            weather: EnumHarshWeather.WIND,
            percent: 15,
            startsAt: start1,
            endsAt: new Date('2026-12-20T16:00:00.000Z'),
            endedAt: end1,
            startedByUserId: 'secret-admin-1',
            endedByUserId: 'secret-admin-2',
          },
        ])
        const svc = new WorkRulesService(
          mockConfigDomainService,
          mockRemovalRequestRepository,
          mockSettingChangeRepository,
          repo as any
        )

        const result = await svc.howItWorks('en')

        // Percentage is 0 -> no harsh weather sentence in pay.
        expect(result.pay.some((line) => line.includes('harsh weather'))).toBe(false)

        // Periods are ALWAYS listed, with `to` null while on and real end when off, and NO admin ids/names.
        expect(result.weatherPeriods).toEqual([
          { from: start2, to: null, weather: EnumHarshWeather.RAIN, percent: 20 },
          { from: start1, to: end1, weather: EnumHarshWeather.WIND, percent: 15 },
        ])
        const serialized = JSON.stringify(result.weatherPeriods)
        expect(serialized).not.toContain('secret-admin')
        expect(serialized).not.toContain('ws-open')
        expect(serialized).not.toContain('ws-past')
      } finally {
        jest.useRealTimers()
      }
    })

    it('includes the harsh weather sentence in English and Greek when weatherSupplementPercent > 0, using the current setting %', async () => {
      ;(mockConfigDomainService.instanceConfig.getInstanceConfigSettings as jest.Mock).mockResolvedValue({
        ...baseSettings,
        weatherSupplementPercent: 25,
      })
      const repo = makeWeatherRepo([])
      const svc = new WorkRulesService(
        mockConfigDomainService,
        mockRemovalRequestRepository,
        mockSettingChangeRepository,
        repo as any
      )

      const enResult = await svc.howItWorks('en')
      const elResult = await svc.howItWorks('el')

      expect(enResult.pay.some((line) => line.includes('In harsh weather') && line.includes('25%'))).toBe(true)
      expect(elResult.pay.some((line) => line.includes('Σε κακοκαιρία') && line.includes('25%'))).toBe(true)
    })
  })
})
