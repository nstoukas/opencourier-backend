import * as fs from 'fs'
import * as path from 'path'

// Row 210, read from the source: the restaurant's ready delay, food ready and tip change rows are saved only with their
// conditional write (writeWithEvent / writeWithEvents), never by a function that saves a row after the write. A new
// place that builds one of these events, or the old two step functions coming back, fails here and must be added
// deliberately.
describe('ready and tip events are saved with their write (row 210 guard)', () => {
  const srcRoot = path.resolve(__dirname, '../../')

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
  const files = sourceFiles(srcRoot)

  // Slices a two-space-indented class method from its header through its closing brace.
  function sliceMethod(source: string, methodName: string): string {
    const lines = source.split(/\r?\n/)
    const header = new RegExp(
      `^ {2}(?:(?:private|public|protected|static|readonly)\\s+)*(?:async\\s+)?${methodName}\\s*[(<]`
    )
    const start = lines.findIndex((line) => header.test(line))
    if (start === -1) throw new Error(`Method ${methodName} not found`)
    const end = lines.findIndex((line, index) => index > start && /^ {2}\}/.test(line))
    if (end === -1) throw new Error(`Closing brace for method ${methodName} not found`)
    return lines.slice(start, end + 1).join('\n')
  }

  // Returns the enclosing class method name for every line matching `pattern`.
  function methodsCalling(source: string, pattern: RegExp): string[] {
    const lines = source.split(/\r?\n/)
    const methods = new Set<string>()
    lines.forEach((line, index) => {
      if (!pattern.test(line)) return
      for (let i = index; i >= 0; i--) {
        const match = /^ {2}(?:(?:private|public|protected|static|readonly)\s+)*(?:async\s+)?(\w+)\s*[(<]/.exec(
          lines[i] ?? ''
        )
        if (match?.[1] && !['if', 'for', 'while', 'switch', 'return'].includes(match[1])) {
          methods.add(match[1])
          return
        }
        if (/^(export\s+)?(abstract\s+)?class\s/.test(lines[i] ?? '')) break
      }
      methods.add('<outside a method>')
    })
    return [...methods].sort()
  }

  test('the source tree was found (the guard reads something)', () => {
    expect(files.length).toBeGreaterThan(100)
    expect(files.map(rel)).toContain('services/delivery-event/delivery-event.service.ts')
  })

  test('recordReadyEvent and recordTipChangedEvent appear nowhere in the source', () => {
    const hits = files.filter((file) => /\b(recordReadyEvent|recordTipChangedEvent)\b/.test(fs.readFileSync(file, 'utf8')))
    expect(hits.map(rel)).toEqual([])
  })

  test('only the delay and food ready taps (domain service) and the partner edit (tip) build these three events', () => {
    // `type: EnumDeliveryEventType.X` as an object property, or `type: 'X'`; a `typeof` declaration or a comparison does not match.
    const BUILDS = /\btype:\s*(?:EnumDeliveryEventType\.|['"])(TIP_CHANGED|READY_DELAYED|FOOD_READY)\b/g
    const builders: Record<string, string[]> = {}
    for (const file of files) {
      const found = [...fs.readFileSync(file, 'utf8').matchAll(BUILDS)].map((m) => m[1]!)
      if (found.length) builders[rel(file)] = found.sort()
    }
    expect(builders).toEqual({
      'domains/delivery/delivery.domain.service.ts': ['FOOD_READY', 'READY_DELAYED'],
      'rest-api/delivery/partner/delivery.partner.rest-api.service.ts': ['TIP_CHANGED'],
    })
  })

  test('delayReady and markFoodReady each save their row through writeWithEvent, not a two step write', () => {
    const domain = fs.readFileSync(path.join(srcRoot, 'domains/delivery/delivery.domain.service.ts'), 'utf8')
    for (const methodName of ['delayReady', 'markFoodReady']) {
      const body = sliceMethod(domain, methodName)
      expect(body).toMatch(/deliveryEventService\.writeWithEvent\(/)
      expect(body).not.toMatch(/\.updateIfMatches\(/)
      expect(body).not.toMatch(/deliveryEventService\.(saveDeliveryEvent|recordReadyEvent|processDeliveryEvent)\(/)
    }
  })

  test('tryPartnerEdit saves its records through writeWithEvents and the partner service uses no old record helper', () => {
    const partner = fs.readFileSync(
      path.join(srcRoot, 'rest-api/delivery/partner/delivery.partner.rest-api.service.ts'),
      'utf8'
    )
    const tryPartnerEdit = sliceMethod(partner, 'tryPartnerEdit')
    expect(tryPartnerEdit).toMatch(/deliveryEventService\.writeWithEvents\(/)
    expect(tryPartnerEdit).not.toMatch(/\.updateIfMatches\(/)
    // The partner edit saves no row apart from its write: none of the record functions an edit once used.
    for (const old of [
      'recordTipChangedEvent',
      'recordDropoffPointCorrectedEvent',
      'recordBoxEvent',
      'recordBoxSizeConfirmed',
      'recordBoxSizeChanged',
    ]) {
      expect(partner).not.toContain(`.${old}(`)
    }
  })

  test('recordBoxEvent is called only at its known call sites (not for partner size change or confirmation)', () => {
    const callers = files
      .filter((file) => /\.recordBoxEvent\(/.test(fs.readFileSync(file, 'utf8')))
      .map(rel)
      .sort()
    expect(callers).toEqual([
      'domains/delivery/delivery.domain.service.ts',
      'services/split-request/split-request.service.ts',
    ])

    const domain = fs.readFileSync(path.join(srcRoot, 'domains/delivery/delivery.domain.service.ts'), 'utf8')
    expect(methodsCalling(domain, /\.recordBoxEvent\(/)).toEqual(['create', 'recordBoxOverCapacityConfirmed'])
  })
})
