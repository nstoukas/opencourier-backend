import { BadRequestException, Logger, ValidationPipe } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { PrismaClient } from '@prisma/types'
import { seedInitialInstanceConfig } from 'src/db-seeds/instance-config'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { translate } from 'src/localization/translate'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { InstanceConfigSettingsAdminInput } from 'src/rest-api/config/admin/queries/instance-config-settings.admin.input'
import { InstanceConfigSettingsDto } from 'src/rest-api/config/admin/dtos/instance-config-settings.dto'
import { ConfigEntity } from './entities/config.entity'
import { InstanceConfigDomainService } from './instance-config.domain.service'

// Spec 0078: the six periods. Defaults and ranges are written out from the spec (AC-1, AC-6 to AC-10), not read from
// the constants, so a wrong constant fails here.
const PERIODS = [
  { key: 'customerDetailsRetentionMonths', byDefault: 6, min: 3, max: 36, read: 'getCustomerDetailsRetentionMonths' },
  { key: 'unusedQuoteRetentionDays', byDefault: 7, min: 1, max: 30, read: 'getUnusedQuoteRetentionDays' },
  { key: 'caseTextRetentionMonths', byDefault: 24, min: 6, max: 60, read: 'getCaseTextRetentionMonths' },
  { key: 'offerComparisonRetentionMonths', byDefault: 24, min: 6, max: 60, read: 'getOfferComparisonRetentionMonths' },
  { key: 'recordsRetentionYears', byDefault: 5, min: 1, max: 10, read: 'getRecordsRetentionYears' },
  { key: 'livePositionRetentionMinutes', byDefault: 60, min: 60, max: 1440, read: 'getLivePositionRetentionMinutes' },
] as const

describe('The privacy periods (spec 0078)', () => {
  let stored: Map<string, string>
  let changes: { key: string; oldValue: unknown; newValue: unknown }[]
  let service: InstanceConfigDomainService

  beforeEach(() => {
    // Reading the whole settings page warns about every row this small table does not have.
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    stored = new Map()
    changes = []
    const tx = {
      $executeRaw: jest.fn(),
      settingChange: { create: jest.fn(async ({ data }) => changes.push(data)) },
    }
    // A settings table in memory: a row that is missing throws, as the real read does.
    const repository = {
      // The full read asks for all the rows at once (row 440); this fake answers for them itself.
      snapshot: async (): Promise<unknown> => repository,
      getByKey: async (key: string) => {
        const value = stored.get(key)
        if (value === undefined) throw Object.assign(new Error('No row'), { name: 'NotFoundError' })
        return new ConfigEntity({ key, value, type: 'number' } as never)
      },
      saveByKey: async (key: string, value: unknown) => stored.set(key, String(value)),
      inTransaction: (work: (t: unknown) => Promise<unknown>) => work(tx),
    }
    service = new InstanceConfigDomainService(
      repository as unknown as ConfigRepository,
      { get: () => '200' } as unknown as ConfigService
    )
  })

  afterEach(() => jest.restoreAllMocks())

  const save = (settings: Record<string, unknown>) => service.setInstanceConfigSettings(settings as never, 'admin-1')

  // AC-9: what makes deleted years stay "no longer kept" when the period gets longer again.
  describe('how far work records were ever deleted', () => {
    const [EARLIER, LATER] = [new Date('2021-12-16T02:40:00Z'), new Date('2025-12-16T02:40:00Z')] as const

    test('nothing before the job first ran; then the latest moment, which never moves back', async () => {
      expect(await service.getRecordsErasedBefore()).toBeNull()
      await service.rememberRecordsErasedBefore(EARLIER)
      expect(await service.getRecordsErasedBefore()).toEqual(EARLIER)
      await service.rememberRecordsErasedBefore(LATER)
      await service.rememberRecordsErasedBefore(EARLIER)
      expect(await service.getRecordsErasedBefore()).toEqual(LATER)
    })

    test('it is no setting: it leaves no history, and the settings page does not carry it', async () => {
      await service.rememberRecordsErasedBefore(EARLIER)
      expect(changes).toEqual([])
      expect(JSON.stringify(await service.getInstanceConfigSettings())).not.toContain('ErasedBefore')
    })

    test('a database that does not answer is an error, never "nothing was deleted"', async () => {
      const broken = new InstanceConfigDomainService(
        { getByKey: jest.fn().mockRejectedValue(new Error('connection lost')) } as unknown as ConfigRepository,
        { get: () => '200' } as unknown as ConfigService
      )
      await expect(broken.getRecordsErasedBefore()).rejects.toThrow('connection lost')
    })
  })

  describe.each(PERIODS)('$key', ({ key, byDefault, min, max, read }) => {
    test(`reads ${byDefault} before anyone saved it, without a warning`, async () => {
      const warn = jest.spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn')
      expect(await service[read]()).toBe(byDefault)
      expect(warn).not.toHaveBeenCalled()
    })

    test(`takes ${min} and ${max}, and refuses what is outside, parts of one, and nothing at all`, async () => {
      for (const value of [min, max]) {
        await save({ [key]: value })
        expect(await service[read]()).toBe(value)
      }
      for (const value of [min - 1, max + 1, 0, -1, min + 0.5, null, NaN]) {
        await expect(save({ [key]: value })).rejects.toBeInstanceOf(BadRequestException)
      }
      expect(await service[read]()).toBe(max)
    })

    test('a stored value out of range is not obeyed: the default is used and the log warns', async () => {
      const warn = jest
        .spyOn((service as unknown as { logger: { warn: () => void } }).logger, 'warn')
        .mockImplementation(() => undefined)
      stored.set(key, String(min - 1))
      expect(await service[read]()).toBe(byDefault)
      expect(warn).toHaveBeenCalledTimes(1)
    })

    test('a database that does not answer is an error, never quietly the default', async () => {
      const broken = new InstanceConfigDomainService(
        { getByKey: jest.fn().mockRejectedValue(new Error('connection lost')) } as unknown as ConfigRepository,
        { get: () => '200' } as unknown as ConfigService
      )
      await expect(broken[read]()).rejects.toThrow('connection lost')
    })

    test("a change is kept in the settings record, and the admin's page reads it back", async () => {
      const value = min + 1
      await save({ [key]: value })
      expect(changes).toEqual([expect.objectContaining({ key, oldValue: byDefault, newValue: value })])
      expect(new InstanceConfigSettingsDto(await service.getInstanceConfigSettings())[key]).toBe(value)
    })

    test("the admin's form refuses an empty box and text, which would turn into a number", async () => {
      const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } })
      const check = (value: unknown) =>
        pipe.transform({ [key]: value }, { type: 'body', metatype: InstanceConfigSettingsAdminInput })
      expect((await check(max))[key]).toBe(max)
      for (const value of ['', String(max), true]) await expect(check(value)).rejects.toThrow(key)
    })
  })

  test('a new instance is seeded with the defaults', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined)
    const create = jest.fn().mockResolvedValue({})
    const upsert = jest.fn().mockResolvedValue({})
    const createMany = jest.fn().mockResolvedValue({})
    const config = { create, upsert, createMany, findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() }
    await seedInitialInstanceConfig({ config } as unknown as PrismaClient)
    const written = JSON.stringify([create.mock.calls, upsert.mock.calls, createMany.mock.calls])
    for (const { key, byDefault } of PERIODS) {
      expect(written).toMatch(new RegExp(`"key":"${key}","value":"?${byDefault}"?[,}]`))
    }
  })

  describe("a restaurant's order history never outlives the customer (AC-4)", () => {
    const REFUSED = { response: expect.objectContaining({ code: 'SETTING_HISTORY_PAST_CUSTOMER_DETAILS' }) }

    test('a longer history than the months in effect is refused: 6 months hold 168 days, not 169', async () => {
      await save({ restaurantHistoryDays: 168 })
      await expect(save({ restaurantHistoryDays: 169 })).rejects.toMatchObject(REFUSED)
      expect(await service.getRestaurantHistoryDays()).toBe(168)
    })

    test('shorter months than the history in effect are refused: 85 days need 4 months, 84 need 3', async () => {
      await save({ restaurantHistoryDays: 85 })
      await expect(save({ customerDetailsRetentionMonths: 3 })).rejects.toMatchObject(REFUSED)
      expect(await service.getCustomerDetailsRetentionMonths()).toBe(6)

      await save({ restaurantHistoryDays: 84 })
      await save({ customerDetailsRetentionMonths: 3 })
      expect(await service.getCustomerDetailsRetentionMonths()).toBe(3)
    })

    test('both in one save are judged together, not against the old values', async () => {
      await save({ restaurantHistoryDays: 365, customerDetailsRetentionMonths: 14 })
      expect(await service.getRestaurantHistoryDays()).toBe(365)
      await expect(save({ restaurantHistoryDays: 365, customerDetailsRetentionMonths: 13 })).rejects.toMatchObject(
        REFUSED
      )
      await save({ restaurantHistoryDays: 30, customerDetailsRetentionMonths: 3 })
      expect(await service.getCustomerDetailsRetentionMonths()).toBe(3)
    })

    test('a refused save writes nothing, the other settings in it included', async () => {
      await expect(save({ restaurantHistoryDays: 169, unusedQuoteRetentionDays: 9 })).rejects.toMatchObject(REFUSED)
      expect(stored.size).toBe(0)
      expect(changes).toEqual([])
    })

    test('a save of something else is not held up by it', async () => {
      stored.set('restaurantHistoryDays', '365')
      stored.set('customerDetailsRetentionMonths', '3')
      await save({ unusedQuoteRetentionDays: 9 })
      expect(await service.getUnusedQuoteRetentionDays()).toBe(9)
    })

    test('the refusal carries a code and the numbers, worded in both languages', async () => {
      const error = await save({ restaurantHistoryDays: 200 }).catch((e: BadRequestException) => e)
      const body = (error as BadRequestException).getResponse() as { code: string; params: never }
      expect(body.params).toMatchObject({ days: 200, months: 6, maxDays: 168 })
      for (const [language, words] of [
        ['en', en],
        ['el', el],
      ] as const) {
        expect(JSON.stringify(words)).toContain(body.code)
        const sentence = translate(language, `server.error.${body.code}`, body.params)
        for (const number of ['200', '6', '168']) expect(sentence).toContain(number)
        expect(sentence).not.toContain('{{')
      }
    })
  })
})
