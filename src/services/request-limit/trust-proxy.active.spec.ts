import { trustProxySetting } from './trust-proxy'

describe('trustProxySetting (Spec 0065 AC-4)', () => {
  test('defaults to "loopback" when TRUST_PROXY is undefined', () => {
    expect(trustProxySetting(undefined)).toBe('loopback')
  })

  test('defaults to "loopback" when TRUST_PROXY is empty or whitespace only', () => {
    expect(trustProxySetting('')).toBe('loopback')
    expect(trustProxySetting('   ')).toBe('loopback')
  })

  test('converts whole-number strings into numeric hop counts', () => {
    expect(trustProxySetting('2')).toBe(2)
    expect(trustProxySetting('0')).toBe(0)
    expect(trustProxySetting(' 1 ')).toBe(1)
  })

  test('refuses "true" in any case so forged X-Forwarded-For headers are never blindly trusted', () => {
    expect(() => trustProxySetting('true')).toThrow(/TRUST_PROXY=true/)
    expect(() => trustProxySetting('TRUE')).toThrow(/TRUST_PROXY=true/)
    expect(() => trustProxySetting('True')).toThrow(/TRUST_PROXY=true/)
    expect(() => trustProxySetting('  TrUe  ')).toThrow(/TRUST_PROXY=true/)
  })

  test('passes a list of hops or subnets through trimmed', () => {
    expect(trustProxySetting('loopback, 10.0.0.5')).toBe('loopback, 10.0.0.5')
    expect(trustProxySetting('  10.0.0.0/8  ')).toBe('10.0.0.0/8')
    expect(trustProxySetting('loopback, linklocal, uniquelocal')).toBe('loopback, linklocal, uniquelocal')
  })
})
