import { BadRequestException, ConflictException, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { el } from 'src/localization/el'
import { en } from 'src/localization/en'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { ConfigKey } from 'src/shared-types'
import { ConfigEntity } from './entities/config.entity'
import { InstanceConfigDomainService } from './instance-config.domain.service'

// Row 399: a save that started from older settings is refused, so no newer change is lost.
describe('saving settings that changed meanwhile (row 399)', () => {
  const OLD = '2026-12-01T10:00:00.000Z'
  const NEWER = '2026-12-02T10:00:00.000Z'
  const MESSAGE = 'The settings changed meanwhile, so nothing was saved. Look at the new values and save again.'

  // The settings table in memory. `whileWaitingForTheLock` stands for another admin's save that commits while this one
  // waits its turn: it runs when the lock is taken.
  let stored: Map<string, string>
  let reads: string[]
  let whileWaitingForTheLock: () => void
  let approvedNotices: number
  let saveByKey: jest.Mock
  let createChange: jest.Mock
  let service: InstanceConfigDomainService

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    stored = new Map()
    reads = []
    whileWaitingForTheLock = () => undefined
    approvedNotices = 0
    saveByKey = jest.fn(async (key: string, value: unknown) => stored.set(key, String(value)))
    createChange = jest.fn()
    const tx = {
      $executeRaw: jest.fn(async () => whileWaitingForTheLock()),
      settingChange: { create: createChange },
      privacyNoticeVersion: { count: jest.fn(async () => approvedNotices) },
    }
    const repository = {
      // The full read asks for all the rows at once (row 440); this fake answers for them itself.
      snapshot: async (): Promise<unknown> => repository,
      getByKey: async (key: string) => {
        reads.push(key)
        const value = stored.get(key)
        if (value === undefined) throw Object.assign(new Error('No row'), { name: 'NotFoundError' })
        const type = key.startsWith('privacy') || key === ConfigKey.UPDATED_AT ? 'string' : 'number'
        return new ConfigEntity({ key, value, type } as never)
      },
      saveByKey,
      inTransaction: (work: (t: unknown) => Promise<unknown>) => work(tx),
    }
    service = new InstanceConfigDomainService(
      repository as unknown as ConfigRepository,
      { get: () => '200' } as unknown as ConfigService
    )
  })

  afterEach(() => jest.restoreAllMocks())

  const save = (settings: Record<string, unknown>, basedOnUpdatedAt?: string | null) =>
    service.setInstanceConfigSettings(settings as never, 'admin-1', null, basedOnUpdatedAt)

  async function expectRefused(attempt: Promise<unknown>) {
    const failure = await attempt.then(
      () => null,
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(ConflictException)
    expect((failure as ConflictException).getResponse()).toEqual({
      statusCode: 409,
      code: 'SETTINGS_CHANGED',
      params: {},
      message: MESSAGE,
    })
    expect(saveByKey).not.toHaveBeenCalled()
    expect(createChange).not.toHaveBeenCalled()
  }

  test('a save that started from the stored stamp is saved and moves the stamp', async () => {
    stored.set(ConfigKey.UPDATED_AT, OLD)

    const answer = await save({ quoteBaseFee: 350 }, OLD)

    expect(stored.get(ConfigKey.QUOTE_BASE_FEE)).toBe('350')
    expect(answer.updatedAt).not.toBe(OLD)
  })

  test('a save that started from an older stamp is refused and writes nothing', async () => {
    stored.set(ConfigKey.UPDATED_AT, NEWER)

    await expectRefused(save({ quoteBaseFee: 350 }, OLD))

    expect(stored.get(ConfigKey.UPDATED_AT)).toBe(NEWER)
  })

  test('a save that says nothing about where it started is saved, as before', async () => {
    stored.set(ConfigKey.UPDATED_AT, NEWER)

    await save({ quoteBaseFee: 350 })

    expect(stored.get(ConfigKey.QUOTE_BASE_FEE)).toBe('350')
  })

  test('null is taken while nothing was ever saved', async () => {
    await save({ quoteBaseFee: 350 }, null)

    expect(stored.get(ConfigKey.QUOTE_BASE_FEE)).toBe('350')
  })

  test('null is refused once something was saved', async () => {
    stored.set(ConfigKey.UPDATED_AT, OLD)

    await expectRefused(save({ quoteBaseFee: 350 }, null))
  })

  test('the stamp is compared after the lock: a save that committed while this one waited refuses it', async () => {
    stored.set(ConfigKey.UPDATED_AT, OLD)
    whileWaitingForTheLock = () => stored.set(ConfigKey.UPDATED_AT, NEWER)

    await expectRefused(save({ quoteBaseFee: 350 }, OLD))
  })

  // A stale page is told that the settings changed, not that its old values break a rule.
  test.each([
    ['a fee above the ceiling', { feePercentageAmount: 90, feePercentageCeiling: 10 }],
    ['a privacy detail an approved notice prints, emptied', { privacyEmail: '' }],
  ])('the stale stamp is answered before %s', async (_case, settings) => {
    stored.set(ConfigKey.UPDATED_AT, OLD)
    stored.set('privacyEmail', 'privacy@coop.gr')
    approvedNotices = 1

    // The same values are refused with their own 400 when the page is up to date.
    await expect(save(settings, OLD)).rejects.toBeInstanceOf(BadRequestException)
    stored.set(ConfigKey.UPDATED_AT, NEWER)
    await expectRefused(save(settings, OLD))
  })

  test('the stamp is never stored as a setting or written to the history', async () => {
    stored.set(ConfigKey.UPDATED_AT, OLD)

    await save({ quoteBaseFee: 350 }, OLD)

    expect(createChange).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(createChange.mock.calls)).not.toContain('basedOn')
    expect(JSON.stringify(createChange.mock.calls)).not.toContain(OLD)
    expect([...stored.keys()].sort()).toEqual([ConfigKey.QUOTE_BASE_FEE, ConfigKey.UPDATED_AT].sort())
  })

  // Read first: a save that lands during the read leaves the old stamp on the old values, never the new one.
  test('the settings reader reads the stamp before any setting', async () => {
    stored.set(ConfigKey.UPDATED_AT, OLD)

    await service.getInstanceConfigSettings()

    expect(reads[0]).toBe(ConfigKey.UPDATED_AT)
    expect(reads.length).toBeGreaterThan(10)
  })

  test('the refusal has its words in both languages', () => {
    expect(en.server.error.SETTINGS_CHANGED).toBe(MESSAGE)
    expect(el.server.error.SETTINGS_CHANGED).toBe(
      'Οι ρυθμίσεις άλλαξαν στο μεταξύ και δεν αποθηκεύτηκε τίποτα. Δείτε τις νέες τιμές και αποθηκεύστε ξανά.'
    )
  })
})
