import { createHash, createHmac } from 'crypto'
import { ADMIN_CODE_PATTERN, adminCode, formerRiderName } from './cleaned-copy'
import { policyCodesToReplace } from './kept-settings'
import { knownCustomers, textCode } from './kept-text'
import { CodeKind, newSecret, secretCode } from './secret-code'

// Spec 0116 (row 425): a random 32-byte secret mixed into Ref, POLICY_ and Admin codes via HMAC-SHA256,
// while Former rider codes stay on the plain SHA-256 of the rider's id.

const SECRET_A = Buffer.from('01'.repeat(32), 'hex')
const SECRET_B = Buffer.from('fe'.repeat(32), 'hex')

// Independent reference computation using Node's crypto directly (never calling the function under test).
function expectedHmacHex8(kind: CodeKind, value: string, secret: Buffer): string {
  return createHmac('sha256', secret).update(`${kind}:${value}`, 'utf8').digest('hex').slice(0, 8)
}

function plainSha256Hex8(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 8)
}

describe('secret-code (spec 0116, AC-1, AC-2, AC-4, AC-9)', () => {
  describe('newSecret', () => {
    test('returns a 32-byte random Buffer, different on each call (AC-1, AC-2)', () => {
      const first = newSecret()
      const second = newSecret()

      expect(Buffer.isBuffer(first)).toBe(true)
      expect(Buffer.isBuffer(second)).toBe(true)
      expect(first.length).toBe(32)
      expect(second.length).toBe(32)
      expect(first.equals(second)).toBe(false)
    })
  })

  describe('secretCode', () => {
    test.each<CodeKind>(['Ref', 'POLICY', 'Admin'])(
      'kind "%s": produces 8 lowercase hex characters matching HMAC-SHA256 over "kind:value" (AC-1, AC-4, AC-9)',
      (kind) => {
        const value = 'Μαρία 6941234567'
        const code = secretCode(kind, value, SECRET_A)

        expect(code).toMatch(/^[0-9a-f]{8}$/)
        expect(code).toBe(expectedHmacHex8(kind, value, SECRET_A))
        // Deterministic for the same kind, value and secret.
        expect(secretCode(kind, value, SECRET_A)).toBe(code)
        // Not the plain SHA-256 hash of the value.
        expect(code).not.toBe(plainSha256Hex8(value))
      }
    )

    test('another secret gives another code for the same kind and value (AC-1, AC-2)', () => {
      const value = 'Bonus 6941234567'
      for (const kind of ['Ref', 'POLICY', 'Admin'] as const) {
        expect(secretCode(kind, value, SECRET_A)).not.toBe(secretCode(kind, value, SECRET_B))
      }
    })

    test('another kind gives different characters for the exact same value and secret (AC-4)', () => {
      const sharedText = 'Maria 6941234567'
      const refHex = secretCode('Ref', sharedText, SECRET_A)
      const policyHex = secretCode('POLICY', sharedText, SECRET_A)
      const adminHex = secretCode('Admin', sharedText, SECRET_A)

      expect(refHex).not.toBe(adminHex)
      expect(refHex).not.toBe(policyHex)
      expect(policyHex).not.toBe(adminHex)
    })

    test('different values give different codes with the same kind and secret (AC-4)', () => {
      expect(secretCode('Ref', 'Order 6941234567', SECRET_A)).not.toBe(secretCode('Ref', 'Order 6941234568', SECRET_A))
      expect(secretCode('POLICY', 'BONUS_6941234567', SECRET_A)).not.toBe(
        secretCode('POLICY', 'BONUS_6941234568', SECRET_A)
      )
      expect(secretCode('Admin', 'Maria (maria@coop.gr)', SECRET_A)).not.toBe(
        secretCode('Admin', 'Kostas (kostas@coop.gr)', SECRET_A)
      )
    })
  })

  describe('all three code forms and Former rider (AC-1, AC-4, AC-9)', () => {
    test('each of the three forms matches its pattern, differs from plain SHA-256, and separates kinds', () => {
      const shared = 'BONUS_6941234567'
      const refCode = textCode(shared, SECRET_A)
      const policyCode = policyCodesToReplace([], [shared], knownCustomers([]), SECRET_A).get(shared)!
      const admCode = adminCode(shared, SECRET_A)

      expect(refCode).toMatch(/^Ref [0-9a-f]{8}$/)
      expect(policyCode).toMatch(/^POLICY_[0-9A-F]{8}$/)
      expect(admCode).toMatch(new RegExp(ADMIN_CODE_PATTERN))

      expect(refCode).toBe(`Ref ${expectedHmacHex8('Ref', shared, SECRET_A)}`)
      expect(policyCode).toBe(`POLICY_${expectedHmacHex8('POLICY', shared, SECRET_A).toUpperCase()}`)
      expect(admCode).toBe(`Admin ${expectedHmacHex8('Admin', shared, SECRET_A)}`)

      // None matches the plain SHA-256 prefix of the value.
      const plain = plainSha256Hex8(shared)
      expect(refCode).not.toBe(`Ref ${plain}`)
      expect(policyCode).not.toBe(`POLICY_${plain.toUpperCase()}`)
      expect(admCode).not.toBe(`Admin ${plain}`)

      // Even for the exact same input text and secret, the 8 hex characters differ between kinds.
      const refTail = refCode.slice('Ref '.length)
      const policyTail = policyCode.slice('POLICY_'.length).toLowerCase()
      const adminTail = admCode.slice('Admin '.length)
      expect(refTail).not.toBe(adminTail)
      expect(refTail).not.toBe(policyTail)
      expect(policyTail).not.toBe(adminTail)
    })

    test('Former rider code stays on the plain SHA-256 of the rider id with no secret (AC-9)', () => {
      expect(formerRiderName('courier-left-1')).toBe(`Former rider ${plainSha256Hex8('courier-left-1')}`)
      expect(formerRiderName('courier-left-1')).toBe('Former rider 36aab3a6')
    })
  })
})
