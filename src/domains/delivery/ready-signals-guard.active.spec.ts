import * as fs from 'fs'
import * as path from 'path'

// Spec 0023, AC-10 and AC-11, read from the source: `readyAt` and `foodReadyAt` belong to the
// restaurant. Only creation and the restaurant's two actions write them; no rider or admin action,
// no matcher, no pay or price code reads or writes them (row 22 will add offer timing, on purpose).
// A new place that touches either field fails here and must be added deliberately.
describe('ready time ownership guard (spec 0023, AC-10, AC-11)', () => {
  const srcRoot = path.resolve(__dirname, '../../')
  // `readyAt` with a lower case r never matches pickupReadyAt or dropoffReadyAt.
  const READY_FIELD = /\b(readyAt|foodReadyAt)\b/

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
      if (!READY_FIELD.test(line)) return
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

  test('only these files name readyAt or foodReadyAt', () => {
    const touching = sourceFiles(srcRoot)
      .filter((file) => READY_FIELD.test(fs.readFileSync(file, 'utf8')))
      .map(rel)
      .sort()

    expect(touching).toEqual(
      [
        // Creation and the two restaurant actions.
        'domains/delivery/delivery.domain.service.ts',
        'domains/delivery/ready-signals.ts',
        // Wait record (spec 0030: reads only).
        'domains/partner/wait-record.ts',
        'persistence/repositories/delivery.repository.ts',
        // Wait pay (spec 0033: reads only).
        'domains/delivery/wait-pay.ts',
        // Dispatch board (spec 0034: reads only).
        'persistence/repositories/dispatch-board.repository.ts',
        'services/dispatch-board/dispatch-board.ts',
        // Shapes and read only views.
        'domains/delivery/entities/delivery.entity.ts',
        'domains/delivery/entities/delivery-with-locations.entity.ts',
        'rest-api/delivery/courier/dtos/delivery.courier.dto.ts',
        'rest-api/delivery/courier/dtos/in-progress-delivery.courier.dto.ts',
        'rest-api/delivery/partner/dtos/delivery.partner.dto.ts',
        // The personal data register names every column (spec 0078: a list, read by its own test only).
        'domains/privacy/personal-data-register.ts',
        // Telling the holding rider (reads only).
        'services/delivery-event/delivery-event.service.ts',
        'services/pushNotification/offer-push.service.ts',
        'shared-types/notification.ts',
        // Spec 0054: event templates and param type definitions.
        'localization/el.ts',
        'localization/en.ts',
        'shared-types/event-messages.ts',
        // Spec 0047 (cross check 10): a leg made by a split is created ready (the food is there).
        'services/split-request/split-request.service.ts',
        // Spec 0048 (row 80, AC-2, cross check 5): stack compatibility and stop sequencing read readiness (reads only).
        'domains/delivery/stack.ts',
        'services/two-order/two-order.service.ts',
        // Spec 0048 (row 81, AC-2, cross check 5): add-on compatibility and stop sequencing read readiness (reads only).
        'domains/delivery/add-on.ts',
      ].sort()
    )
  })

  test('in DeliveryDomainService only create, delayReady, markFoodReady and their refusal check use them', () => {
    expect([...methodsMentioning('domains/delivery/delivery.domain.service.ts')].sort()).toEqual(
      ['create', 'delayReady', 'markFoodReady', 'refuseReadyAction'].sort()
    )
  })

  test('in DeliveryEventService only holdAfterRiderLeft, isWaitPayOwed, notifyReadyUpdated, offerTimingOf and settleWaitPay use them, and never as a write', () => {
    expect([...methodsMentioning('services/delivery-event/delivery-event.service.ts')].sort()).toEqual(
      ['holdAfterRiderLeft', 'isWaitPayOwed', 'notifyReadyUpdated', 'offerTimingOf', 'settleWaitPay'].sort()
    )
  })

  test('waitPaidFrom and the in-progress DTO may read foodReadyAt, never write it (spec 0033)', () => {
    for (const relPath of [
      'domains/delivery/wait-pay.ts',
      'rest-api/delivery/courier/dtos/in-progress-delivery.courier.dto.ts',
    ]) {
      const content = read(relPath)
      expect(content).toMatch(/\bfoodReadyAt\b/)
      expect(content).not.toMatch(/\bfoodReadyAt\s*=[^=]/)
      expect(content).not.toMatch(/prisma\..*foodReadyAt/i)
    }
  })

  test('in DeliveryRepository only findForWaitRecord and findStackPartnerCandidates mention them (reads only, spec 0030, spec 0048)', () => {
    expect([...methodsMentioning('persistence/repositories/delivery.repository.ts')].sort()).toEqual(
      ['findForWaitRecord', 'findStackPartnerCandidates'].sort()
    )
  })

  test('no matching, pay, price or quote code reads them (AC-10)', () => {
    const payAndMatching = sourceFiles(srcRoot)
      .map(rel)
      .filter((file) => /delivery-matching|delivery-calculation|delivery-quote|matcher|pricing/i.test(file))
    expect(payAndMatching.length).toBeGreaterThan(0)
    for (const file of payAndMatching) {
      expect({ file, mentions: READY_FIELD.test(read(file)) }).toEqual({ file, mentions: false })
    }
  })

  test('no request input lets a client send readyAt or foodReadyAt (AC-11: only the two audited actions move them)', () => {
    const inputs = sourceFiles(srcRoot)
      .map(rel)
      .filter((file) => /\/(queries|dtos?)\//.test(file) && /\.(input|args)\.ts$/.test(file))
    expect(inputs.length).toBeGreaterThan(0)
    for (const file of inputs) {
      expect({ file, mentions: READY_FIELD.test(read(file)) }).toEqual({ file, mentions: false })
    }
  })
})
