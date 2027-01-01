import { BadRequestException, Logger, ValidationPipe } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { resolveCancellationPayout } from 'src/domains/delivery/utils/cancellation-payout.util'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { InstanceConfigSettingsAdminInput } from 'src/rest-api/config/admin/queries/instance-config-settings.admin.input'
import { ConfigKey } from 'src/shared-types'
import { ConfigEntity } from './entities/config.entity'
import { InstanceConfigDomainService } from './instance-config.domain.service'

// Row 390: a payout policy has a name in Greek and in English, kept beside the menu of percentages.
describe('payout policy names (row 390)', () => {
  const NAMES_KEY = ConfigKey.REASSIGNMENT_PAYOUT_POLICY_NAMES
  const RAIN = { el: 'Βροχή', en: 'Rain' }
  const FULL = { el: 'Πλήρης', en: 'Full' }
  const MENU = { FULL_COMPENSATION: 100, RAIN: 40 }

  let stored: Map<string, { value: string; type: string }>
  let saveByKey: jest.Mock
  let createChange: jest.Mock
  let warn: jest.SpyInstance
  let error: jest.SpyInstance
  let log: jest.SpyInstance
  let service: InstanceConfigDomainService

  // The settings table in memory, written the way ConfigRepository.saveByKey writes it.
  const put = (key: string, value: unknown) =>
    stored.set(key, {
      value: typeof value === 'object' ? JSON.stringify(value) : String(value),
      type: typeof value,
    })

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
    stored = new Map()
    saveByKey = jest.fn(async (key: string, value: unknown) => put(key, value))
    createChange = jest.fn()
    const tx = {
      $executeRaw: jest.fn(),
      settingChange: { create: createChange },
      privacyNoticeVersion: { count: jest.fn(async () => 0) },
    }
    const repository = {
      // The full read asks for all the rows at once (row 440); this fake answers for them itself.
      snapshot: async (): Promise<unknown> => repository,
      getByKey: async (key: string) => {
        const row = stored.get(key)
        if (!row) throw Object.assign(new Error('No row'), { name: 'NotFoundError' })
        return new ConfigEntity({ key, ...row })
      },
      saveByKey,
      inTransaction: (work: (t: unknown) => Promise<unknown>) => work(tx),
    }
    service = new InstanceConfigDomainService(
      repository as unknown as ConfigRepository,
      { get: () => '200' } as unknown as ConfigService
    )
    put(ConfigKey.REASSIGNMENT_PAYOUT_POLICIES, MENU)
    put(ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY, 'FULL_COMPENSATION')
    put(ConfigKey.CANCELLATION_PAYOUT_POLICY, 'RAIN')
  })

  afterEach(() => jest.restoreAllMocks())

  const save = (settings: Record<string, unknown>) => service.setInstanceConfigSettings(settings as never, 'admin-1')
  const namesRows = () => createChange.mock.calls.map(([args]) => args.data).filter((data) => data.key === NAMES_KEY)

  test('saved names come back trimmed, from the settings and from their own read', async () => {
    const answer = await save({ reassignmentPayoutPolicyNames: { RAIN: { el: '  Βροχή ', en: ' Rain ' } } })

    expect(answer.reassignmentPayoutPolicyNames).toEqual({ RAIN })
    expect(await service.getReassignmentPayoutPolicyNames()).toEqual({ RAIN })
  })

  test('a name of 60 characters is taken, spaces around it not counted', async () => {
    const long = 'α'.repeat(60)

    await save({ reassignmentPayoutPolicyNames: { RAIN: { el: ` ${long} `, en: long } } })

    expect(await service.getReassignmentPayoutPolicyNames()).toEqual({ RAIN: { el: long, en: long } })
  })

  test.each([
    ['no Greek name', { RAIN: { en: 'Rain' } }],
    ['no English name', { RAIN: { el: 'Βροχή' } }],
    ['a blank Greek name', { RAIN: { el: '   ', en: 'Rain' } }],
    ['a blank English name', { RAIN: { el: 'Βροχή', en: '' } }],
    ['a 61 character Greek name', { RAIN: { el: 'α'.repeat(61), en: 'Rain' } }],
    ['a 61 character English name', { RAIN: { el: 'Βροχή', en: 'a'.repeat(61) } }],
    ['a name that is not text', { RAIN: { el: 5, en: 'Rain' } }],
    ['a lower case code', { rain: RAIN }],
    ['a code with a space', { 'RAIN PAY': RAIN }],
    ['one good and one bad entry', { RAIN, SNOW: { el: 'Χιόνι' } }],
    ['an entry that is not an object', { RAIN: 'Rain' }],
    ['a list', [RAIN]],
    ['null', null],
    ['a text', 'Rain'],
  ])('%s is refused and nothing is written, the percentages sent with it included', async (_case, names) => {
    const attempt = save({
      reassignmentPayoutPolicies: { FULL_COMPENSATION: 90, RAIN: 10 },
      reassignmentPayoutPolicyNames: names,
    })

    await expect(attempt).rejects.toBeInstanceOf(BadRequestException)
    expect(saveByKey).not.toHaveBeenCalled()
    expect(createChange).not.toHaveBeenCalled()
  })

  test('names sent for some codes keep the others, and a policy removed from the menu keeps its name', async () => {
    await save({ reassignmentPayoutPolicyNames: { RAIN, FULL_COMPENSATION: FULL } })
    await save({
      reassignmentPayoutPolicies: { FULL_COMPENSATION: 100 },
      cancellationPayoutPolicy: 'FULL_COMPENSATION',
    })
    expect(await service.getReassignmentPayoutPolicyNames()).toEqual({ RAIN, FULL_COMPENSATION: FULL })

    await save({ reassignmentPayoutPolicyNames: { FULL_COMPENSATION: { el: 'Όλη', en: 'All' } } })

    expect(await service.getReassignmentPayoutPolicyNames()).toEqual({
      RAIN,
      FULL_COMPENSATION: { el: 'Όλη', en: 'All' },
    })
  })

  test('a save writes one history row with before and after, and the same names again write none', async () => {
    await save({ reassignmentPayoutPolicyNames: { RAIN } })
    createChange.mockClear()

    await save({ reassignmentPayoutPolicyNames: { RAIN: { el: 'Μπόρα', en: 'Storm' } } })

    expect(createChange).toHaveBeenCalledTimes(1)
    expect(namesRows()).toEqual([
      expect.objectContaining({
        oldValue: { RAIN },
        newValue: { RAIN: { el: 'Μπόρα', en: 'Storm' } },
        changedByUserId: 'admin-1',
      }),
    ])

    createChange.mockClear()
    await save({ reassignmentPayoutPolicyNames: { RAIN: { el: 'Μπόρα', en: 'Storm' } } })
    expect(createChange).not.toHaveBeenCalled()
  })

  test('naming and renaming move no percentage, default or cancellation rule, and a cancel pays the same', async () => {
    const read = async () => ({
      menu: await service.getReassignmentPayoutPolicies(),
      fallback: await service.getReassignmentPayoutDefaultPolicy(),
      cancel: await service.getCancellationPayoutPolicy(),
    })
    const before = await read()

    await save({ reassignmentPayoutPolicyNames: { RAIN, FULL_COMPENSATION: FULL } })
    await save({ reassignmentPayoutPolicyNames: { RAIN: { el: 'Μπόρα', en: 'Storm' } } })

    const after = await read()
    expect(after).toEqual(before)
    expect(after).toEqual({ menu: MENU, fallback: 'FULL_COMPENSATION', cancel: 'RAIN' })
    expect(resolveCancellationPayout(after.menu, after.cancel, 500)).toEqual({
      policy: 'RAIN',
      amount: 200,
      warnings: [],
    })
    // Only the names and the save's time stamp were written.
    expect([...new Set(saveByKey.mock.calls.map(([key]) => key))].sort()).toEqual(
      [NAMES_KEY, ConfigKey.UPDATED_AT].sort()
    )
  })

  test('a save without names leaves the stored ones alone', async () => {
    await save({ reassignmentPayoutPolicyNames: { RAIN } })
    saveByKey.mockClear()

    await save({ reassignmentPayoutPolicies: MENU })

    expect(saveByKey.mock.calls.map(([key]) => key)).not.toContain(NAMES_KEY)
    expect(await service.getReassignmentPayoutPolicyNames()).toEqual({ RAIN })
  })

  test('a missing row reads as no names without any log line', async () => {
    expect(await service.getReassignmentPayoutPolicyNames()).toEqual({})

    for (const spy of [warn, error, log]) expect(spy).not.toHaveBeenCalled()
  })

  test.each(['not json', '[1]', '{"RAIN":{"el":"Βροχή"}}', 'null'])(
    'a broken stored value (%s) reads as no names with one warning and stops no payout',
    async (value) => {
      stored.set(NAMES_KEY, { value, type: 'string' })

      expect(await service.getReassignmentPayoutPolicyNames()).toEqual({})

      expect(warn).toHaveBeenCalledTimes(1)
      expect(await service.getReassignmentPayoutPolicies()).toEqual(MENU)
    }
  )

  // The HTTP body passes the same pipe as main.ts: the map arrives whole, and anything else is a 400.
  test('the admin input keeps the map as sent and refuses a value that is not an object', async () => {
    const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } })
    const meta = { type: 'body' as const, metatype: InstanceConfigSettingsAdminInput }

    const input = await pipe.transform({ reassignmentPayoutPolicyNames: { RAIN } }, meta)
    expect(input.reassignmentPayoutPolicyNames).toEqual({ RAIN })
    await expect(pipe.transform({ reassignmentPayoutPolicyNames: 'Rain' }, meta)).rejects.toBeInstanceOf(
      BadRequestException
    )
  })
})
