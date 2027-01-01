import { ConfigService } from '@nestjs/config'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
import { FakePrivacyDatabase } from 'src/domains/privacy/privacy-notice-fake-table.spec'
import { PrivacyNoticeRepository } from './repositories/privacy-notice.repository'
import * as settingsLock from './settings-lock'

// Review of spec 0078 slice 4: the settings save and the privacy notices must wait for each other, so the lock's key
// lives in one place (takeSettingsLock). If either side wrote its own key again, it would stop waiting for the other.
describe('takeSettingsLock: the one lock the settings save and the privacy notices share', () => {
  afterEach(() => jest.restoreAllMocks())

  // A spy replaces the function and counts calls; the real one is not run, so no key is written here.
  const spyOnLock = () => jest.spyOn(settingsLock, 'takeSettingsLock').mockResolvedValue(undefined)

  test('it asks the database for the advisory lock named instance-config-save', async () => {
    const sql: string[] = []
    // A fake transaction that only records the SQL text it is given (the first part of a tagged template).
    const tx = { $executeRaw: async (strings: TemplateStringsArray) => void sql.push(strings.join('?')) }
    await settingsLock.takeSettingsLock(tx as never)
    expect(sql).toEqual(["SELECT pg_advisory_xact_lock(hashtext('instance-config-save'))"])
  })

  test('a settings save takes it, before anything else in its transaction', async () => {
    const lock = spyOnLock()
    const tx = { $executeRaw: jest.fn(), settingChange: { create: jest.fn() } }
    // No setting row exists yet, which the repository reports as a not found error (as the config tests do).
    const notFound = Object.assign(new Error('Record not found in config table'), { name: 'NotFoundError' })
    const configRepository = {
      // The full read asks for all the rows at once (row 440); this fake answers for them itself.
      snapshot: async (): Promise<unknown> => configRepository,
      getByKey: jest.fn().mockRejectedValue(notFound),
      saveByKey: jest.fn(),
      inTransaction: jest.fn((callback) => callback(tx)),
    }
    const files = { get: jest.fn().mockReturnValue('200') }
    const service = new InstanceConfigDomainService(configRepository as never, files as unknown as ConfigService)
    await service.setInstanceConfigSettings({ waitPayFreeMinutes: 15 }, 'admin-1')
    expect(lock).toHaveBeenCalledTimes(1)
    expect(lock).toHaveBeenCalledWith(tx)
    // It no longer writes the lock SQL itself.
    expect(tx.$executeRaw).not.toHaveBeenCalled()
  })

  test('approving a notice takes it', async () => {
    const lock = spyOnLock()
    const database = new FakePrivacyDatabase()
    const repository = new PrivacyNoticeRepository(database.prisma as never)
    await repository.withSettingsLock(async () => 'done')
    expect(lock).toHaveBeenCalledTimes(1)
    expect(database.lockTaken).toBe(0)
  })

  test('starting a new draft takes it, and saving over an existing draft does not need it', async () => {
    const lock = spyOnLock()
    const database = new FakePrivacyDatabase()
    const repository = new PrivacyNoticeRepository(database.prisma as never)
    const text = { contentEl: 'a', contentEn: 'b' }
    const draft = await repository.saveDraft('RIDER' as never, text, null, null)
    expect(lock).toHaveBeenCalledTimes(1)
    await repository.saveDraft('RIDER' as never, text, (draft as { updatedAt: Date }).updatedAt)
    expect(lock).toHaveBeenCalledTimes(1)
    // And nothing wrote the lock SQL on its own.
    expect(database.lockTaken).toBe(0)
  })
})
