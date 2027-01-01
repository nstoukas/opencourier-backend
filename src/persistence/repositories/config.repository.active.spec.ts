import { ConflictException, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { BoxSize, Config, EnumDistanceUnit } from '@prisma/types'
import { ConfigEntity } from 'src/domains/config/entities/config.entity'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
import { isRecordNotFoundError } from 'src/prisma.util'
import { PrismaService } from 'src/services/prisma/prisma.service'
import {
  ConfigKey,
  EnumAddOnMoment,
  EnumCourierCompensationCalculationType,
  EnumCourierDietaryRestrictions,
  EnumCourierMatcherType,
  EnumCurrency,
  EnumDeliveryDurationCalculationType,
  EnumGeoCalculationType,
  EnumQuoteCalculationType,
  EnumTwoOrderPolicy,
} from 'src/shared-types'
import { ConfigRepository } from './config.repository'

// Row 440: full settings reads load every Config row in a single findMany query (snapshot) instead of ~80 individual
// findUniqueOrThrow queries, with identical values and types, no caching between reads, and stale-save protection intact.

function makeConfigTable(initial: Config[] = []) {
  const rows = new Map<string, Config>(initial.map((row) => [row.key, row]))
  const findMany = jest.fn(async () => [...rows.values()])
  const findUniqueOrThrow = jest.fn(async ({ where }: { where: { key: string } }) => {
    const row = rows.get(where.key)
    if (row) return row
    const missing = new Error(`No Config found for the key ${where.key}`)
    missing.name = 'NotFoundError'
    throw missing
  })
  const upsert = jest.fn(
    async ({
      where,
      create,
      update,
    }: {
      where: { key: string }
      create: Config
      update: { value: string; type: string }
    }) => {
      const existing = rows.get(where.key)
      const next: Config = existing ? { ...existing, ...update } : { ...create }
      rows.set(where.key, next)
      return next
    }
  )

  const configTable = { findMany, findUniqueOrThrow, upsert }
  const tx = {
    config: configTable,
    $executeRaw: jest.fn(async () => 1),
    settingChange: { create: jest.fn(async () => ({ id: 'change-1' })) },
    privacyNoticeVersion: { count: jest.fn(async () => 0) },
  }
  const prisma = {
    config: configTable,
    $transaction: jest.fn(async (work: (client: typeof tx) => Promise<unknown>) => work(tx)),
  } as unknown as PrismaService

  return { rows, prisma, findMany, findUniqueOrThrow, upsert, tx }
}

// One stored row for every ConfigKey, exercising all four stored types ('string', 'number', 'boolean', 'object').
function sampleRowsForEveryConfigKey(): Config[] {
  const booleanKeys = new Set<ConfigKey>([
    ConfigKey.OFFER_EXPIRY_ENABLED,
    ConfigKey.OFFER_TIMING_ENABLED,
    ConfigKey.STACKING_ENABLED,
    ConfigKey.ADD_ON_OFFERS_ENABLED,
    ConfigKey.WAIT_PAY_ENABLED,
    ConfigKey.SHIFTS_ENABLED,
  ])
  const objectRows: Partial<Record<ConfigKey, unknown>> = {
    [ConfigKey.DETAILS]: {
      name: 'Volos Co-op',
      link: 'https://volos.example',
      websocketLink: 'wss://volos.example',
      region: null,
      imageUrl: '',
      rulesUrl: '',
      rulesContent: 'Co-op rules',
      descriptionUrl: '',
      descriptionContent: 'Volos courier co-op',
      termsOfServiceUrl: '',
      termsOfServiceContent: '',
      privacyPolicyUrl: '',
    },
    [ConfigKey.REGISTERED_REGISTRIES]: ['https://registry.example'],
    [ConfigKey.REASSIGNMENT_PAYOUT_POLICIES]: {
      FULL_COMPENSATION: 100,
      HALF_COMPENSATION: 50,
      NO_COMPENSATION: 0,
    },
    [ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES]: {
      FULL_COMPENSATION: { el: 'Πλήρης', en: 'Full' },
    },
    [ConfigKey.CHAT_QUICK_REPLIES_DISPATCH]: [{ el: 'Έρχομαι', en: 'On my way' }],
    [ConfigKey.CHAT_QUICK_REPLIES_DISPATCH_PARTNER]: [{ el: 'Έτοιμο', en: 'Ready' }],
    [ConfigKey.CHAT_QUICK_REPLIES_COURIER]: [{ el: 'Έφτασα', en: 'Arrived' }],
  }
  const stringRows: Partial<Record<ConfigKey, string>> = {
    [ConfigKey.COURIER_APP_MIN_VERSION]: '1.0.0',
    [ConfigKey.PARTNER_APP_MIN_VERSION]: '1.0.0',
    [ConfigKey.COURIER_MATCHER_TYPE]: EnumCourierMatcherType.NEAREST_COURIER,
    [ConfigKey.QUOTE_CALCULATION_TYPE]: EnumQuoteCalculationType.BY_DISTANCE,
    [ConfigKey.QUOTE_TO_DELIVERY_CONVERSION_TYPE]: 'AUTOMATIC',
    [ConfigKey.DELIVERY_DURATION_CALCULATION_TYPE]: EnumDeliveryDurationCalculationType.OSRM,
    [ConfigKey.GEO_CALCULATION_TYPE]: EnumGeoCalculationType.OSRM,
    [ConfigKey.COURIER_COMPENSATION_CALCULATION_TYPE]: EnumCourierCompensationCalculationType.FROM_QUOTE_FROM,
    [ConfigKey.DEFAULT_DIETARY_RESTRICTIONS]: EnumCourierDietaryRestrictions.NONE,
    [ConfigKey.DISTANCE_UNIT]: EnumDistanceUnit.KILOMETERS,
    [ConfigKey.CURRENCY]: EnumCurrency.EUR,
    [ConfigKey.UPDATED_AT]: '2026-12-01T10:00:00.000Z',
    [ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY]: 'FULL_COMPENSATION',
    [ConfigKey.TWO_ORDER_POLICY]: EnumTwoOrderPolicy.WHENEVER_FITS,
    [ConfigKey.ADD_ON_MOMENT]: EnumAddOnMoment.BEFORE_PICKUP,
    [ConfigKey.BOX_DEFAULT_SIZE]: BoxSize.MEDIUM,
    [ConfigKey.DISPATCH_PHONE_NUMBER]: '+302421012345',
    [ConfigKey.TOWN_NAME]: 'Βόλος',
    [ConfigKey.CANCELLATION_PAYOUT_POLICY]: 'FULL_COMPENSATION',
    [ConfigKey.PRIVACY_CONTROLLER_NAME]: 'Volos Riders Co-op',
    [ConfigKey.PRIVACY_CONTROLLER_ADDRESS]: 'Volos 38221',
    [ConfigKey.PRIVACY_EMAIL]: 'privacy@volos.example',
    [ConfigKey.PRIVACY_PHONE]: '+302421099999',
    [ConfigKey.RECORDS_ERASED_BEFORE]: '2025-01-01T00:00:00.000Z',
  }

  return Object.values(ConfigKey).map((key, index) => {
    if (key in objectRows) {
      return { key, value: JSON.stringify(objectRows[key]), type: 'object' }
    }
    if (booleanKeys.has(key)) {
      return { key, value: index % 2 === 0 ? 'true' : 'false', type: 'boolean' }
    }
    if (key in stringRows) {
      return { key, value: stringRows[key]!, type: 'string' }
    }
    return { key, value: String(10 + index), type: 'number' }
  })
}

describe('ConfigRepository.snapshot and InstanceConfigDomainService full read (row 440)', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  test('for every ConfigKey, snapshot().getByKey equals getByKey in value, type and normalizedValue', async () => {
    const allRows = sampleRowsForEveryConfigKey()
    const { prisma } = makeConfigTable(allRows)
    const repository = new ConfigRepository(prisma)

    const snapshot = await repository.snapshot()

    for (const key of Object.values(ConfigKey)) {
      const fromSnapshot = await snapshot.getByKey(key)
      const fromRepo = await repository.getByKey(key)

      expect(fromSnapshot).toBeInstanceOf(ConfigEntity)
      expect(fromSnapshot.key).toBe(fromRepo.key)
      expect(fromSnapshot.value).toBe(fromRepo.value)
      expect(fromSnapshot.type).toBe(fromRepo.type)
      expect(fromSnapshot.normalizedValue).toEqual(fromRepo.normalizedValue)
      expect(typeof fromSnapshot.normalizedValue).toBe(typeof fromRepo.normalizedValue)
    }
  })

  test('a missing key on snapshot().getByKey rejects with an error that isRecordNotFoundError accepts', async () => {
    const { prisma } = makeConfigTable([])
    const repository = new ConfigRepository(prisma)
    const snapshot = await repository.snapshot()

    const error = await snapshot.getByKey(ConfigKey.QUOTE_BASE_FEE).then(
      () => null,
      (err: unknown) => err
    )

    expect(error).toBeInstanceOf(Error)
    expect(isRecordNotFoundError(error as Error)).toBe(true)
  })

  test('one full read calls findMany once, never calls findUniqueOrThrow, and matches reading key by key', async () => {
    // Leave out a few optional keys so missing-row defaults through ConfigSnapshot are exercised too.
    const rows = sampleRowsForEveryConfigKey().filter(
      (row) => row.key !== ConfigKey.DISPATCH_PHONE_NUMBER && row.key !== ConfigKey.OFFER_STUCK_MINUTES
    )
    const table = makeConfigTable(rows)
    const repository = new ConfigRepository(table.prisma)
    const fileConfig = { get: () => '200' } as unknown as ConfigService
    const service = new InstanceConfigDomainService(repository, fileConfig)

    const fromSnapshot = await service.getInstanceConfigSettings()

    expect(table.findMany).toHaveBeenCalledTimes(1)
    expect(table.findUniqueOrThrow).not.toHaveBeenCalled()

    // Compare against a repository whose snapshot() delegates every read directly to getByKey (findUniqueOrThrow).
    const keyByKeyTable = makeConfigTable(rows)
    const keyByKeyRepo = new ConfigRepository(keyByKeyTable.prisma)
    jest.spyOn(keyByKeyRepo, 'snapshot').mockResolvedValue(keyByKeyRepo)
    const keyByKeyService = new InstanceConfigDomainService(keyByKeyRepo, fileConfig)

    const fromKeyByKey = await keyByKeyService.getInstanceConfigSettings()

    expect(keyByKeyTable.findUniqueOrThrow.mock.calls.length).toBeGreaterThan(50)
    expect(fromSnapshot).toEqual(fromKeyByKey)
  })

  test('a full read on an empty config table succeeds with defaults through the snapshot (no unhandled missing-key error)', async () => {
    const table = makeConfigTable([])
    const repository = new ConfigRepository(table.prisma)
    const service = new InstanceConfigDomainService(repository, { get: () => '200' } as unknown as ConfigService)

    const settings = await service.getInstanceConfigSettings()

    expect(table.findMany).toHaveBeenCalledTimes(1)
    expect(table.findUniqueOrThrow).not.toHaveBeenCalled()
    expect(settings.updatedAt).toBeNull()
    expect(settings.dispatchPhoneNumber).toBeNull()
  })

  test('read, save, read again returns the new value and never caches the snapshot between calls', async () => {
    const initialStamp = '2026-12-01T10:00:00.000Z'
    const table = makeConfigTable([
      { key: ConfigKey.UPDATED_AT, value: initialStamp, type: 'string' },
      { key: ConfigKey.QUOTE_BASE_FEE, value: '200', type: 'number' },
      { key: ConfigKey.FEE_PERCENTAGE_AMOUNT, value: '10', type: 'number' },
      { key: ConfigKey.FEE_PERCENTAGE_CEILING, value: '25', type: 'number' },
    ])
    const repository = new ConfigRepository(table.prisma)
    const service = new InstanceConfigDomainService(repository, { get: () => '200' } as unknown as ConfigService)

    const first = await service.getInstanceConfigSettings()
    expect(first.quoteBaseFee).toBe(200)
    expect(table.findMany).toHaveBeenCalledTimes(1)

    await service.setInstanceConfigSettings({ quoteBaseFee: 350 } as never, 'admin-1', null, first.updatedAt)

    const second = await service.getInstanceConfigSettings()
    expect(second.quoteBaseFee).toBe(350)
    expect(second.updatedAt).not.toBe(initialStamp)

    // Even a change made outside this service instance (for example by another server worker) is seen immediately.
    table.rows.set(ConfigKey.QUOTE_BASE_FEE, { key: ConfigKey.QUOTE_BASE_FEE, value: '425', type: 'number' })

    const third = await service.getInstanceConfigSettings()
    expect(third.quoteBaseFee).toBe(425)
    expect(table.findMany.mock.calls.length).toBeGreaterThanOrEqual(3)
  })

  test('a save on an old stamp read from getInstanceConfigSettings is still refused with SETTINGS_CHANGED', async () => {
    const initialStamp = '2026-12-01T10:00:00.000Z'
    const table = makeConfigTable([
      { key: ConfigKey.UPDATED_AT, value: initialStamp, type: 'string' },
      { key: ConfigKey.QUOTE_BASE_FEE, value: '200', type: 'number' },
    ])
    const repository = new ConfigRepository(table.prisma)
    const service = new InstanceConfigDomainService(repository, { get: () => '200' } as unknown as ConfigService)

    const opened = await service.getInstanceConfigSettings()
    expect(opened.updatedAt).toBe(initialStamp)

    // Another admin saves first, moving updatedAt forward.
    await service.setInstanceConfigSettings({ quoteBaseFee: 300 } as never, 'admin-2', null, opened.updatedAt)

    // The first admin tries to save using the old stamp from their earlier full read.
    const failure = await service
      .setInstanceConfigSettings({ quoteBaseFee: 450 } as never, 'admin-1', null, opened.updatedAt)
      .then(
        () => null,
        (err: unknown) => err
      )

    expect(failure).toBeInstanceOf(ConflictException)
    expect((failure as ConflictException).getResponse()).toEqual({
      statusCode: 409,
      code: 'SETTINGS_CHANGED',
      params: {},
      message: 'The settings changed meanwhile, so nothing was saved. Look at the new values and save again.',
    })

    // The earlier admin's value was kept untouched.
    const after = await service.getInstanceConfigSettings()
    expect(after.quoteBaseFee).toBe(300)
  })
})
