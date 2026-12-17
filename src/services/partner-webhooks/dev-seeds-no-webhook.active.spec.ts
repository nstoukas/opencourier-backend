import { readFileSync } from 'fs'
import { join } from 'path'

// Spec 0079 (AC-16): the dev seeds give no restaurant a webhook address. Theirs pointed at a route that does not exist,
// so with the outbox every seeded order would have left messages failing for 17 minutes and then given up.
describe('the dev seeds set no webhook address (spec 0079, AC-16)', () => {
  test.each(['src/db-seeds/partner.ts', 'scripts/createTestPartner.ts'])('%s', (file) => {
    const source = readFileSync(join(__dirname, '../../..', file), 'utf8')
    // The file is the one that makes a restaurant (so the check below is not vacuous).
    expect(source).toMatch(/partner\.(create|upsert)/)
    expect(source).not.toMatch(/webhookUrl|webhookSecret/)
  })
})
