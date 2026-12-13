import {
  CUSTOMER_NAME_LENGTH_SENTENCE,
  CUSTOMER_NAME_MAX,
  isCustomerNameTooLong,
} from './customer-name'

// Row 249: the customer name is capped at 100 characters so long names are refused cleanly
// instead of failing at the VarChar(255) database write with a bare 500.
describe('customer-name (Row 249)', () => {
  it('sets the limit to 100 characters and exports the refusal sentence', () => {
    expect(CUSTOMER_NAME_MAX).toBe(100)
    expect(CUSTOMER_NAME_LENGTH_SENTENCE).toBe('Write the customer name in 100 characters or fewer.')
  })

  it('returns false for names within the limit, including exactly 100 characters', () => {
    expect(isCustomerNameTooLong('')).toBe(false)
    expect(isCustomerNameTooLong('Nikos Dimas')).toBe(false)
    expect(isCustomerNameTooLong('a'.repeat(99))).toBe(false)
    expect(isCustomerNameTooLong('a'.repeat(100))).toBe(false)
    expect(isCustomerNameTooLong('α'.repeat(100))).toBe(false)
  })

  it('returns true for names over 100 characters', () => {
    expect(isCustomerNameTooLong('a'.repeat(101))).toBe(true)
    expect(isCustomerNameTooLong('α'.repeat(101))).toBe(true)
    // 256 characters previously hit Postgres VarChar(255) as a 500.
    expect(isCustomerNameTooLong('a'.repeat(256))).toBe(true)
  })

  it('counts raw length as sent (100 characters plus a trailing space is 101 and too long)', () => {
    expect(isCustomerNameTooLong(`${'a'.repeat(100)} `)).toBe(true)
  })

  it('returns false for null and undefined instead of throwing', () => {
    expect(isCustomerNameTooLong(null)).toBe(false)
    expect(isCustomerNameTooLong(undefined)).toBe(false)
  })
})
