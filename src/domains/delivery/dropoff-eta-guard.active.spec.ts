import * as fs from 'fs'
import * as path from 'path'

// Row 242 (decision run9.49's guard): the estimated delivery time (`dropoffEta`) is display only. Pages read it (the
// admin, courier and partner answers); the order's create, its delay, its pickup and the split write it. No matching,
// fairness, offer, pay or billing code may read it: if one did, keeping it current would change who gets an order or
// what a rider earns, and row 242 would be a matching row (GA), not a display row. A new place that names the field
// fails here and must be added deliberately.
describe('dropoffEta is read by display code only (row 242, decision run9.49)', () => {
  const srcRoot = path.resolve(__dirname, '../../')
  const ETA_FIELD = /\bdropoffEta\b/

  function sourceFiles(dir: string): string[] {
    const out: string[] = []
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) out.push(...sourceFiles(full))
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) out.push(full)
    }
    return out
  }

  const rel = (file: string) => path.relative(srcRoot, file).split(path.sep).join('/')
  const read = (relative: string) => fs.readFileSync(path.join(srcRoot, relative), 'utf8')

  // The class method (two space indent) each matching line sits in.
  function methodsMentioning(relative: string): Set<string> {
    const lines = read(relative).split('\n')
    const methods = new Set<string>()
    lines.forEach((line, index) => {
      if (!ETA_FIELD.test(line)) return
      for (let i = index; i >= 0; i--) {
        const match = /^ {2}(?:(?:private|public|protected|static|readonly)\s+)*(?:async\s+)?(\w+)\s*[(<]/.exec(lines[i] ?? '')
        if (match?.[1] && !['if', 'for', 'while', 'switch', 'return'].includes(match[1])) {
          methods.add(match[1])
          return
        }
        if (/^(export\s+)?(abstract\s+)?class\s/.test(lines[i] ?? '')) break
      }
      methods.add('<outside a method>')
    })
    return methods
  }

  test('only these files name dropoffEta', () => {
    const touching = sourceFiles(srcRoot)
      .filter((file) => ETA_FIELD.test(fs.readFileSync(file, 'utf8')))
      .map(rel)
      .sort()

    expect(touching).toEqual(
      [
        // The rule and its writers: create, delay (row 242), pickup (row 242), the split's new leg (row 242 rulings).
        'domains/delivery/dropoff-eta.ts',
        'domains/delivery/delivery.domain.service.ts',
        'services/delivery-event/delivery-event.service.ts',
        'services/split-request/split-request.service.ts',
        // The quote's own estimate at pricing, passed into the create.
        'domains/delivery-quote/delivery-quote.domain.service.ts',
        'domains/delivery-quote/entities/delivery-quote.entity.ts',
        'domains/delivery-quote/interfaces/IDeliveryQuoteCreate.ts',
        'services/delivery-calculation/delivery-calculation.service.ts',
        'rest-api/delivery/partner/delivery.partner.rest-api.service.ts',
        'rest-api/testing/admin/testing.admin.rest-api.service.ts',
        // Shapes and the answers pages read.
        'domains/delivery/entities/delivery.entity.ts',
        'domains/delivery/entities/delivery-with-locations.entity.ts',
        'rest-api/delivery/admin/dtos/delivery.admin.dto.ts',
        'rest-api/delivery/courier/dtos/delivery.courier.dto.ts',
        'rest-api/delivery/partner/dtos/delivery.partner.dto.ts',
        // The personal data register names every column (spec 0078: a list, read by its own test only).
        'domains/privacy/personal-data-register.ts',
        'rest-api/delivery-quote/partner/dtos/delivery-quote.partner.dto.ts',
      ].sort()
    )
  })

  test('no matching, fairness, offer, pay or billing code names it', () => {
    const payAndMatching = sourceFiles(srcRoot)
      .map(rel)
      .filter((file) =>
        /courier-matcher|delivery-matching|domains\/matching|two-order|offer-trip|domains\/delivery\/(stack|add-on|wait-pay|legs)\.ts|dispatch-board|waiting-order-sweep|payout|statement|courier-compensation|partner-billing|partner-charge|time-worked|work-rules|shift|quote-calculation/.test(
          file
        )
      )
    expect(payAndMatching.length).toBeGreaterThan(20)
    for (const file of payAndMatching) {
      expect({ file, mentions: ETA_FIELD.test(read(file)) }).toEqual({ file, mentions: false })
    }
  })

  test('in DeliveryCalculationService only calculateDropoffEta names it (the quote estimate, never a rider pay figure)', () => {
    expect([...methodsMentioning('services/delivery-calculation/delivery-calculation.service.ts')]).toEqual([
      'calculateDropoffEta',
    ])
  })

  test('in DeliveryEventService only processDeliveryEvent names it (the PICKED_UP write)', () => {
    expect([...methodsMentioning('services/delivery-event/delivery-event.service.ts')]).toEqual(['processDeliveryEvent'])
  })

  test('in DeliveryDomainService only create and delayReady name it (a Food ready tap does not move it)', () => {
    expect([...methodsMentioning('domains/delivery/delivery.domain.service.ts')].sort()).toEqual(['create', 'delayReady'])
  })

  test('nothing orders, filters or queries deliveries by it', () => {
    for (const file of sourceFiles(srcRoot).map(rel)) {
      const content = read(file)
      expect({ file, orderOrFilter: /(orderBy|where)\s*:\s*\{[^}]*\bdropoffEta\b/.test(content) }).toEqual({
        file,
        orderOrFilter: false,
      })
      expect({ file, rawSql: /"dropoffEta"/.test(content) }).toEqual({ file, rawSql: false })
    }
  })
})
