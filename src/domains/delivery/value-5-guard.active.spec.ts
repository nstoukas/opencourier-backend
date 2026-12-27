import * as fs from 'fs'
import * as path from 'path'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { EnumDeliveryStatus } from '@prisma/types'
import { OfferPushService } from 'src/services/pushNotification/offer-push.service'

describe('Value 5 Guard (AC-12: Never count or score missed offers against couriers)', () => {
  // Helper to recursively collect files matching a predicate
  function findFiles(dir: string, filter: (filePath: string) => boolean): string[] {
    const results: string[] = []
    if (!fs.existsSync(dir)) return results

    const entries = fs.readdirSync(dir, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        results.push(...findFiles(fullPath, filter))
      } else if (entry.isFile() && filter(fullPath)) {
        results.push(fullPath)
      }
    }
    return results
  }

  // Value 5 / AC-12 helper: scans content for any grouping, counting, or aggregating of DeliveryEvent rows by courierId
  function inspectPersistenceContentForValue5Violations(content: string): string[] {
    const violations: string[] = []

    // 1. deliveryEvent.groupBy with courierId as array or string
    const groupByRegex = /deliveryEvent\.groupBy\s*\(\s*\{[\s\S]*?by:\s*(\[[\s\S]*?['"`]courierId['"`]|['"`]courierId['"`])/
    if (groupByRegex.test(content)) {
      violations.push('deliveryEvent.groupBy with courierId')
    }

    // 2. _count over Courier relation deliveryEvents
    const countRelationRegex = /(_count\s*:\s*\{[\s\S]*?\bdeliveryEvents\b|\bdeliveryEvents\s*:\s*\{[\s\S]*?\b_count\b)/
    if (countRelationRegex.test(content)) {
      violations.push('_count over Courier relation deliveryEvents')
    }

    // 3. deliveryEvent.count or deliveryEvent.aggregate whose where uses courierId
    const countWhereCourierIdRegex = /deliveryEvent\.(count|aggregate)\s*\(\s*\{[\s\S]*?where\s*:\s*\{[\s\S]*?\bcourierId\s*:/
    if (countWhereCourierIdRegex.test(content)) {
      violations.push('deliveryEvent.count/aggregate where courierId')
    }

    // 4. Raw SQL GROUP BY on "DeliveryEvent"."courierId" or DeliveryEvent.courierId
    const rawSqlGroupByRegex = /((FROM|JOIN)\s+["']?DeliveryEvent["']?[\s\S]*?GROUP\s+BY\s+[\s\S]*?["']?(DeliveryEvent["']?\.)?["']?courierId["']?|GROUP\s+BY\s+[\s\S]*?["']?DeliveryEvent["']?\.["']?courierId["']?)/i
    if (rawSqlGroupByRegex.test(content)) {
      violations.push('raw SQL GROUP BY on DeliveryEvent.courierId')
    }

    // 5. Raw SQL COUNT over DeliveryEvent with courierId
    const rawSqlCountRegex = /SELECT[\s\S]*?\bCOUNT\s*\([^)]*\)[\s\S]*?FROM\s+["']?DeliveryEvent["']?[\s\S]*?WHERE[\s\S]*?["']?(DeliveryEvent["']?\.)?["']?courierId["']?/i
    if (rawSqlCountRegex.test(content)) {
      violations.push('raw SQL COUNT over DeliveryEvent with courierId')
    }

    return violations
  }

  // Spec 0107 (AC-11): the same for admins, who are looked up and never measured. Any count, sum or grouping whose own
  // call or SQL statement names the admin column, in any spelling, and any count of an admin's events through User.
  function inspectForAdminCounting(content: string): string[] {
    const violations: string[] = []
    // The text of a call, from its opening bracket to the matching closing one.
    const callAt = (start: number): string => {
      let depth = 0
      for (let i = start; i < content.length; i++) {
        if (content[i] === '(') depth++
        else if (content[i] === ')' && --depth === 0) return content.slice(start, i + 1)
      }
      return content.slice(start)
    }
    for (const match of content.matchAll(/deliveryEvent\s*\.\s*(groupBy|count|aggregate)\s*(?=\()/g)) {
      const call = callAt((match.index ?? 0) + match[0].length)
      if (/\badminUser(Id)?\b/.test(call)) violations.push(`deliveryEvent.${match[1]} by admin`)
    }
    if (/\b_count\s*:\s*\{[^;]*?\bdeliveryEventsCaused\b/.test(content))
      violations.push('_count of deliveryEventsCaused')
    if (/\bdeliveryEventsCaused\b[^;]*?\b_(count|sum)\b/.test(content))
      violations.push('order or count by deliveryEventsCaused')
    // Each text between backticks or quotes that reads DeliveryEvent.
    for (const [text] of content.matchAll(/`[^`]*`/g)) {
      if (!/"?DeliveryEvent"?/.test(text) || !/adminUserId/.test(text)) continue
      if (/\bGROUP\s+BY\b|\b(COUNT|SUM)\s*\(|\bOVER\s*\(/i.test(text)) violations.push('raw SQL counting by admin')
    }
    return violations
  }

  const rootSrc = path.resolve(__dirname, '../../')

  describe('DTO inspection: no field aggregates or exposes missed/expired offers per courier', () => {
    // Prohibited terms that would indicate monitoring, rating, scoring, or aggregating misses against couriers
    const PROHIBITED_FIELD_PATTERNS = [
      /expiredOffers/i,
      /missedOffers/i,
      /expiryCount/i,
      /expiredOfferCount/i,
      /acceptanceRate/i,
      /offerExpiryCount/i,
      /missedOfferCount/i,
      /rejectedOfferCount/i,
    ]

    const dtoFiles = [
      ...findFiles(path.join(rootSrc, 'rest-api'), (f) => f.includes('/admin/') && f.endsWith('.dto.ts')),
      ...findFiles(path.join(rootSrc, 'rest-api'), (f) => f.includes('/public/') && f.endsWith('.dto.ts')),
    ]

    it('finds DTO source files to check', () => {
      expect(dtoFiles.length).toBeGreaterThan(0)
    })

    dtoFiles.forEach((file) => {
      const relativePath = path.relative(rootSrc, file)

      it(`ensures ${relativePath} does not declare any prohibited courier-expiry tracking property`, () => {
        const content = fs.readFileSync(file, 'utf8')

        for (const pattern of PROHIBITED_FIELD_PATTERNS) {
          const match = content.match(pattern)
          expect(match).toBeNull()
        }
      })
    })
  })

  describe('Repository inspection: no query aggregates DeliveryEvent by courierId', () => {
    // Scan all persistence files under src/persistence (repositories, helpers, modules)
    const persistenceFiles = findFiles(
      path.join(rootSrc, 'persistence'),
      (f) => f.endsWith('.ts') && !f.endsWith('.spec.ts')
    )

    it('finds persistence source files to check', () => {
      expect(persistenceFiles.length).toBeGreaterThan(0)
    })

    persistenceFiles.forEach((file) => {
      const relativePath = path.relative(rootSrc, file)

      it(`ensures ${relativePath} does not group, count or aggregate DeliveryEvent by courierId in any spelling`, () => {
        const content = fs.readFileSync(file, 'utf8')
        const violations = inspectPersistenceContentForValue5Violations(content)
        expect(violations).toEqual([])
      })
    })

    describe('Pattern detection verification (proves each forbidden pattern bites)', () => {
      it('catches deliveryEvent.groupBy with by as array containing courierId', () => {
        const badSnippet = `
          const result = await this.prisma.deliveryEvent.groupBy({
            by: ['courierId'],
            _count: true,
          })
        `
        const violations = inspectPersistenceContentForValue5Violations(badSnippet)
        expect(violations).toContain('deliveryEvent.groupBy with courierId')
      })

      it('catches deliveryEvent.groupBy with by as string courierId', () => {
        const badSnippet = `
          const result = await this.prisma.deliveryEvent.groupBy({
            by: 'courierId',
            _count: true,
          })
        `
        const violations = inspectPersistenceContentForValue5Violations(badSnippet)
        expect(violations).toContain('deliveryEvent.groupBy with courierId')
      })

      it('catches _count over Courier relation deliveryEvents', () => {
        const badSnippet = `
          const couriers = await this.prisma.courier.findMany({
            select: {
              id: true,
              _count: {
                select: { deliveryEvents: true },
              },
            },
          })
        `
        const violations = inspectPersistenceContentForValue5Violations(badSnippet)
        expect(violations).toContain('_count over Courier relation deliveryEvents')
      })

      it('catches deliveryEvent.count whose where uses courierId', () => {
        const badSnippet = `
          const count = await this.prisma.deliveryEvent.count({
            where: {
              courierId: 'courier-1',
              type: EnumDeliveryEventType.OFFER_EXPIRED,
            },
          })
        `
        const violations = inspectPersistenceContentForValue5Violations(badSnippet)
        expect(violations).toContain('deliveryEvent.count/aggregate where courierId')
      })

      it('catches deliveryEvent.aggregate whose where uses courierId', () => {
        const badSnippet = `
          const agg = await this.prisma.deliveryEvent.aggregate({
            where: {
              courierId: 'courier-1',
            },
            _count: true,
          })
        `
        const violations = inspectPersistenceContentForValue5Violations(badSnippet)
        expect(violations).toContain('deliveryEvent.count/aggregate where courierId')
      })

      it('catches raw SQL GROUP BY on "DeliveryEvent"."courierId"', () => {
        const badSnippet = `
          await this.prisma.$queryRaw\`
            SELECT "courierId", COUNT(*)
            FROM "DeliveryEvent"
            GROUP BY "DeliveryEvent"."courierId"
          \`
        `
        const violations = inspectPersistenceContentForValue5Violations(badSnippet)
        expect(violations).toContain('raw SQL GROUP BY on DeliveryEvent.courierId')
      })

      it('catches raw SQL COUNT over DeliveryEvent with courierId in WHERE', () => {
        const badSnippet = `
          await this.prisma.$queryRaw\`
            SELECT COUNT(*)
            FROM "DeliveryEvent"
            WHERE "courierId" = \${courierId}
          \`
        `
        const violations = inspectPersistenceContentForValue5Violations(badSnippet)
        expect(violations).toContain('raw SQL COUNT over DeliveryEvent with courierId')
      })

      it('permits legitimate earnings queries selecting by Delivery courierId (not DeliveryEvent.courierId)', () => {
        const allowedEarningsSnippet = `
          const events = await this.prisma.deliveryEvent.findMany({
            where: {
              transitionSuccessful: true,
              newStatus: EnumDeliveryStatus.DROPPED_OFF,
              delivery: {
                is: {
                  courierId,
                },
              },
            },
          })
        `
        const violations = inspectPersistenceContentForValue5Violations(allowedEarningsSnippet)
        expect(violations).toEqual([])
      })

      it('permits legitimate DeliveryEventAdminDto declaring courierId property', () => {
        const allowedDtoSnippet = `
          export class DeliveryEventAdminDto {
            @ApiProperty({ type: String, nullable: true })
            courierId: string | null
          }
        `
        const violations = inspectPersistenceContentForValue5Violations(allowedDtoSnippet)
        expect(violations).toEqual([])
      })
    })
  })

  describe('Spec 0107 (AC-11): nothing groups or counts events by admin', () => {
    it('nowhere in the server or its scripts', () => {
      const files = [rootSrc, path.join(rootSrc, '../scripts')].flatMap((dir) =>
        findFiles(dir, (file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'))
      )
      expect(files.length).toBeGreaterThan(500)
      const found = files.flatMap((file) =>
        inspectForAdminCounting(fs.readFileSync(file, 'utf8')).map((what) => `${path.relative(rootSrc, file)}: ${what}`)
      )
      expect(found).toEqual([])
    })

    it('the History answer has the lines and the cursor, and no field that totals', () => {
      const dto = fs.readFileSync(
        path.join(rootSrc, 'rest-api/delivery-event/admin/dtos/admin-history.admin.dto.ts'),
        'utf8'
      )
      const page = dto.slice(dto.indexOf('class AdminHistoryPageDto'))
      const fields = [...page.matchAll(/^  (\w+)[?!]?:/gm)].map((match) => match[1])
      expect(fields).toEqual(['events', 'nextCursor'])
    })

    it.each([
      ['groupBy', "prisma.deliveryEvent.groupBy({ by: ['adminUserId'], _count: true })"],
      ['groupBy, one name', "prisma.deliveryEvent.groupBy({ by: 'adminUserId' })"],
      ['count', 'prisma.deliveryEvent\n  .count({ where: { type: { in: list() }, adminUserId } })'],
      ['aggregate through the account', 'prisma.deliveryEvent.aggregate({ where: { adminUser: { is: { id } } } })'],
      ['_count on User', 'prisma.user.findMany({ select: { _count: { select: { deliveryEventsCaused: true } } } })'],
      ['ordering by how many', "prisma.user.findMany({ orderBy: { deliveryEventsCaused: { _count: 'desc' } } })"],
      ['SQL GROUP BY', '$queryRaw`SELECT "adminUserId" FROM "DeliveryEvent" GROUP BY 1`'],
      ['SQL COUNT', '$queryRaw`SELECT count(*) FROM "DeliveryEvent" WHERE "adminUserId" = ${id}`'],
      ['SQL window', '$queryRaw`SELECT rank() OVER (PARTITION BY "adminUserId") FROM "DeliveryEvent"`'],
    ])('catches %s', (_name, bad) => {
      expect(inspectForAdminCounting(bad)).toHaveLength(1)
    })

    it.each([
      ['a list of one admin’s events', 'prisma.deliveryEvent.findMany({ where: { adminUserId }, take: 51 })'],
      ['a count of something else', 'prisma.deliveryEvent.count({ where: { deliveryId } }); const adminUserId = 1'],
    ])('allows %s', (_name, fine) => {
      expect(inspectForAdminCounting(fine)).toEqual([])
    })
  })

  describe('Behavior guard: offer expiry never changes a courier status', () => {
    it('ensures handleOfferExpiryJob never calls courierRepository.updateById or updateStatus', async () => {
      const mockCourierRepository: any = {
        findById: jest.fn().mockResolvedValue({ id: 'courier-val5', userId: 'user-val5' }),
        updateById: jest.fn(),
        updateStatus: jest.fn(),
      }

      const mockDeliveryRepository: any = {
        findById: jest.fn().mockResolvedValue({
          id: 'del-val5',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: 'courier-val5',
          offeredAt: new Date(Date.now() - 25000),
          offerExpiresAt: new Date(Date.now() - 5000),
        }),
        findByIdOrThrow: jest.fn().mockResolvedValue({
          id: 'del-val5',
          status: EnumDeliveryStatus.ASSIGNING_COURIER,
          matchedCourierId: null,
          courierId: null,
        }),
        update: jest.fn().mockResolvedValue({}),
        updateIfMatches: jest.fn().mockResolvedValue(true),
        inTransaction: jest.fn(async (work: (tx: unknown) => Promise<unknown>) => work({})),
      }

      const mockDeliveryEventRepository: any = {
        create: jest.fn().mockResolvedValue({ id: 'evt-1' }),
        findLatestOfTypes: jest.fn().mockResolvedValue(null),
      }

      const mockWebsocketDispatcher: any = {
        sendOfferEnded: jest.fn().mockResolvedValue(undefined),
      }

      const mockDeliveryMatchingService: any = {
        findCourierForDelivery: jest.fn().mockResolvedValue(undefined),
      }

      const mockCacheService: any = {
        getOrDefault: jest.fn().mockResolvedValue([]),
        save: jest.fn().mockResolvedValue(undefined),
      }

      const service = new DeliveryEventService(
        {} as any,
        mockWebsocketDispatcher,
        mockCourierRepository,
        mockDeliveryRepository,
        mockDeliveryEventRepository,
        {} as any,
        { registerTaskHandler: jest.fn() } as any,
        {} as any,
        mockDeliveryMatchingService,
        {} as any,
        { removeDelayedJobsWithIdPrefix: jest.fn().mockResolvedValue([]), addJob: jest.fn() } as any,
        {
          instanceConfig: {
            getOfferExpiryEnabled: jest.fn().mockResolvedValue(true),
            getOfferExpirySeconds: jest.fn().mockResolvedValue(20),
            getNoCourierRetrySeconds: jest.fn().mockResolvedValue(30),
            getOfferSkipMinutes: jest.fn().mockResolvedValue(20),
          },
        } as any,
        mockCacheService,
        // Spec 0003 added the offer push service; push is not under test here.
        { newOffer: jest.fn(), offerEnded: jest.fn() } as unknown as OfferPushService,
        // No dispatch stop is on in these tests (spec 0014).
        { findOn: jest.fn().mockResolvedValue(null) } as any,
        { getRoute: jest.fn() } as any,
        {} as any,
        {} as any,
        { closeOpenForDelivery: jest.fn().mockResolvedValue(undefined) } as any
      )

      await service.handleOfferExpiryJob({
        deliveryId: 'del-val5',
        courierId: 'courier-val5',
        offeredAt: new Date(Date.now() - 25000).toISOString(),
      })

      // Courier status must NOT be modified by an expiry
      expect(mockCourierRepository.updateById).not.toHaveBeenCalled()
      if (mockCourierRepository.updateStatus) {
        expect(mockCourierRepository.updateStatus).not.toHaveBeenCalled()
      }
    })
  })

  describe('Spec 0003 AC-13 / Value 5: CourierDevice columns in schema.prisma equal explicit allow list', () => {
    it('asserts CourierDevice columns in prisma/schema.prisma equal an explicit allow list (columns it has today)', () => {
      const schemaPath = path.resolve(process.cwd(), 'prisma/schema.prisma')
      const schemaContent = fs.readFileSync(schemaPath, 'utf8')

      const modelMatch = schemaContent.match(/model\s+CourierDevice\s+\{([^}]+)\}/)
      expect(modelMatch).not.toBeNull()

      const modelBody = modelMatch ? modelMatch[1] ?? '' : ''
      const fieldLines = modelBody
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('//') && !line.startsWith('@@'))

      const columnNames = fieldLines
        .filter((line) => !line.includes('@relation'))
        .map((line) => line.split(/\s+/)[0])
        .sort()

      const ALLOWED_COLUMNS = ['createdAt', 'courierId', 'id', 'loginId', 'platform', 'token'].sort()
      expect(columnNames).toEqual(ALLOWED_COLUMNS)
    })
  })

  describe('Spec 0117 / Value 5: CourierLogin columns in schema.prisma equal explicit allow list (no "last used" column)', () => {
    it('pins the exact columns and relations of CourierLogin in prisma/schema.prisma', () => {
      const schemaPath = path.resolve(process.cwd(), 'prisma/schema.prisma')
      const schemaContent = fs.readFileSync(schemaPath, 'utf8')

      const modelMatch = schemaContent.match(/model\s+CourierLogin\s+\{([^}]+)\}/)
      expect(modelMatch).not.toBeNull()

      const modelBody = modelMatch ? modelMatch[1] ?? '' : ''
      const fieldLines = modelBody
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('//') && !line.startsWith('@@'))

      const columnNames = fieldLines
        .filter((line) => !line.includes('@relation') && !/\bCourierDevice\[\]/.test(line))
        .map((line) => line.split(/\s+/)[0])
        .sort()

      // Spec 0117: deliberately no "last used" or updatedAt column (binding value 5).
      const ALLOWED_COLUMNS = ['courierId', 'createdAt', 'expiresAt', 'id', 'phoneModel', 'platform'].sort()
      expect(columnNames).toEqual(ALLOWED_COLUMNS)

      const allFields = fieldLines.map((line) => line.split(/\s+/)[0]).sort()
      const ALLOWED_ALL_FIELDS = ['courier', 'courierId', 'createdAt', 'devices', 'expiresAt', 'id', 'phoneModel', 'platform'].sort()
      expect(allFields).toEqual(ALLOWED_ALL_FIELDS)
    })
  })

  describe('Spec 0034 / Value 5: Dispatch board DTOs never grow a per-rider timing or count field', () => {
    const dtoPath = path.resolve(process.cwd(), 'src/rest-api/dispatch-board/admin/dtos/dispatch-board.admin.dto.ts')
    const dtoContent = fs.readFileSync(dtoPath, 'utf8')

    it('DispatchAttentionRowAdminDto properties equal the strict explicit allow list', () => {
      const { DispatchAttentionRowAdminDto } = require('src/rest-api/dispatch-board/admin/dtos/dispatch-board.admin.dto')
      const row = new DispatchAttentionRowAdminDto({
        id: '1',
        kind: 'WAITING_FOR_RIDER',
        since: null,
        sortAt: new Date(),
        deliveryId: null,
        sosId: null,
        issueId: null,
        threadId: null,
        status: null,
        courierId: null,
        orderReference: null,
        restaurantName: null,
        riderName: null,
        customerLabel: null,
        detail: '',
        held: false,
      })

      const ALLOWED_ROW_PROPERTIES = [
        'id',
        'kind',
        'since',
        'deliveryId',
        'sosId',
        'issueId',
        'threadId',
        'status',
        'courierId',
        'orderReference',
        'restaurantName',
        'riderName',
        'customerLabel',
        'detail',
        'held',
        'removalRequestId',
        'pickedUp',
        // Spec 0048 (AC-12, decision 80.15): paired delivery id and order reference link the other half of a stack (delivery identifiers, no per-rider timing or position).
        'pairedDeliveryId',
        'pairedOrderReference',
        // Spec 0048 (row 81, AC-12, decision 81.12): addOn indicates whether the attention row is for an add-on offer (order pairing flag, not rider timing or position).
        'addOn',
        // Spec 0069: about the offer, not the rider: whom it is offered to, whether that rider holds a job now, whether
        // the offer is stuck (no deadline, past the co-op's offerStuckMinutes). No time, count or rank of the rider.
        'offeredCourierId',
        'offeredRiderHasJob',
        'stuck',
        // Spec 0054 (AC-6, decision 47.45): detailCode and detailParams for localising the row's detail text.
        'detailCode',
        'detailParams',
      ].sort()

      expect(Object.keys(row).sort()).toEqual(ALLOWED_ROW_PROPERTIES)
    })

    it('DispatchBoardAdminDto properties equal the strict explicit allow list', () => {
      const { DispatchBoardAdminDto } = require('src/rest-api/dispatch-board/admin/dtos/dispatch-board.admin.dto')
      const board = new DispatchBoardAdminDto({
        generatedAt: new Date(),
        cards: {} as any,
        attention: [],
        attentionMore: 0,
        map: { couriers: [], waitingDeliveries: [] },
        dispatchStop: { active: false, until: null },
      })

      const ALLOWED_BOARD_PROPERTIES = [
        'generatedAt',
        'cards',
        'attention',
        'attentionMore',
        'map',
        'dispatchStop',
      ].sort()

      expect(Object.keys(board).sort()).toEqual(ALLOWED_BOARD_PROPERTIES)
    })

    it('fails if board DTO code declares any per-rider timing, count, rating, or position history fields', () => {
      // Strip comments to inspect declared identifiers only
      const codeOnly = dtoContent
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*/g, '')

      // Forbidden fields that time, count, rank, or track riders
      const FORBIDDEN_PATTERNS = [
        /\b(?:rider|courier)?(?:Speed|Pace)\b/i,
        /\b(?:response|reaction|answer)Time\b/i,
        /\b(?:door|dropoff|pickup)Duration\b/i,
        /\b(?:timeSpent|durationSeconds)\b/i,
        /\b(?:rating|score|rank|streak|tier)\b/i,
        /\b(?:acceptanceRate|declineCount|declinedOffers|deliveriesCount)\b/i,
        /\b(?:trail|history|previousPositions|positionAge)\b/i,
        /\bcurrentLocationAt\b/,
        /\bsortAt\b/,
      ]

      for (const pattern of FORBIDDEN_PATTERNS) {
        expect(codeOnly).not.toMatch(pattern)
      }
    })
  })

  describe('Spec 0069 / Value 5: CourierOpenOfferAdminDto never grows a per-rider count, timing, or history field', () => {
    it('CourierOpenOfferAdminDto properties equal the strict explicit allow list', () => {
      const { CourierOpenOfferAdminDto } = require('src/rest-api/courier/admin/dtos/courier.admin.dto')
      const openOffer = new CourierOpenOfferAdminDto({
        id: 'del-1',
        orderReference: 'ORD-1',
        pickupBusinessName: 'Taverna Volos',
        pickupName: 'Nikos',
        offeredAt: new Date('2026-12-12T10:00:00.000Z'),
        offerExpiresAt: null,
        offerGroupId: null,
      })

      // Spec 0069 (AC-5, value 5): one open offer on a rider's admin page; only order identity, restaurant,
      // untimed offer timestamp, and stack flag — never a count, rate, ranking, or response duration.
      const ALLOWED_OPEN_OFFER_PROPERTIES = [
        'deliveryId',
        'orderReference',
        'restaurantName',
        'offeredAt',
        'inStack',
      ].sort()

      expect(Object.keys(openOffer).sort()).toEqual(ALLOWED_OPEN_OFFER_PROPERTIES)
    })
  })
})
