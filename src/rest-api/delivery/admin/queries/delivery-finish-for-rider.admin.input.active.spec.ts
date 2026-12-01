import { BadRequestException, ValidationPipe } from '@nestjs/common'
import { DeliveryFinishForRiderAdminInput } from './delivery-finish-for-rider.admin.input'

// Spec 0055 (AC-4, AC-5, AC-8, decision 182.1): verifies the DTO through Nest's global ValidationPipe
// configured exactly as in src/main.ts (implicit conversion on).
describe('DeliveryFinishForRiderAdminInput through ValidationPipe (Spec 0055, AC-4, AC-5, AC-8)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  })

  // Runs the same transform + class-validator check that Nest runs on every HTTP request body.
  const transform = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: DeliveryFinishForRiderAdminInput })

  const validBody = {
    reason: 'Rider phone died after delivery',
    deliveredAt: '2026-12-01T18:30:00Z',
  }

  describe('happy path', () => {
    test('accepts a valid reason and UTC ISO deliveredAt with setRiderOffline omitted', async () => {
      const result = (await transform(validBody)) as DeliveryFinishForRiderAdminInput

      expect(result).toBeInstanceOf(DeliveryFinishForRiderAdminInput)
      expect(result.reason).toBe('Rider phone died after delivery')
      expect(result.deliveredAt).toBe('2026-12-01T18:30:00Z')
      expect(result.setRiderOffline).toBeUndefined()
    })

    test('trims leading and trailing whitespace from reason', async () => {
      const result = (await transform({
        ...validBody,
        reason: '   Phone battery died at door  \n',
      })) as DeliveryFinishForRiderAdminInput

      expect(result.reason).toBe('Phone battery died at door')
    })

    test('accepts a reason of exactly 500 characters (including after trim)', async () => {
      const exactly500 = 'a'.repeat(500)
      const result = (await transform({
        ...validBody,
        reason: `  ${exactly500}  `,
      })) as DeliveryFinishForRiderAdminInput

      expect(result.reason).toBe(exactly500)
      expect(result.reason).toHaveLength(500)
    })

    test('accepts a reason with a real emoji surrogate pair', async () => {
      const result = (await transform({
        ...validBody,
        reason: 'ok 😀',
      })) as DeliveryFinishForRiderAdminInput

      expect(result.reason).toBe('ok 😀')
    })

    test.each([
      '2026-12-01T18:30:00Z',
      '2026-12-01T18:30:00.123Z',
      '2026-12-01T20:30:00+02:00',
      '2026-12-01T13:30:00-05:00',
      '2026-12-01T20:30:00+0200',
      '2026-12-01T18:30Z',
    ])('accepts ISO 8601 deliveredAt with Z or timezone offset: %s', async (deliveredAt) => {
      const result = (await transform({
        ...validBody,
        deliveredAt,
      })) as DeliveryFinishForRiderAdminInput

      expect(result.deliveredAt).toBe(deliveredAt)
    })

    test.each([true, false])('accepts boolean setRiderOffline: %s', async (setRiderOffline) => {
      const result = (await transform({
        ...validBody,
        setRiderOffline,
      })) as DeliveryFinishForRiderAdminInput

      expect(result.setRiderOffline).toBe(setRiderOffline)
    })
  })

  describe('AC-4: reason validation', () => {
    test('refuses missing reason with 400 BadRequestException', async () => {
      await expect(transform({ deliveredAt: validBody.deliveredAt })).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each(['', '   ', '\t\n  '])('refuses blank or whitespace-only reason %j with 400', async (reason) => {
      await expect(transform({ ...validBody, reason })).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each([123, true, false, null, ['phone died'], { text: 'phone died' }])(
      'refuses non-string reason %j with 400 (@RefuseIfNotSentAsString)',
      async (reason) => {
        await expect(transform({ ...validBody, reason })).rejects.toBeInstanceOf(BadRequestException)
      }
    )

    test('refuses reason over 500 characters with 400', async () => {
      await expect(
        transform({
          ...validBody,
          reason: 'x'.repeat(501),
        })
      ).rejects.toBeInstanceOf(BadRequestException)
    })

    // Decision 182.6: Postgres JSON refuses NUL and lone surrogates (half an emoji); the DTO must reject them with 400.
    test.each([
      ['NUL character', 'phone died\u0000at door'],
      ['lone high surrogate', 'half emoji \uD83D'],
      ['lone low surrogate', 'half emoji \uDE00'],
    ])('refuses reason holding %s with 400', async (_label, reason) => {
      await expect(transform({ ...validBody, reason })).rejects.toBeInstanceOf(BadRequestException)
    })
  })

  describe('AC-5: deliveredAt validation', () => {
    test('refuses missing deliveredAt with 400', async () => {
      await expect(transform({ reason: validBody.reason })).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each([
      '',
      '   ',
      'not-a-date',
      '2026-02-30T12:00:00Z', // Feb 30 does not exist (strict ISO 8601)
      '2026-13-01T12:00:00Z',
    ])('refuses unparseable deliveredAt %j with 400', async (deliveredAt) => {
      await expect(transform({ ...validBody, deliveredAt })).rejects.toBeInstanceOf(BadRequestException)
    })

    // Decision 182.6: class-validator @IsISO8601({ strict: true }) accepts these ISO forms,
    // but JavaScript's new Date() cannot parse them (gives Invalid Date).
    test.each([
      '20261201T183000Z',
      '2026-335T18:30:00Z',
      '2026-W49-2T18:30:00Z',
      '2026-12-01T18:30:00,5Z',
      '2026-12-01T18Z',
    ])('refuses non-extended or unparseable ISO 8601 deliveredAt %j with 400', async (deliveredAt) => {
      await expect(transform({ ...validBody, deliveredAt })).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each([
      '2026-12-01T18:30:00',
      '2026-12-01T18:30:00.000',
      '2026-12-01',
    ])('refuses offsetless deliveredAt %j with 400 (must end with Z or offset)', async (deliveredAt) => {
      await expect(transform({ ...validBody, deliveredAt })).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each([1764613800000, true, null, { iso: '2026-12-01T18:30:00Z' }])(
      'refuses non-string deliveredAt %j with 400 (@RefuseIfNotSentAsString)',
      async (deliveredAt) => {
        await expect(transform({ ...validBody, deliveredAt })).rejects.toBeInstanceOf(BadRequestException)
      }
    )
  })

  describe('AC-8: setRiderOffline validation', () => {
    test.each(['true', 'false', 1, 0, 'yes', [], null])(
      'refuses non-boolean setRiderOffline %j with 400 (@RefuseIfNotSentAsBoolean)',
      async (setRiderOffline) => {
        await expect(transform({ ...validBody, setRiderOffline })).rejects.toBeInstanceOf(BadRequestException)
      }
    )
  })
})
