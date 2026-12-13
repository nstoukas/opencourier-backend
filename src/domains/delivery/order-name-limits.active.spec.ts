import {
  DROPOFF_BUSINESS_NAME_LENGTH_SENTENCE,
  orderNameLengthRefusal,
  PICKUP_BUSINESS_NAME_LENGTH_SENTENCE,
  PICKUP_NAME_LENGTH_SENTENCE,
} from './order-name-limits'

// Row 249 rulings: the other three VarChar(255) name columns on partner create
// (pickupName, pickupBusinessName, dropoffBusinessName) share the 100-character limit.
describe('orderNameLengthRefusal (Row 249 rulings)', () => {
  it('exports the expected English refusal sentence for each extra name field', () => {
    expect(PICKUP_NAME_LENGTH_SENTENCE).toBe('Write the pickup contact name in 100 characters or fewer.')
    expect(PICKUP_BUSINESS_NAME_LENGTH_SENTENCE).toBe('Write the pickup business name in 100 characters or fewer.')
    expect(DROPOFF_BUSINESS_NAME_LENGTH_SENTENCE).toBe("Write the customer's business name in 100 characters or fewer.")
  })

  it('returns null when all three names fit, including exactly 100 characters each', () => {
    expect(
      orderNameLengthRefusal({
        pickupName: 'a'.repeat(100),
        pickupBusinessName: 'b'.repeat(100),
        dropoffBusinessName: 'c'.repeat(100),
      })
    ).toBeNull()

    expect(
      orderNameLengthRefusal({
        pickupName: 'α'.repeat(100),
        pickupBusinessName: 'β'.repeat(100),
        dropoffBusinessName: 'γ'.repeat(100),
      })
    ).toBeNull()
  })

  it('returns null when names are empty, null, or undefined', () => {
    expect(orderNameLengthRefusal({})).toBeNull()
    expect(
      orderNameLengthRefusal({
        pickupName: null,
        pickupBusinessName: null,
        dropoffBusinessName: null,
      })
    ).toBeNull()
    expect(
      orderNameLengthRefusal({
        pickupName: undefined,
        pickupBusinessName: '',
        dropoffBusinessName: undefined,
      })
    ).toBeNull()
  })

  it('returns PICKUP_NAME_LENGTH_SENTENCE when pickupName is over 100 characters', () => {
    expect(
      orderNameLengthRefusal({
        pickupName: 'a'.repeat(101),
        pickupBusinessName: 'a'.repeat(100),
        dropoffBusinessName: 'a'.repeat(100),
      })
    ).toBe(PICKUP_NAME_LENGTH_SENTENCE)

    expect(orderNameLengthRefusal({ pickupName: 'α'.repeat(101) })).toBe(PICKUP_NAME_LENGTH_SENTENCE)
    expect(orderNameLengthRefusal({ pickupName: `${'a'.repeat(100)} ` })).toBe(PICKUP_NAME_LENGTH_SENTENCE)
  })

  it('returns PICKUP_BUSINESS_NAME_LENGTH_SENTENCE when pickupBusinessName is over 100 characters', () => {
    expect(
      orderNameLengthRefusal({
        pickupName: 'a'.repeat(100),
        pickupBusinessName: 'b'.repeat(101),
        dropoffBusinessName: 'c'.repeat(100),
      })
    ).toBe(PICKUP_BUSINESS_NAME_LENGTH_SENTENCE)

    expect(orderNameLengthRefusal({ pickupBusinessName: 'β'.repeat(101) })).toBe(PICKUP_BUSINESS_NAME_LENGTH_SENTENCE)
    expect(orderNameLengthRefusal({ pickupBusinessName: `${'b'.repeat(100)} ` })).toBe(
      PICKUP_BUSINESS_NAME_LENGTH_SENTENCE
    )
  })

  it('returns DROPOFF_BUSINESS_NAME_LENGTH_SENTENCE when dropoffBusinessName is over 100 characters', () => {
    expect(
      orderNameLengthRefusal({
        pickupName: 'a'.repeat(100),
        pickupBusinessName: 'b'.repeat(100),
        dropoffBusinessName: 'c'.repeat(101),
      })
    ).toBe(DROPOFF_BUSINESS_NAME_LENGTH_SENTENCE)

    expect(orderNameLengthRefusal({ dropoffBusinessName: 'γ'.repeat(101) })).toBe(DROPOFF_BUSINESS_NAME_LENGTH_SENTENCE)
    expect(orderNameLengthRefusal({ dropoffBusinessName: `${'c'.repeat(100)} ` })).toBe(
      DROPOFF_BUSINESS_NAME_LENGTH_SENTENCE
    )
  })

  it('checks pickupName first, then pickupBusinessName, then dropoffBusinessName when more than one is too long', () => {
    expect(
      orderNameLengthRefusal({
        pickupName: 'a'.repeat(101),
        pickupBusinessName: 'b'.repeat(101),
        dropoffBusinessName: 'c'.repeat(101),
      })
    ).toBe(PICKUP_NAME_LENGTH_SENTENCE)

    expect(
      orderNameLengthRefusal({
        pickupName: 'a'.repeat(100),
        pickupBusinessName: 'b'.repeat(101),
        dropoffBusinessName: 'c'.repeat(101),
      })
    ).toBe(PICKUP_BUSINESS_NAME_LENGTH_SENTENCE)
  })
})
