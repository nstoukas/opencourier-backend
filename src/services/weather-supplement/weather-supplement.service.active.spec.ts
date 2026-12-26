import { ConflictException } from '@nestjs/common'
import { EnumHarshWeather } from '@prisma/types'
import { WEATHER_SUPPLEMENT_SENTENCES } from 'src/domains/weather-supplement/weather-supplement'
import * as errors from 'src/errors'
import { WeatherSupplementWithChanges } from 'src/persistence/repositories/weather-supplement.repository'
import { WeatherSupplementService } from './weather-supplement.service'

// Spec 0112 (AC-1 to AC-7, AC-17, AC-19, AC-20): service-level orchestration, Athens time parsing, refusal mapping,
// admin name resolution, and privacy of rider/restaurant notices.

describe('WeatherSupplementService (spec 0112)', () => {
  let service: WeatherSupplementService
  let repo: any
  let configDomainService: any
  let userRepository: any

  const NOW = new Date('2026-12-26T10:00:00.000Z')
  const END_UTC = new Date('2026-12-26T15:00:00.000Z') // 17:00 Athens (UTC+2)

  const samplePeriod = (overrides: Partial<WeatherSupplementWithChanges> = {}): WeatherSupplementWithChanges => ({
    id: 'ws-1',
    weather: EnumHarshWeather.RAIN,
    percent: 20,
    startsAt: NOW,
    endsAt: END_UTC,
    startedByUserId: 'admin-1',
    endedAt: null,
    endedByUserId: null,
    endChanges: [],
    ...overrides,
  })

  beforeEach(() => {
    repo = {
      findOn: jest.fn().mockResolvedValue(null),
      findLatest: jest.fn().mockResolvedValue([]),
      switchOn: jest.fn().mockResolvedValue(samplePeriod()),
      changeEnd: jest.fn().mockResolvedValue(samplePeriod()),
      switchOff: jest.fn().mockResolvedValue(samplePeriod({ endedAt: NOW, endedByUserId: 'admin-2' })),
    }
    configDomainService = {
      instanceConfig: {
        getWeatherSupplementPercent: jest.fn().mockResolvedValue(20),
      },
    }
    userRepository = {
      findAdminLogins: jest.fn().mockResolvedValue([
        { id: 'admin-1', displayName: 'Eleni', email: 'eleni@coop.gr', username: null },
        { id: 'admin-2', displayName: null, email: 'nikos@coop.gr', username: null },
      ]),
    }

    service = new WeatherSupplementService(repo, configDomainService, userRepository)
  })

  describe('current and periods', () => {
    test('returns percentSetting and null current when off', async () => {
      await expect(service.current(NOW)).resolves.toEqual({ percentSetting: 20, current: null })
      expect(repo.findOn).toHaveBeenCalledWith(NOW)
    })

    test('names admins on current period and endChanges, falling back to id if an account is gone', async () => {
      const changeAt = new Date('2026-12-26T10:15:00.000Z')
      repo.findOn.mockResolvedValue(
        samplePeriod({
          endChanges: [
            {
              id: 'chg-1',
              weatherSupplementId: 'ws-1',
              oldEndsAt: null,
              newEndsAt: END_UTC,
              changedByUserId: 'gone-admin-id',
              createdAt: changeAt,
            },
          ],
        })
      )

      const result = await service.current(NOW)
      expect(result.current).toEqual({
        id: 'ws-1',
        weather: EnumHarshWeather.RAIN,
        percent: 20,
        startsAt: NOW,
        endsAt: END_UTC,
        endedAt: null,
        startedBy: 'Eleni (eleni@coop.gr)',
        endedBy: null,
        endChanges: [{ at: changeAt, from: null, to: END_UTC, by: 'gone-admin-id' }],
      })
    })

    test('periods asks for the latest 50 and names every admin in one lookup', async () => {
      repo.findLatest.mockResolvedValue([
        samplePeriod({ id: 'ws-2', endedAt: END_UTC, endedByUserId: 'admin-2' }),
        samplePeriod({ id: 'ws-1' }),
      ])

      const periods = await service.periods()
      expect(repo.findLatest).toHaveBeenCalledWith(50)
      expect(userRepository.findAdminLogins).toHaveBeenCalledTimes(1)
      expect(periods[0]).toMatchObject({
        id: 'ws-2',
        startedBy: 'Eleni (eleni@coop.gr)',
        endedBy: 'nikos@coop.gr',
      })
    })
  })

  describe('switchOn (AC-1, AC-2, AC-6)', () => {
    test('converts Athens time to UTC (including October DST fold -> second occurrence) and passes percent reader', async () => {
      // 2026-10-25 03:30 Athens occurs twice (UTC+3 and UTC+2); spec requires the second one (01:30Z).
      await service.switchOn({ weather: EnumHarshWeather.WIND, endsOn: { date: '2026-10-25', time: '03:30' } }, 'admin-1')

      expect(repo.switchOn).toHaveBeenCalledWith(
        {
          weather: EnumHarshWeather.WIND,
          endsAt: new Date('2026-10-25T01:30:00.000Z'),
          startedByUserId: 'admin-1',
        },
        expect.any(Function)
      )

      // Calling the callback passed to switchOn reads the current percentage setting.
      const readPercent = repo.switchOn.mock.calls[0][1] as () => Promise<number>
      await expect(readPercent()).resolves.toBe(20)
    })

    test('refuses a non-existent Athens DST spring-forward time with 400 before calling repository', async () => {
      // 2026-03-29 clocks jump 03:00 -> 04:00 in Europe/Athens, so 03:30 does not exist.
      const call = service.switchOn(
        { weather: EnumHarshWeather.RAIN, endsOn: { date: '2026-03-29', time: '03:30' } },
        'admin-1'
      )
      await expect(call).rejects.toThrow(errors.BadRequestException)
      await expect(call).rejects.toThrow(WEATHER_SUPPLEMENT_SENTENCES.noSuchTime)
      expect(repo.switchOn).not.toHaveBeenCalled()
    })

    test.each([
      ['PERCENT_NOT_SET', ConflictException, WEATHER_SUPPLEMENT_SENTENCES.percentNotSet],
      ['ALREADY_ON', ConflictException, WEATHER_SUPPLEMENT_SENTENCES.alreadyOn],
      ['END_NOT_IN_FUTURE', errors.BadRequestException, WEATHER_SUPPLEMENT_SENTENCES.endNotInFuture],
    ] as const)('maps repository refusal %s to its HTTP exception and sentence', async (code, ExceptionClass, msg) => {
      repo.switchOn.mockResolvedValueOnce(code)

      const call = service.switchOn({ weather: EnumHarshWeather.RAIN, endsOn: null }, 'admin-1')
      await expect(call).rejects.toThrow(ExceptionClass)
      await expect(call).rejects.toThrow(msg)
    })
  })

  describe('changeEnd and switchOff (AC-3, AC-4)', () => {
    test('changeEnd accepts null to remove the end time and maps NOT_FOUND, ALREADY_OFF, END_NOT_IN_FUTURE', async () => {
      await service.changeEnd('ws-1', null, 'admin-1')
      expect(repo.changeEnd).toHaveBeenCalledWith('ws-1', null, 'admin-1')

      for (const [code, ExceptionClass, msg] of [
        ['NOT_FOUND', errors.NotFoundException, WEATHER_SUPPLEMENT_SENTENCES.notFound],
        ['ALREADY_OFF', ConflictException, WEATHER_SUPPLEMENT_SENTENCES.alreadyOff],
        ['END_NOT_IN_FUTURE', errors.BadRequestException, WEATHER_SUPPLEMENT_SENTENCES.endNotInFuture],
      ] as const) {
        repo.changeEnd.mockResolvedValueOnce(code)
        const call = service.changeEnd('ws-1', null, 'admin-1')
        await expect(call).rejects.toThrow(ExceptionClass)
        await expect(call).rejects.toThrow(msg)
      }
    })

    test('switchOff maps NOT_FOUND and ALREADY_OFF', async () => {
      repo.switchOff.mockResolvedValueOnce('NOT_FOUND')
      await expect(service.switchOff('ws-missing', 'admin-1')).rejects.toThrow(errors.NotFoundException)

      repo.switchOff.mockResolvedValueOnce('ALREADY_OFF')
      await expect(service.switchOff('ws-1', 'admin-1')).rejects.toThrow(ConflictException)
    })
  })

  describe('noticeFor privacy (AC-7, AC-17, AC-19)', () => {
    test('returns null while off', async () => {
      repo.findOn.mockResolvedValue(null)
      await expect(service.noticeFor('courier', NOW)).resolves.toBeNull()
      await expect(service.noticeFor('partner', NOW)).resolves.toBeNull()
    })

    test.each(['courier', 'partner'] as const)(
      'noticeFor(%s) exposes only weather, percent, times and message fields — never id or admin names/userIds',
      async (audience) => {
        repo.findOn.mockResolvedValue(samplePeriod())

        const notice = await service.noticeFor(audience, NOW)
        expect(notice).not.toBeNull()
        expect(Object.keys(notice!).sort()).toEqual([
          'endsAt',
          'message',
          'messageCode',
          'messageParams',
          'percent',
          'startsAt',
          'weather',
        ])

        const serialized = JSON.stringify(notice)
        expect(serialized).not.toContain('admin-1')
        expect(serialized).not.toContain('Eleni')
        expect(serialized).not.toContain('eleni@coop.gr')
        expect(serialized).not.toContain('ws-1')
        // Should not even look up admin names for rider/restaurant notices.
        expect(userRepository.findAdminLogins).not.toHaveBeenCalled()
      }
    )
  })
})
