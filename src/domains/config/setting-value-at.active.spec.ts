import { ConfigService } from '@nestjs/config'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { SettingChangeRepository } from 'src/persistence/repositories/setting-change.repository'
import { ConfigKey } from 'src/shared-types/index'
import { InstanceConfigDomainService } from './instance-config.domain.service'
import { settingValueAt } from './setting-value-at'

// Spec 0109 (AC-4, AC-6): what a setting was at a past moment. The same readers on real rows are in
// src/services/owed-money/owed-money.db.spec.ts.
const at = (time: string) => new Date(`2026-12-20T${time}:00Z`)

describe('settingValueAt (spec 0109, AC-4)', () => {
  const changes = [
    { oldValue: 10, createdAt: at('11:00') },
    { oldValue: 20, createdAt: at('12:00') },
  ]

  test('AC-4: never changed since gives the current value', () => {
    expect(settingValueAt(30, [], at('10:00'))).toBe(30)
    expect(settingValueAt(30, changes, at('13:00'))).toBe(30)
  })

  test('AC-4: changed once since gives the value that change replaced', () => {
    expect(settingValueAt(30, changes, at('11:30'))).toBe(20)
  })

  test('AC-4: changed twice since gives the value the first of the two replaced', () => {
    expect(settingValueAt(30, changes, at('10:00'))).toBe(10)
  })

  test('AC-4: an old value of 0 or false is a value, not a missing one', () => {
    expect(settingValueAt(30, [{ oldValue: 0, createdAt: at('11:00') }], at('10:00'))).toBe(0)
    expect(settingValueAt(true, [{ oldValue: false, createdAt: at('11:00') }], at('10:00'))).toBe(false)
  })
})

describe('the "value at a moment" readers (spec 0109, AC-4, AC-6)', () => {
  let order: string[]
  let stored: string | null
  let findChangesSince: jest.Mock
  let service: InstanceConfigDomainService

  beforeEach(() => {
    order = []
    stored = '30'
    findChangesSince = jest.fn(async () => {
      order.push('changes')
      return []
    })
    const configRepository = {
      getByKey: jest.fn(async () => {
        order.push('current')
        return { value: stored, normalizedValue: Number(stored) }
      }),
    } as unknown as ConfigRepository
    service = new InstanceConfigDomainService(
      configRepository,
      { get: jest.fn() } as unknown as ConfigService,
      {
        findChangesSince,
      } as unknown as SettingChangeRepository
    )
  })

  test('AC-4: the current value is read before the changes, so a save landing between the two is seen', async () => {
    await service.getWaitPayCentsPerMinute(at('10:00'))
    expect(order).toEqual(['current', 'changes'])
    expect(findChangesSince).toHaveBeenCalledWith(ConfigKey.WAIT_PAY_CENTS_PER_MINUTE, at('10:00'))
  })

  test('AC-4: with no moment given the value now is read and the settings record is not touched', async () => {
    await expect(service.getWaitPayCentsPerMinute()).resolves.toBe(30)
    expect(findChangesSince).not.toHaveBeenCalled()
  })

  test.each([
    ['not a number', 'twelve'],
    ['above the range', 100000],
    ['negative', -1],
    ['nothing', null],
  ])('AC-4: an old value that is %s takes the default, as the normal getter does', async (_name, oldValue) => {
    findChangesSince.mockResolvedValue([{ oldValue, createdAt: at('11:00') }])
    await expect(service.getWaitPayCentsPerMinute(at('10:00'))).resolves.toBe(10)
  })

  const readers: Array<[string, (s: InstanceConfigDomainService) => Promise<unknown>]> = [
    ['wait pay on or off', (s) => s.getWaitPayEnabled(at('10:00'))],
    ['the free minutes', (s) => s.getWaitPayFreeMinutes(at('10:00'))],
    ['the cents per minute', (s) => s.getWaitPayCentsPerMinute(at('10:00'))],
    ['the return trip percent', (s) => s.getReturnTripPayPercent(at('10:00'))],
    ['the return trip percents since a moment', (s) => s.getReturnTripPayPercentSince(at('10:00'))],
    ['the payout percentages', (s) => s.getReassignmentPayoutPolicies(at('10:00'))],
    ['the cancellation rule', (s) => s.getCancellationPayoutPolicy(at('10:00'))],
  ]

  test.each(readers)('AC-6: an unreadable settings record makes %s throw, never guess', async (_name, read) => {
    findChangesSince.mockRejectedValue(new Error('database down'))
    await expect(read(service)).rejects.toThrow('database down')
  })
})
