import { BadRequestException, ValidationPipe } from '@nestjs/common'
import { EnumCancelledBy, EnumDeliveryEventType } from '@prisma/types'
import { DeliverySubmitEventAdminInput } from './delivery-submit-event.admin.input'

// Row 253: verifies DeliverySubmitEventAdminInput through Nest's global ValidationPipe
// configured as in src/main.ts (implicit conversion on).
describe('DeliverySubmitEventAdminInput through ValidationPipe (Row 253)', () => {
  const pipe = new ValidationPipe({
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  })

  // Runs the same transform + class-validator checks that Nest runs on every HTTP request body.
  const transform = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: DeliverySubmitEventAdminInput })

  const validCancelBody = {
    deliveryId: 'del-253',
    eventType: EnumDeliveryEventType.CANCELED,
    cancelledBy: EnumCancelledBy.COOP,
  }

  describe('reason happy path and trimming', () => {
    test('accepts CANCELED when reason is omitted', async () => {
      const result = (await transform(validCancelBody)) as DeliverySubmitEventAdminInput

      expect(result).toBeInstanceOf(DeliverySubmitEventAdminInput)
      expect(result.deliveryId).toBe('del-253')
      expect(result.eventType).toBe(EnumDeliveryEventType.CANCELED)
      expect(result.reason).toBeUndefined()
    })

    test('converts explicit null reason to undefined', async () => {
      const result = (await transform({
        ...validCancelBody,
        reason: null,
      })) as DeliverySubmitEventAdminInput

      expect(result.reason).toBeUndefined()
    })

    test('trims leading and trailing whitespace from reason', async () => {
      const result = (await transform({
        ...validCancelBody,
        reason: '   Customer asked by phone  \n\t',
      })) as DeliverySubmitEventAdminInput

      expect(result.reason).toBe('Customer asked by phone')
    })

    test('trims a whitespace-only reason to empty string so domain service treats it as no reason', async () => {
      const result = (await transform({
        ...validCancelBody,
        reason: '   \t\n ',
      })) as DeliverySubmitEventAdminInput

      expect(result.reason).toBe('')
    })

    test('accepts a reason of exactly 300 characters after trimming outer whitespace', async () => {
      const exactly300 = 'a'.repeat(300)
      const result = (await transform({
        ...validCancelBody,
        reason: `  ${exactly300}  `,
      })) as DeliverySubmitEventAdminInput

      expect(result.reason).toBe(exactly300)
      expect(result.reason).toHaveLength(300)
    })

    test('accepts Greek text and a valid emoji surrogate pair', async () => {
      const result = (await transform({
        ...validCancelBody,
        reason: 'Ακύρωση μετά από τηλεφώνημα ☎️',
      })) as DeliverySubmitEventAdminInput

      expect(result.reason).toBe('Ακύρωση μετά από τηλεφώνημα ☎️')
    })
  })

  describe('reason validation failures', () => {
    test('refuses a reason of 301 characters with 400 BadRequestException', async () => {
      await expect(
        transform({
          ...validCancelBody,
          reason: 'x'.repeat(301),
        })
      ).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each([
      ['NUL character', 'customer cancelled\u0000early'],
      ['lone high surrogate', 'broken emoji \uD83D'],
      ['lone low surrogate', 'broken emoji \uDE00'],
    ])('refuses a reason holding %s with 400 BadRequestException', async (_label, reason) => {
      await expect(transform({ ...validCancelBody, reason })).rejects.toBeInstanceOf(BadRequestException)
    })

    test.each([123, true, false, ['customer called'], { text: 'customer called' }])(
      'refuses non-string reason %j with 400 BadRequestException even with implicit conversion on',
      async (reason) => {
        await expect(transform({ ...validCancelBody, reason })).rejects.toBeInstanceOf(BadRequestException)
      }
    )
  })
})
