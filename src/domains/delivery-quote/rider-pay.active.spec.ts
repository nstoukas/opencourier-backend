import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'
import { EnumCancelledBy, EnumQuoteSource } from '@prisma/types'
import {
  cancellationLeftOutSupplement,
  cancellationPayBase,
  normalPayOf,
  payWithoutSupplement,
  riderPayOf,
  supplementOfOrder,
  weatherCentsOf,
  weatherFeeFor,
} from './rider-pay'

// Spec 0112: the single source of truth for adding up a quote's parts, rounding the supplement, and deciding when
// cancellation or co-op payouts include or exclude the harsh weather supplement.

describe('rider-pay helpers (spec 0112, AC-9, AC-11, AC-13)', () => {
  describe('normalPayOf, weatherFeeFor and riderPayOf', () => {
    test('worked example: 200 + 283 at 20% gives supplement 97 and rider pay 580', () => {
      const fees = { baseFee: 200, distanceFee: 283 }
      const weatherFee = weatherFeeFor(fees, 20)

      expect(normalPayOf(fees)).toBe(483)
      expect(weatherFee).toBe(97)
      expect(riderPayOf({ ...fees, weatherFee })).toBe(580)
    })

    test('spec worked example: 200 + 300 at 20% gives supplement 100 and rider pay 600', () => {
      const fees = { baseFee: 200, distanceFee: 300 }
      const weatherFee = weatherFeeFor(fees, 20)

      expect(normalPayOf(fees)).toBe(500)
      expect(weatherFee).toBe(100)
      expect(riderPayOf({ ...fees, weatherFee })).toBe(600)
    })

    test.each([
      ['385 at 15% = 57.75 -> 58', { baseFee: 200, distanceFee: 185 }, 15, 58],
      ['350 at 15% = 52.50 -> 53 (half cent rounds up)', { baseFee: 200, distanceFee: 150 }, 15, 53],
      ['tiny order 10 cents at 1% = 0.1 -> 0', { baseFee: 10, distanceFee: 0 }, 1, 0],
      ['0% always gives 0', { baseFee: 200, distanceFee: 283 }, 0, 0],
      ['negative percent gives 0', { baseFee: 200, distanceFee: 283 }, -10, 0],
    ])('rounding to whole cents: %s', (_label, fees, percent, expected) => {
      expect(weatherFeeFor(fees, percent)).toBe(expected)
    })
  })

  describe('cancellationPayBase (AC-11)', () => {
    const partnerOrder = (cancelledBy: EnumCancelledBy | null, partnerId: string | null = 'partner-1') => ({
      cancelledBy,
      partnerId,
      totalCompensation: 600,
    })

    test('restaurant cancels a normal order -> includes the supplement (600)', () => {
      expect(
        cancellationPayBase(partnerOrder(EnumCancelledBy.RESTAURANT), {
          weatherFee: 100,
          source: EnumQuoteSource.PARTNER,
        })
      ).toBe(600)
    })

    test.each([EnumCancelledBy.CUSTOMER, EnumCancelledBy.COOP, null])(
      '%s cancels a normal order -> normal pay only (500)',
      (cancelledBy) => {
        expect(
          cancellationPayBase(partnerOrder(cancelledBy), {
            weatherFee: 100,
            source: EnumQuoteSource.PARTNER,
          })
        ).toBe(500)
      }
    )

    test('an order with no restaurant (partnerId null) -> normal pay even if cancelledBy RESTAURANT or SPLIT', () => {
      expect(
        cancellationPayBase(partnerOrder(EnumCancelledBy.RESTAURANT, null), {
          weatherFee: 100,
          source: EnumQuoteSource.PARTNER,
        })
      ).toBe(500)
      expect(
        cancellationPayBase(partnerOrder(EnumCancelledBy.COOP, null), {
          weatherFee: 100,
          source: EnumQuoteSource.SPLIT,
        })
      ).toBe(500)
    })

    test.each([EnumCancelledBy.RESTAURANT, EnumCancelledBy.CUSTOMER, EnumCancelledBy.COOP])(
      'a SPLIT leg with a restaurant pays with the supplement when cancelled by %s (600)',
      (cancelledBy) => {
        expect(
          cancellationPayBase(partnerOrder(cancelledBy), {
            weatherFee: 100,
            source: EnumQuoteSource.SPLIT,
          })
        ).toBe(600)
      }
    )
  })

  describe('payWithoutSupplement and supplementOfOrder', () => {
    test('subtracts weatherFee, never drops below 0, and keeps null as null', () => {
      expect(payWithoutSupplement(580, 97)).toBe(483)
      expect(payWithoutSupplement(50, 100)).toBe(0)
      expect(payWithoutSupplement(null, 97)).toBeNull()
    })

    test('supplementOfOrder reads weatherFee and source and throws if quote lookup fails', async () => {
      const repo = {
        findByIdOrThrow: jest.fn().mockResolvedValue({ weatherFee: 97, source: EnumQuoteSource.SPLIT }),
      } as any

      await expect(supplementOfOrder(repo, 'quote-1')).resolves.toEqual({
        weatherFee: 97,
        source: EnumQuoteSource.SPLIT,
      })

      repo.findByIdOrThrow.mockRejectedValueOnce(new Error('DB down'))
      await expect(supplementOfOrder(repo, 'quote-missing')).rejects.toThrow('DB down')
    })
  })

  describe('weatherCentsOf and cancellationLeftOutSupplement (row 419, spec 0112 AC-16)', () => {
    test('weatherCentsOf reads a numeric weatherCents and reads missing, null or non-object messageParams as 0', () => {
      expect(weatherCentsOf({ messageParams: { amount: 600, weatherCents: 100 } })).toBe(100)
      expect(weatherCentsOf({ messageParams: { amount: 500, weatherCents: 0 } })).toBe(0)
      expect(weatherCentsOf({ messageParams: { amount: 500 } })).toBe(0)
      expect(weatherCentsOf({ messageParams: null })).toBe(0)
      expect(weatherCentsOf({ messageParams: undefined })).toBe(0)
      expect(weatherCentsOf({ messageParams: 'not-an-object' })).toBe(0)
      expect(weatherCentsOf({ messageParams: 100 })).toBe(0)
      expect(weatherCentsOf({ messageParams: true })).toBe(0)
      expect(weatherCentsOf({ messageParams: [100] })).toBe(0)
      expect(weatherCentsOf({ messageParams: { weatherCents: '100' } })).toBe(0)
      expect(weatherCentsOf({ messageParams: { weatherCents: null } })).toBe(0)
    })

    test('cancellationLeftOutSupplement is true when paid > 0, weatherFee > 0, and a pay record exists showing 0 supplement', () => {
      expect(cancellationLeftOutSupplement(500, 100, [{ messageParams: { amount: 500, weatherCents: 0 } }])).toBe(true)
      expect(cancellationLeftOutSupplement(500, 100, [{ messageParams: { amount: 500 } }])).toBe(true)
      expect(
        cancellationLeftOutSupplement(500, 100, [
          { messageParams: { weatherCents: 0 } },
          { messageParams: { amount: 500 } },
        ])
      ).toBe(true)
    })

    test.each([
      ['null', null],
      ['undefined', undefined],
      ['a string', 'raw'],
      ['a number', 100],
      ['a boolean', true],
      ['an array', [100]],
    ])('cancellationLeftOutSupplement reads messageParams %s as 0 supplement', (_label, messageParams) => {
      expect(cancellationLeftOutSupplement(500, 100, [{ messageParams }])).toBe(true)
    })

    test('cancellationLeftOutSupplement is false when amount is 0 or negative', () => {
      expect(cancellationLeftOutSupplement(0, 100, [{ messageParams: { weatherCents: 0 } }])).toBe(false)
      expect(cancellationLeftOutSupplement(-10, 100, [{ messageParams: { weatherCents: 0 } }])).toBe(false)
    })

    test('cancellationLeftOutSupplement is false when weatherFee is 0 or negative', () => {
      expect(cancellationLeftOutSupplement(500, 0, [{ messageParams: { weatherCents: 0 } }])).toBe(false)
      expect(cancellationLeftOutSupplement(500, -50, [{ messageParams: { weatherCents: 0 } }])).toBe(false)
    })

    test('cancellationLeftOutSupplement is false when no pay record exists yet', () => {
      expect(cancellationLeftOutSupplement(500, 100, [])).toBe(false)
    })

    test('cancellationLeftOutSupplement is false when any pay record shows weatherCents above 0', () => {
      expect(cancellationLeftOutSupplement(600, 100, [{ messageParams: { amount: 600, weatherCents: 100 } }])).toBe(
        false
      )
      expect(
        cancellationLeftOutSupplement(600, 100, [
          { messageParams: { weatherCents: 0 } },
          { messageParams: { weatherCents: 1 } },
        ])
      ).toBe(false)
    })
  })

  describe('invariant guard: only rider-pay.ts adds baseFee and distanceFee directly', () => {
    const SRC_ROOT = path.resolve(__dirname, '../..')

    // Walks every non-test, non-seed TypeScript file under src/.
    function sourceFiles(dir = SRC_ROOT): string[] {
      return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) return full === path.join(SRC_ROOT, 'db-seeds') ? [] : sourceFiles(full)
        return /\.ts$/.test(entry.name) && !entry.name.endsWith('.spec.ts') ? [full] : []
      })
    }

    // Extracts the property or identifier name on one side of a `+` expression (e.g. `quote.baseFee` -> `'baseFee'`).
    function leafName(node: ts.Expression): string | null {
      if (ts.isIdentifier(node)) return node.text
      if (ts.isPropertyAccessExpression(node)) return node.name.text
      if (ts.isParenthesizedExpression(node)) return leafName(node.expression)
      return null
    }

    test('no source file outside rider-pay.ts adds baseFee and distanceFee directly', () => {
      const allowed = path.resolve(__dirname, 'rider-pay.ts')
      const offenders: string[] = []

      for (const file of sourceFiles()) {
        if (path.resolve(file) === allowed) continue
        const text = fs.readFileSync(file, 'utf8')
        const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2020, true)

        const visit = (node: ts.Node) => {
          if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
            const left = leafName(node.left)
            const right = leafName(node.right)
            const pair = new Set([left, right])
            if (pair.has('baseFee') && pair.has('distanceFee')) {
              const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1
              offenders.push(`${path.relative(SRC_ROOT, file)}:${line}`)
            }
          }
          ts.forEachChild(node, visit)
        }
        visit(sf)
      }

      expect(offenders).toEqual([])
    })
  })
})
