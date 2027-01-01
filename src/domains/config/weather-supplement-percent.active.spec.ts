import { BadRequestException, ValidationPipe } from '@nestjs/common'
import {
  DEFAULT_WEATHER_SUPPLEMENT_PERCENT,
  WEATHER_SUPPLEMENT_PERCENT_MAX,
  WEATHER_SUPPLEMENT_PERCENT_MIN,
} from 'src/constants'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { InstanceConfigSettingsAdminInput } from 'src/rest-api/config/admin/queries/instance-config-settings.admin.input'
import { ConfigKey } from 'src/shared-types'
import { RIDER_FACING_SETTINGS } from 'src/shared-types/rider-facing-settings'
import { riderFacingSettingEl } from 'src/shared-types/rider-facing-settings.el'
import { ConfigEntity } from './entities/config.entity'
import { InstanceConfigDomainService, NUMERIC_SETTING_RULES } from './instance-config.domain.service'

// Spec 0112 (AC-1, AC-5, AC-21): `weatherSupplementPercent` is a co-op setting, whole numbers 0 to 50, default 0.
describe('the weatherSupplementPercent setting (spec 0112, AC-1)', () => {
  let service: InstanceConfigDomainService
  let configRepository: any

  const notFound = Object.assign(new Error('Record not found in config table'), { name: 'NotFoundError' })
  const stored = (value: string, type = 'number') => async (key: string) => {
    if (key === ConfigKey.WEATHER_SUPPLEMENT_PERCENT) return new ConfigEntity({ key, value, type } as any)
    throw notFound
  }

  beforeEach(() => {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      settingChange: { create: jest.fn().mockResolvedValue({ id: 'change-1' }) },
    }
    configRepository = {
      // The full read asks for all the rows at once (row 440); this fake answers for them itself.
      snapshot: async (): Promise<unknown> => configRepository,
      getByKey: jest.fn().mockRejectedValue(notFound),
      saveByKey: jest.fn().mockResolvedValue({}),
      inTransaction: jest.fn().mockImplementation(async (callback: any) => callback(tx)),
    }
    service = new InstanceConfigDomainService(
      configRepository as unknown as ConfigRepository,
      { get: jest.fn().mockReturnValue('100') } as any
    )
  })

  it('defaults to 0, with bounds 0 to 50', () => {
    expect(DEFAULT_WEATHER_SUPPLEMENT_PERCENT).toBe(0)
    expect(WEATHER_SUPPLEMENT_PERCENT_MIN).toBe(0)
    expect(WEATHER_SUPPLEMENT_PERCENT_MAX).toBe(50)
  })

  describe('reading it', () => {
    it('returns 0 when never saved', async () => {
      await expect(service.getWeatherSupplementPercent()).resolves.toBe(0)
    })

    it.each([0, 20, 50])('returns saved whole value %i', async (value) => {
      configRepository.getByKey.mockImplementation(stored(String(value)))
      await expect(service.getWeatherSupplementPercent()).resolves.toBe(value)
    })

    it.each([
      ['-1', 'number'],
      ['51', 'number'],
      ['12.5', 'number'],
      ['rain', 'string'],
    ])('falls back to 0 for an invalid stored value %s', async (value, type) => {
      configRepository.getByKey.mockImplementation(stored(value, type))
      await expect(service.getWeatherSupplementPercent()).resolves.toBe(0)
    })
  })

  describe('saving it', () => {
    it('has a numeric rule: whole numbers 0 to 50', () => {
      const rule = NUMERIC_SETTING_RULES.find((candidate) => candidate.key === 'weatherSupplementPercent')
      expect(rule).toMatchObject({ mustBeInteger: true, min: 0, max: 50 })
    })

    it.each([0, 1, 20, 50])('accepts and saves %i', async (value) => {
      await service.setInstanceConfigSettings({ weatherSupplementPercent: value } as any)
      const saved = configRepository.saveByKey.mock.calls.find(
        (call: any[]) => call[0] === ConfigKey.WEATHER_SUPPLEMENT_PERCENT
      )
      expect(saved).toBeDefined()
      expect(JSON.stringify(saved)).toContain(String(value))
    })

    it.each([-1, 51, 100, 12.5, 0.5])('refuses %p with 400 and writes nothing', async (value) => {
      await expect(service.setInstanceConfigSettings({ weatherSupplementPercent: value } as any)).rejects.toThrow(
        BadRequestException
      )
      expect(configRepository.saveByKey).not.toHaveBeenCalled()
    })
  })

  describe('the admin form body', () => {
    const pipe = new ValidationPipe({ transform: true, transformOptions: { enableImplicitConversion: true } })
    const check = (body: Record<string, unknown>) =>
      pipe.transform(body, { type: 'body', metatype: InstanceConfigSettingsAdminInput })

    it('passes a real JSON number through untouched (including 0)', async () => {
      expect(((await check({ weatherSupplementPercent: 0 })) as InstanceConfigSettingsAdminInput).weatherSupplementPercent).toBe(0)
      expect(((await check({ weatherSupplementPercent: 20 })) as InstanceConfigSettingsAdminInput).weatherSupplementPercent).toBe(20)
    })

    it.each(['20', true, false, []])('refuses %p as a non-number', async (value) => {
      await expect(check({ weatherSupplementPercent: value })).rejects.toThrow(
        'weatherSupplementPercent must be sent as a number'
      )
    })

    it('refuses empty text instead of turning it into 0', async () => {
      await expect(check({ weatherSupplementPercent: '' })).rejects.toThrow('weatherSupplementPercent cannot be empty')
    })
  })

  it('has rider-facing labels in both English and Greek (AC-21)', () => {
    const en = RIDER_FACING_SETTINGS.weatherSupplementPercent
    const el = riderFacingSettingEl('weatherSupplementPercent')
    expect(en?.label).toBe('Harsh weather supplement')
    expect(en?.format(20, {} as any)).toBe('20 %')
    expect(el?.label).toBe('Προσαύξηση κακοκαιρίας')
    expect(el?.format(20, {} as any)).toBe('20 %')
  })
})
