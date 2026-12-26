import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'
import { EnumDeliveryEventSource, EnumDeliveryEventType, EnumEventActor, EnumHarshWeather } from '@prisma/types'
import { endOf, isOnAt, supplementNotice, weatherSupplementAddedEvent } from './weather-supplement'

// Spec 0112 (AC-2, AC-3, AC-14, AC-17, AC-19): pure rules for whether a period is on, notice wording, event payload,
// and the binding value 5 guard that only an admin's request can switch it on.

describe('weather-supplement domain rules (spec 0112)', () => {
  const START = new Date('2026-12-26T10:00:00.000Z')
  const END = new Date('2026-12-26T15:00:00.000Z') // 17:00 Athens (UTC+2)

  describe('isOnAt and endOf (AC-3)', () => {
    test('is on from startsAt with no end and no endedAt', () => {
      const period = { startsAt: START, endsAt: null, endedAt: null }
      expect(isOnAt(period, START)).toBe(true)
      expect(isOnAt(period, new Date(START.getTime() + 60_000))).toBe(true)
      expect(endOf(period, START)).toBeNull()
    })

    test('is off before startsAt', () => {
      const period = { startsAt: START, endsAt: END, endedAt: null }
      expect(isOnAt(period, new Date(START.getTime() - 1))).toBe(false)
    })

    test('is off at endsAt exact millisecond (17:00 is already off) and on 1ms before', () => {
      const period = { startsAt: START, endsAt: END, endedAt: null }
      expect(isOnAt(period, new Date(END.getTime() - 1))).toBe(true)
      expect(isOnAt(period, END)).toBe(false)
      expect(endOf(period, END)).toEqual(END)
    })

    test('is off once endedAt is set, even if endsAt is still in the future, and endOf prefers endedAt', () => {
      const manualEnd = new Date('2026-12-26T11:30:00.000Z')
      const period = { startsAt: START, endsAt: END, endedAt: manualEnd }
      expect(isOnAt(period, new Date('2026-12-26T12:00:00.000Z'))).toBe(false)
      expect(endOf(period, new Date('2026-12-26T12:00:00.000Z'))).toEqual(manualEnd)
    })
  })

  describe('supplementNotice (AC-17, AC-19)', () => {
    test('rider notice with end time carries code, params and English fallback', () => {
      const notice = supplementNotice('RIDER', {
        weather: EnumHarshWeather.RAIN,
        percent: 20,
        endsAt: END,
      })
      expect(notice.code).toBe('WEATHER_SUPPLEMENT_RIDER')
      expect(notice.params).toEqual({
        weather: EnumHarshWeather.RAIN,
        percent: 20,
        endsAt: END.toISOString(),
      })
      expect(notice.message).toContain('+20%')
      expect(notice.message).toContain('17:00')
    })

    test('rider notice without end time uses OPEN code and omits endsAt param', () => {
      const notice = supplementNotice('RIDER', {
        weather: EnumHarshWeather.WIND,
        percent: 15,
        endsAt: null,
      })
      expect(notice.code).toBe('WEATHER_SUPPLEMENT_RIDER_OPEN')
      expect(notice.params).toEqual({ weather: EnumHarshWeather.WIND, percent: 15 })
      expect(notice.message).toBe('Harsh weather: +15% on new orders')
    })

    test('restaurant notice names weather in brackets, and omits brackets for OTHER', () => {
      const rain = supplementNotice('RESTAURANT', {
        weather: EnumHarshWeather.RAIN,
        percent: 20,
        endsAt: END,
      })
      expect(rain.code).toBe('WEATHER_SUPPLEMENT_RESTAURANT')
      expect(rain.message).toContain('(rain)')
      expect(rain.message).toContain('17:00')

      const other = supplementNotice('RESTAURANT', {
        weather: EnumHarshWeather.OTHER,
        percent: 20,
        endsAt: END,
      })
      expect(other.code).toBe('WEATHER_SUPPLEMENT_RESTAURANT_OTHER')
      expect(other.message).not.toContain('(')
      expect(other.message).toContain('17:00')

      const otherOpen = supplementNotice('RESTAURANT', {
        weather: EnumHarshWeather.OTHER,
        percent: 20,
        endsAt: null,
      })
      expect(otherOpen.code).toBe('WEATHER_SUPPLEMENT_RESTAURANT_OTHER_OPEN')
      expect(otherOpen.message).toBe('Harsh weather supplement is on.')
    })
  })

  describe('weatherSupplementAddedEvent (AC-14)', () => {
    test('builds SYSTEM event with percent, amount, currency and weather', () => {
      const event = weatherSupplementAddedEvent('del-1', {
        percent: 20,
        amount: 100,
        currency: 'EUR',
        weather: EnumHarshWeather.RAIN,
      })

      expect(event).toMatchObject({
        deliveryId: 'del-1',
        type: EnumDeliveryEventType.WEATHER_SUPPLEMENT_ADDED,
        actor: EnumEventActor.SYSTEM,
        source: EnumDeliveryEventSource.OPENCOURIER,
        messageCode: 'WEATHER_SUPPLEMENT_ADDED',
        messageParams: { percent: 20, amount: 100, currency: 'EUR', weather: EnumHarshWeather.RAIN },
        message: 'Harsh weather supplement: 20%, €1.00 (rain)',
      })
    })

    test('omits weather bracket when weather is OTHER', () => {
      const event = weatherSupplementAddedEvent('del-2', {
        percent: 15,
        amount: 58,
        currency: 'EUR',
        weather: EnumHarshWeather.OTHER,
      })

      expect(event.messageCode).toBe('WEATHER_SUPPLEMENT_ADDED_OTHER')
      expect(event.messageParams).toEqual({ percent: 15, amount: 58, currency: 'EUR' })
      expect(event.message).toBe('Harsh weather supplement: 15%, €0.58')
    })
  })

  describe('binding value 5 guard (AC-2): nothing but an admin request can switch it on', () => {
    const SRC_ROOT = path.resolve(__dirname, '../..')

    function sourceFiles(dir = SRC_ROOT): string[] {
      return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) return full === path.join(SRC_ROOT, 'db-seeds') ? [] : sourceFiles(full)
        return /\.ts$/.test(entry.name) && !entry.name.endsWith('.spec.ts') ? [full] : []
      })
    }

    const rel = (file: string) => path.relative(SRC_ROOT, file).split(path.sep).join('/')

    test('only WeatherSupplementRepository.switchOn creates a WeatherSupplement row', () => {
      const creators: string[] = []

      for (const file of sourceFiles()) {
        const text = fs.readFileSync(file, 'utf8')
        const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2020, true)

        const visit = (node: ts.Node) => {
          // Matches `*.weatherSupplement.create(...)` or `*.weatherSupplement.createMany(...)` or `upsert(...)`
          if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            const method = node.expression.name.text
            const target = node.expression.expression
            if (
              ['create', 'createMany', 'upsert'].includes(method) &&
              ts.isPropertyAccessExpression(target) &&
              target.name.text === 'weatherSupplement'
            ) {
              creators.push(rel(file))
            }
          }
          // Also catch any raw SQL INSERT into WeatherSupplement.
          if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isStringLiteral(node)) {
            if (/insert\s+into\s+"?WeatherSupplement"?\b/i.test(node.text)) {
              creators.push(`${rel(file)}(raw-sql)`)
            }
          }
          ts.forEachChild(node, visit)
        }
        visit(sf)
      }

      expect(creators).toEqual(['persistence/repositories/weather-supplement.repository.ts'])
    })

    test('only WeatherSupplementService and the admin controller call switchOn', () => {
      const callers: string[] = []

      for (const file of sourceFiles()) {
        const text = fs.readFileSync(file, 'utf8')
        const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2020, true)

        const visit = (node: ts.Node) => {
          if (
            ts.isCallExpression(node) &&
            ts.isPropertyAccessExpression(node.expression) &&
            node.expression.name.text === 'switchOn'
          ) {
            callers.push(rel(file))
          }
          ts.forEachChild(node, visit)
        }
        visit(sf)
      }

      expect(callers.sort()).toEqual([
        'rest-api/weather-supplement/admin/weather-supplement.admin.rest-api.controller.ts',
        'services/weather-supplement/weather-supplement.service.ts',
      ])
    })
  })
})
