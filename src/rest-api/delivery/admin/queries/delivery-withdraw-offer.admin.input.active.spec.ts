import { BadRequestException, ValidationPipe } from '@nestjs/common'
import { DeliveryWithdrawOfferAdminInput } from './delivery-withdraw-offer.admin.input'

// Spec 0058 (AC-1, AC-6): verifies the withdraw-offer DTO through Nest's global ValidationPipe
// configured exactly as in src/main.ts (implicit conversion on).
describe('DeliveryWithdrawOfferAdminInput through ValidationPipe (Spec 0058)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  })

  // Runs the same transform + class-validator check that Nest runs on every HTTP request body.
  const transform = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: DeliveryWithdrawOfferAdminInput })

  const validBody = {
    courierId: 'courier-42',
    offeredAt: '2026-12-01T18:30:00.000Z',
  }

  describe('happy path', () => {
    test('accepts a valid courierId and ISO offeredAt with reason omitted', async () => {
      const result = (await transform(validBody)) as DeliveryWithdrawOfferAdminInput

      expect(result).toBeInstanceOf(DeliveryWithdrawOfferAdminInput)
      expect(result.courierId).toBe('courier-42')
      expect(result.offeredAt).toBe('2026-12-01T18:30:00.000Z')
      expect(result.reason).toBeUndefined()
    })

    test('accepts an explicit null offeredAt for an old untimed offer (AC-6)', async () => {
      const result = (await transform({
        courierId: 'courier-42',
        offeredAt: null,
      })) as DeliveryWithdrawOfferAdminInput

      expect(result.courierId).toBe('courier-42')
      expect(result.offeredAt).toBeNull()
    })

    test.each([
      '2026-12-01T18:30:00Z',
      '2026-12-01T18:30:00.123Z',
      '2026-12-01T20:30:00+02:00',
      '2026-12-01T13:30:00-05:00',
      '2026-12-01T20:30:00+0200',
      '2026-12-01T18:30Z',
    ])('accepts ISO 8601 offeredAt with Z or timezone offset: %s', async (offeredAt) => {
      const result = (await transform({
        ...validBody,
        offeredAt,
      })) as DeliveryWithdrawOfferAdminInput

      expect(result.offeredAt).toBe(offeredAt)
    })

    test('trims leading and trailing whitespace from reason', async () => {
      const result = (await transform({
        ...validBody,
        reason: '   Phone died on shift  \n',
      })) as DeliveryWithdrawOfferAdminInput

      expect(result.reason).toBe('Phone died on shift')
    })

    test('accepts null reason and converts it to undefined', async () => {
      const result = (await transform({
        ...validBody,
        reason: null,
      })) as DeliveryWithdrawOfferAdminInput

      expect(result.reason).toBeUndefined()
    })

    test('trims a whitespace-only reason to an empty string (treated as no reason by domain service)', async () => {
      const result = (await transform({
        ...validBody,
        reason: '   \t\n ',
      })) as DeliveryWithdrawOfferAdminInput

      expect(result.reason).toBe('')
    })

    test('accepts a reason of exactly 300 characters (including after trim)', async () => {
      const exactly300 = 'a'.repeat(300)
      const result = (await transform({
        ...validBody,
        reason: `  ${exactly300}  `,
      })) as DeliveryWithdrawOfferAdminInput

      expect(result.reason).toBe(exactly300)
      expect(result.reason).toHaveLength(300)
    })

    test('accepts a reason containing a valid emoji surrogate pair', async () => {
      const result = (await transform({
        ...validBody,
        reason: 'battery empty 🔋',
      })) as DeliveryWithdrawOfferAdminInput

      expect(result.reason).toBe('battery empty 🔋')
    })
  })

  describe('courierId validation', () => {
    test('refuses missing courierId with 400 BadRequestException', async () => {
      await expect(transform({ offeredAt: validBody.offeredAt })).rejects.toBeInstanceOf(BadRequestException)
    })

    test('refuses empty courierId with 400', async () => {
      await expect(transform({ ...validBody, courierId: '' })).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each([123, true, false, null, ['courier-42'], { id: 'courier-42' }])(
      'refuses non-string courierId %j with 400 (@RefuseIfNotSentAsString)',
      async (courierId) => {
        await expect(transform({ ...validBody, courierId })).rejects.toBeInstanceOf(BadRequestException)
      }
    )
  })

  describe('offeredAt validation', () => {
    test('refuses missing offeredAt (undefined) with 400 (must be an ISO time or explicit null)', async () => {
      await expect(transform({ courierId: validBody.courierId })).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each([
      '',
      '   ',
      'not-a-date',
      '2026-02-30T12:00:00Z',
      '2026-13-01T12:00:00Z',
      '2026-12-01',
      '2026-12-01T18:30:00',
      '2026-12-01T18:30:00.000',
      '20261201T183000Z',
      '2026-335T18:30:00Z',
      '2026-W49-2T18:30:00Z',
      '2026-12-01T18:30:00,5Z',
    ])('refuses malformed or offsetless offeredAt %j with 400', async (offeredAt) => {
      await expect(transform({ ...validBody, offeredAt })).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each([1764613800000, true, false, ['2026-12-01T18:30:00Z'], { iso: '2026-12-01T18:30:00Z' }])(
      'refuses non-string, non-null offeredAt %j with 400',
      async (offeredAt) => {
        await expect(transform({ ...validBody, offeredAt })).rejects.toBeInstanceOf(BadRequestException)
      }
    )
  })

  describe('reason validation', () => {
    test('refuses reason over 300 characters with 400', async () => {
      await expect(
        transform({
          ...validBody,
          reason: 'x'.repeat(301),
        })
      ).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each([
      ['NUL character', 'phone died\u0000on shift'],
      ['lone high surrogate', 'half emoji \uD83D'],
      ['lone low surrogate', 'half emoji \uDE00'],
    ])('refuses reason holding %s with 400', async (_label, reason) => {
      await expect(transform({ ...validBody, reason })).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each([123, true, false, ['phone died'], { text: 'phone died' }])(
      'refuses non-string reason %j with 400',
      async (reason) => {
        await expect(transform({ ...validBody, reason })).rejects.toBeInstanceOf(BadRequestException)
      }
    )
  })
})
