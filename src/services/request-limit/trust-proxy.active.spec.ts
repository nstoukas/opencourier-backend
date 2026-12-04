import * as fs from 'fs'
import * as path from 'path'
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

  test('passes valid Express trust proxy names and hop lists through trimmed', () => {
    expect(trustProxySetting('loopback')).toBe('loopback')
    expect(trustProxySetting('loopback, 10.0.0.5')).toBe('loopback, 10.0.0.5')
    expect(trustProxySetting('  10.0.0.0/8  ')).toBe('10.0.0.0/8')
    expect(trustProxySetting('loopback, linklocal, uniquelocal')).toBe('loopback, linklocal, uniquelocal')
  })

  test('throws on values Express cannot parse as a trust proxy list', () => {
    // Express validates trust proxy lists when set on an app; bad values must fail immediately here.
    expect(() => trustProxySetting('nonsense')).toThrow()
    expect(() => trustProxySetting('1.5')).toThrow()
    expect(() => trustProxySetting('loopback, true')).toThrow()
    expect(() => trustProxySetting('-1')).toThrow()
    expect(() => trustProxySetting('false')).toThrow()
  })
})

describe('main.ts startup wiring for TRUST_PROXY (Spec 0065 AC-4)', () => {
  const mainSource = fs.readFileSync(path.resolve(__dirname, '../../main.ts'), 'utf8')

  test('validates TRUST_PROXY via trustProxySetting before NestFactory.create and exits with code 1 on throw', () => {
    const mainBodyStart = mainSource.indexOf('async function main()')
    expect(mainBodyStart).toBeGreaterThan(-1)
    const mainBody = mainSource.slice(mainBodyStart)

    const trustProxyCallIndex = mainBody.indexOf('trustProxySetting(')
    const nestCreateIndex = mainBody.indexOf('NestFactory.create')

    expect(trustProxyCallIndex).toBeGreaterThan(-1)
    expect(nestCreateIndex).toBeGreaterThan(-1)
    // Must check TRUST_PROXY before NestFactory.create connects Prisma, Redis, or BullMQ queues.
    expect(trustProxyCallIndex).toBeLessThan(nestCreateIndex)

    // The pre-startup block must wrap trustProxySetting in try/catch and stop the process with exit code 1.
    const beforeNestCreate = mainBody.slice(0, nestCreateIndex)
    expect(beforeNestCreate).toMatch(
      /try\s*\{[\s\S]*?trustProxySetting\s*\(\s*process\.env\.TRUST_PROXY\s*\)[\s\S]*?\}\s*catch\b[\s\S]*?process\.exit\s*\(\s*1\s*\)/
    )

    // After NestFactory.create, the validated value is applied to the Express app.
    const afterNestCreate = mainBody.slice(nestCreateIndex)
    expect(afterNestCreate).toMatch(/app\.set\(\s*'trust proxy'\s*,/)
  })
})
