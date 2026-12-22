import { BadRequestException, ValidationPipe } from '@nestjs/common'
import { EnumFoodOutcome } from '@prisma/types'
import { DeliveryFoodOutcomeAdminInput } from './delivery-food-outcome.admin.input'

// Spec 0081 (AC-5, AC-7, AC-9): verifies DeliveryFoodOutcomeAdminInput through Nest's global
// ValidationPipe configured exactly as in src/main.ts (transform + implicit conversion on).
describe('DeliveryFoodOutcomeAdminInput through ValidationPipe (Spec 0081, AC-5, AC-7, AC-9)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  })

  // Runs the same transform + class-validator checks that Nest runs on every HTTP request body.
  const transform = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: DeliveryFoodOutcomeAdminInput })

  const validReturned = {
    outcome: EnumFoodOutcome.RETURNED,
    note: 'Rider phone battery died after returning the order',
    happenedAt: '2026-12-01T18:30:00Z',
  }

  const validNotReturned = {
    outcome: EnumFoodOutcome.NOT_RETURNED,
    note: 'Restaurant said to discard the food',
  }

  describe('happy path', () => {
    test('accepts RETURNED with note and UTC ISO happenedAt', async () => {
      const result = (await transform(validReturned)) as DeliveryFoodOutcomeAdminInput

      expect(result).toBeInstanceOf(DeliveryFoodOutcomeAdminInput)
      expect(result.outcome).toBe(EnumFoodOutcome.RETURNED)
      expect(result.note).toBe('Rider phone battery died after returning the order')
      expect(result.happenedAt).toBe('2026-12-01T18:30:00Z')
      expect(result.replaces).toBeUndefined()
    })

    test('accepts NOT_RETURNED with note and no happenedAt', async () => {
      const result = (await transform(validNotReturned)) as DeliveryFoodOutcomeAdminInput

      expect(result).toBeInstanceOf(DeliveryFoodOutcomeAdminInput)
      expect(result.outcome).toBe(EnumFoodOutcome.NOT_RETURNED)
      expect(result.note).toBe('Restaurant said to discard the food')
      expect(result.happenedAt).toBeUndefined()
      expect(result.replaces).toBeUndefined()
    })

    test('accepts correction to RETURNED with replaces: NOT_RETURNED and no happenedAt', async () => {
      const result = (await transform({
        outcome: EnumFoodOutcome.RETURNED,
        note: 'Restaurant confirmed food was brought back',
        replaces: EnumFoodOutcome.NOT_RETURNED,
      })) as DeliveryFoodOutcomeAdminInput

      expect(result.outcome).toBe(EnumFoodOutcome.RETURNED)
      expect(result.replaces).toBe(EnumFoodOutcome.NOT_RETURNED)
      expect(result.happenedAt).toBeUndefined()
    })

    test('trims leading and trailing whitespace from note', async () => {
      const result = (await transform({
        ...validNotReturned,
        note: '   Rider returned it to the counter  \n',
      })) as DeliveryFoodOutcomeAdminInput

      expect(result.note).toBe('Rider returned it to the counter')
    })

    test('accepts a note of exactly 500 characters (after trimming)', async () => {
      const exactly500 = 'a'.repeat(500)
      const result = (await transform({
        ...validNotReturned,
        note: `  ${exactly500}  `,
      })) as DeliveryFoodOutcomeAdminInput

      expect(result.note).toBe(exactly500)
      expect(result.note).toHaveLength(500)
    })

    test('accepts a note holding a real emoji surrogate pair', async () => {
      const result = (await transform({
        ...validNotReturned,
        note: 'Returned ok 👍',
      })) as DeliveryFoodOutcomeAdminInput

      expect(result.note).toBe('Returned ok 👍')
    })

    test.each([
      '2026-12-01T18:30:00Z',
      '2026-12-01T18:30:00.123Z',
      '2026-12-01T20:30:00+02:00',
      '2026-12-01T13:30:00-05:00',
      '2026-12-01T20:30:00+0200',
      '2026-12-01T18:30Z',
    ])('accepts ISO 8601 happenedAt with Z or timezone offset: %s', async (happenedAt) => {
      const result = (await transform({
        ...validReturned,
        happenedAt,
      })) as DeliveryFoodOutcomeAdminInput

      expect(result.happenedAt).toBe(happenedAt)
    })
  })

  describe('AC-9: note validation', () => {
    test('refuses missing note with 400 BadRequestException', async () => {
      await expect(
        transform({ outcome: EnumFoodOutcome.NOT_RETURNED })
      ).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each(['', '   ', '\t\n  '])('refuses blank or whitespace-only note %j with 400', async (note) => {
      await expect(transform({ ...validNotReturned, note })).rejects.toBeInstanceOf(BadRequestException)
    })

    test('refuses a 501-character note with 400', async () => {
      await expect(
        transform({ ...validNotReturned, note: 'x'.repeat(501) })
      ).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each([123, 0, true, false, null, ['text'], { note: 'text' }])(
      'refuses non-string note %j with 400',
      async (note) => {
        await expect(transform({ ...validNotReturned, note })).rejects.toBeInstanceOf(BadRequestException)
      }
    )

    // Postgres JSON refuses NUL bytes and lone UTF-16 surrogates.
    test.each([
      ['null byte', 'returned\u0000to kitchen'],
      ['lone high surrogate', 'half emoji \uD83D'],
      ['lone low surrogate', 'half emoji \uDE00'],
    ])('refuses note holding %s with 400', async (_label, note) => {
      await expect(transform({ ...validNotReturned, note })).rejects.toBeInstanceOf(BadRequestException)
    })
  })

  describe('AC-5 & AC-9: happenedAt validation', () => {
    test.each([
      '2026-12-01T18:30:00',
      '2026-12-01T18:30:00.000',
      '2026-12-01',
    ])('refuses happenedAt without a timezone %j with 400', async (happenedAt) => {
      await expect(transform({ ...validReturned, happenedAt })).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each([
      '',
      '   ',
      'not-a-date',
      '2026-02-30T12:00:00Z',
      '20261201T183000Z',
      '2026-W49-2T18:30:00Z',
      '2026-12-01T18:30:00,5Z',
    ])('refuses invalid or non-extended ISO happenedAt %j with 400', async (happenedAt) => {
      await expect(transform({ ...validReturned, happenedAt })).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each([1764613800000, 0, true, false, null, { iso: '2026-12-01T18:30:00Z' }])(
      'refuses happenedAt sent as non-string or null (%j) with 400',
      async (happenedAt) => {
        await expect(transform({ ...validReturned, happenedAt })).rejects.toBeInstanceOf(BadRequestException)
      }
    )
  })

  describe('outcome and replaces validation', () => {
    test('refuses missing outcome with 400', async () => {
      await expect(transform({ note: 'No outcome' })).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each(['INVALID', ''])('refuses invalid outcome %j with 400', async (outcome) => {
      await expect(transform({ ...validNotReturned, outcome })).rejects.toBeInstanceOf(BadRequestException)
    })

    // 2-tuples so Jest does not unpack an array value like ['RETURNED'] as separate arguments.
    // Asserts @RefuseIfNotSentAsString() rejects non-string JSON values up front with 400.
    test.each([
      ['string array ["RETURNED"]', ['RETURNED']],
      ['string array ["NOT_RETURNED"]', ['NOT_RETURNED']],
      ['number', 123],
      ['null', null],
      ['boolean', true],
    ])('refuses non-string outcome (%s) with 400', async (_label, outcome) => {
      const call = transform({ ...validNotReturned, outcome })
      await expect(call).rejects.toBeInstanceOf(BadRequestException)
      await expect(call).rejects.toThrow('outcome must be sent as text')
    })

    test.each([EnumFoodOutcome.RETURNED, 'OTHER', '', 123, null, true])(
      'refuses invalid replaces value %j with 400',
      async (replaces) => {
        await expect(transform({ ...validNotReturned, replaces })).rejects.toBeInstanceOf(BadRequestException)
      }
    )
  })
})
