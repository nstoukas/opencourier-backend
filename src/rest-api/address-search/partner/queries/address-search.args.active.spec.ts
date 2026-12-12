import { plainToInstance } from 'class-transformer'
import { validate } from 'class-validator'
import { AddressSearchArgs } from './address-search.args'

describe('AddressSearchArgs validation (Spec 0073, AC-2)', () => {
  // Matches the global ValidationPipe in main.ts (transform: true, enableImplicitConversion: true).
  const parseAndValidate = async (raw: Record<string, unknown>) => {
    const instance = plainToInstance(AddressSearchArgs, raw, { enableImplicitConversion: true })
    const errors = await validate(instance)
    return { instance, errors }
  }

  describe('valid inputs', () => {
    test('accepts q with no limit', async () => {
      const { instance, errors } = await parseAndValidate({ q: 'Κουμουνδούρου 20' })

      expect(errors).toHaveLength(0)
      expect(instance.q).toBe('Κουμουνδούρου 20')
      expect(instance.limit).toBeUndefined()
    })

    test('accepts q of exactly 200 characters', async () => {
      const exactMax = 'α'.repeat(200)
      const { errors } = await parseAndValidate({ q: exactMax })

      expect(errors).toHaveLength(0)
    })

    test('accepts limit "1" and "10" sent as query string text and converts them to numbers', async () => {
      const one = await parseAndValidate({ q: 'Βόλος', limit: '1' })
      expect(one.errors).toHaveLength(0)
      expect(one.instance.limit).toBe(1)

      const ten = await parseAndValidate({ q: 'Βόλος', limit: '10' })
      expect(ten.errors).toHaveLength(0)
      expect(ten.instance.limit).toBe(10)
    })
  })

  describe('refused inputs', () => {
    test('refuses missing q', async () => {
      const { errors } = await parseAndValidate({})

      expect(errors.some((e) => e.property === 'q')).toBe(true)
    })

    test('refuses empty q', async () => {
      const { errors } = await parseAndValidate({ q: '' })

      expect(errors.some((e) => e.property === 'q')).toBe(true)
    })

    test('refuses blank whitespace-only q', async () => {
      const spaces = await parseAndValidate({ q: '   ' })
      expect(spaces.errors.some((e) => e.property === 'q')).toBe(true)

      const tabsAndNewlines = await parseAndValidate({ q: ' \t\n ' })
      expect(tabsAndNewlines.errors.some((e) => e.property === 'q')).toBe(true)
    })

    test('refuses q of 201 characters', async () => {
      const tooLong = 'a'.repeat(201)
      const { errors } = await parseAndValidate({ q: tooLong })

      expect(errors.some((e) => e.property === 'q')).toBe(true)
    })

    test.each([
      ['text "5"', '5'],
      ['number 5', 5],
      ['text "0"', '0'],
      ['text "20"', '20'],
      ['non-numeric text', 'ten'],
    ])('refuses limit %s (only 1 or 10 allowed)', async (_label, limit) => {
      const { errors } = await parseAndValidate({ q: 'Κουμουνδούρου', limit })

      expect(errors.some((e) => e.property === 'limit')).toBe(true)
    })
  })
})
