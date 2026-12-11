import { EnumDeliveryStatus } from '@prisma/types'
import { DISPATCH_ATTENTION_ROW_LIMIT } from 'src/constants'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryOfferView } from 'src/domains/delivery/types/delivery-offer-view.type'
import { DeliveryIssueRepository } from 'src/persistence/repositories/delivery-issue.repository'
import { DispatchBoardRepository, LiveDelivery } from 'src/persistence/repositories/dispatch-board.repository'
import { DispatchStopService } from 'src/services/dispatch-stop/dispatch-stop.service'
import { SosService } from 'src/services/sos/sos.service'
import { ATTENTION_KIND, AttentionRow, offerUnansweredRows, orderAttentionRows } from './dispatch-board'
import { DispatchBoardService } from './dispatch-board.service'

// Spec 0069 (row 220), AC-2 & AC-3:
// - An unanswered offer with no deadline (offerExpiresAt null) is marked stuck strictly past offerStuckMinutes.
// - Exactly at the limit, younger, with a deadline, or setting 0: not stuck.
// - Three stuck detail codes (STUCK_OFFER, STUCK_OFFER_PAIR, STUCK_OFFER_ADD_ON) keep their params; null stays null.
// - Offer rows carry offeredCourierId (while courierId stays null) and offeredRiderHasJob.
// - orderAttentionRows puts SOS first, then stuck offers (never cut by row limit), then ordinary rows.
describe('Spec 0069 AC-2 & AC-3: Stuck offer board mark, fields, and attention ordering', () => {
  const NOW = new Date('2026-12-12T12:00:00.000Z')
  const minutesAgo = (mins: number, extraMs = 0) => new Date(NOW.getTime() - mins * 60_000 - extraMs)

  const makeLiveDelivery = (overrides: Partial<LiveDelivery> = {}): LiveDelivery =>
    ({
      id: 'del-1',
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      courierId: null,
      matchedCourierId: 'rider-1',
      offeredAt: minutesAgo(15),
      offerExpiresAt: null,
      offerGroupId: null,
      stopSequence: null,
      addOnExtraMetres: null,
      addOnExtraSeconds: null,
      orderReference: 'ORD-1',
      pickupBusinessName: 'Taverna Volos',
      dropoffName: 'Kostas',
      dropoffBusinessName: null,
      createdAt: minutesAgo(20),
      readyAt: null,
      foodReadyAt: null,
      promisedReadyAt: null,
      undispatchedAt: null,
      arrivedAtPickupAt: null,
      pickupLocation: { latitude: 39.36, longitude: 22.94 },
      courier: null,
      ...overrides,
    }) as LiveDelivery

  const offerViewsFor = (entries: Array<[string, string | null]>): Map<string, DeliveryOfferView> =>
    new Map(
      entries.map(([deliveryId, name]) => [
        deliveryId,
        {
          matchedCourierId: 'rider-1',
          matchedCourierName: name,
          waitingForCourierSince: null,
        } as DeliveryOfferView,
      ])
    )

  describe('offerUnansweredRows stuck threshold and deadline rules (AC-2)', () => {
    it('marks an untimed offer as stuck when its age is strictly more than offerStuckMinutes (10 min + 1 ms)', () => {
      const delivery = makeLiveDelivery({
        id: 'del-stuck',
        offeredAt: minutesAgo(10, 1),
        offerExpiresAt: null,
      })

      const [row] = offerUnansweredRows([delivery], offerViewsFor([['del-stuck', 'Nikos P']]), NOW, 10)

      expect(row).toBeDefined()
      expect(row!.stuck).toBe(true)
      expect(row!.since).toEqual(delivery.offeredAt)
      expect(row!.detailCode).toBe('STUCK_OFFER')
      expect(row!.detailParams).toEqual({ rider: 'Nikos P' })
      expect(row!.detail).toBe('Stuck offer: Offered to Nikos P, unanswered')
    })

    it('does NOT mark an untimed offer stuck at exactly offerStuckMinutes (10 min + 0 ms — strictly greater than)', () => {
      const delivery = makeLiveDelivery({
        id: 'del-exact',
        offeredAt: minutesAgo(10, 0),
        offerExpiresAt: null,
      })

      const [row] = offerUnansweredRows([delivery], offerViewsFor([['del-exact', 'Nikos P']]), NOW, 10)

      expect(row!.stuck).toBe(false)
      expect(row!.detailCode).toBe('OFFERED')
      expect(row!.detail).toBe('Offered to Nikos P, unanswered')
    })

    it('does NOT mark an untimed offer stuck when younger than offerStuckMinutes', () => {
      const delivery = makeLiveDelivery({
        id: 'del-young',
        offeredAt: minutesAgo(9, 59_000),
        offerExpiresAt: null,
      })

      const [row] = offerUnansweredRows([delivery], offerViewsFor([['del-young', 'Nikos P']]), NOW, 10)

      expect(row!.stuck).toBe(false)
      expect(row!.detailCode).toBe('OFFERED')
    })

    it('NEVER marks an offer with a deadline (offerExpiresAt non-null) as stuck, even if offered long ago', () => {
      const delivery = makeLiveDelivery({
        id: 'del-timed',
        offeredAt: minutesAgo(60),
        offerExpiresAt: new Date(NOW.getTime() + 30_000),
      })

      const [row] = offerUnansweredRows([delivery], offerViewsFor([['del-timed', 'Nikos P']]), NOW, 10)

      expect(row!.since).toBeNull()
      expect(row!.stuck).toBe(false)
      expect(row!.detailCode).toBe('OFFERED')
      expect(row!.detail).not.toContain('Stuck offer')
    })

    it('NEVER marks any offer stuck when offerStuckMinutes is 0 (off)', () => {
      // Eight days old, no deadline, setting at 0.
      const delivery = makeLiveDelivery({
        id: 'del-8days',
        offeredAt: minutesAgo(8 * 24 * 60),
        offerExpiresAt: null,
      })

      const [row] = offerUnansweredRows([delivery], offerViewsFor([['del-8days', 'Nikos P']]), NOW, 0)

      expect(row!.stuck).toBe(false)
      expect(row!.detailCode).toBe('OFFERED')
    })
  })

  describe('offerUnansweredRows stuck detail codes (single, pair, add-on, null) (AC-2)', () => {
    it('maps OFFERED_PAIR to STUCK_OFFER_PAIR and keeps rider and otherOrder params', () => {
      const d1 = makeLiveDelivery({
        id: 'del-pair-1',
        orderReference: 'ORD-101',
        matchedCourierId: 'rider-1',
        offerGroupId: 'grp-1',
        offeredAt: minutesAgo(12),
      })
      const d2 = makeLiveDelivery({
        id: 'del-pair-2',
        orderReference: 'ORD-102',
        matchedCourierId: 'rider-1',
        offerGroupId: 'grp-1',
        offeredAt: minutesAgo(12),
      })

      const rows = offerUnansweredRows(
        [d1, d2],
        offerViewsFor([
          ['del-pair-1', 'Maria K'],
          ['del-pair-2', 'Maria K'],
        ]),
        NOW,
        10
      )

      expect(rows).toHaveLength(2)
      expect(rows[0]!.stuck).toBe(true)
      expect(rows[0]!.detailCode).toBe('STUCK_OFFER_PAIR')
      expect(rows[0]!.detailParams).toEqual({ rider: 'Maria K', otherOrder: 'ORD-102' })
      expect(rows[0]!.pairedDeliveryId).toBe('del-pair-2')
      expect(rows[0]!.pairedOrderReference).toBe('ORD-102')
    })

    it('maps OFFERED_ADD_ON and OFFERED_ADD_ON_NO_FIGURES to STUCK_OFFER_ADD_ON and keeps params', () => {
      const heldJob = makeLiveDelivery({
        id: 'del-job',
        status: EnumDeliveryStatus.ACCEPTED,
        courierId: 'rider-1',
        matchedCourierId: null,
        orderReference: 'ORD-JOB',
      })
      const addOnWithFigures = makeLiveDelivery({
        id: 'del-addon-fig',
        orderReference: 'ORD-ADD-1',
        matchedCourierId: 'rider-1',
        offeredAt: minutesAgo(15),
        stopSequence: [
          { deliveryId: 'del-job', stop: 'PICKUP' },
          { deliveryId: 'del-addon-fig', stop: 'PICKUP' },
          { deliveryId: 'del-job', stop: 'DROPOFF' },
          { deliveryId: 'del-addon-fig', stop: 'DROPOFF' },
        ],
        addOnExtraMetres: 1200,
        addOnExtraSeconds: 240,
      })
      const addOnNoFigures = makeLiveDelivery({
        id: 'del-addon-nofig',
        orderReference: 'ORD-ADD-2',
        matchedCourierId: 'rider-1',
        offeredAt: minutesAgo(15),
        stopSequence: [
          { deliveryId: 'del-job', stop: 'PICKUP' },
          { deliveryId: 'del-addon-nofig', stop: 'PICKUP' },
          { deliveryId: 'del-job', stop: 'DROPOFF' },
          { deliveryId: 'del-addon-nofig', stop: 'DROPOFF' },
        ],
        addOnExtraMetres: null,
        addOnExtraSeconds: null,
      })

      const rows = offerUnansweredRows(
        [heldJob, addOnWithFigures, addOnNoFigures],
        offerViewsFor([
          ['del-addon-fig', 'Eleni T'],
          ['del-addon-nofig', 'Eleni T'],
        ]),
        NOW,
        10
      )

      const figRow = rows.find((r) => r.deliveryId === 'del-addon-fig')!
      expect(figRow.stuck).toBe(true)
      expect(figRow.detailCode).toBe('STUCK_OFFER_ADD_ON')
      expect(figRow.detailParams).toEqual({ rider: 'Eleni T', job: 'ORD-JOB', extraKm: 1.2, extraMinutes: 4 })
      expect(figRow.addOn).toBe(true)
      expect(figRow.offeredRiderHasJob).toBe(true)

      const noFigRow = rows.find((r) => r.deliveryId === 'del-addon-nofig')!
      expect(noFigRow.stuck).toBe(true)
      expect(noFigRow.detailCode).toBe('STUCK_OFFER_ADD_ON')
      expect(noFigRow.detailParams).toEqual({ rider: 'Eleni T', job: 'ORD-JOB' })
      expect(noFigRow.offeredRiderHasJob).toBe(true)
    })

    it('keeps detailCode null when the rider name is missing, while still marking stuck: true', () => {
      const delivery = makeLiveDelivery({ id: 'del-noname', offeredAt: minutesAgo(20) })

      const [row] = offerUnansweredRows([delivery], offerViewsFor([['del-noname', null]]), NOW, 10)

      expect(row!.stuck).toBe(true)
      expect(row!.detailCode).toBeNull()
      expect(row!.detail).toBe('Stuck offer: Offered to a courier, unanswered')
    })
  })

  describe('offerUnansweredRows offeredCourierId & offeredRiderHasJob (AC-3, AC-4)', () => {
    it('sets offeredCourierId to matchedCourierId while leaving courierId null for Assign', () => {
      const offer = makeLiveDelivery({
        id: 'del-offer-1',
        matchedCourierId: 'rider-42',
        courierId: null,
        offeredAt: minutesAgo(2),
      })

      const [row] = offerUnansweredRows([offer], offerViewsFor([['del-offer-1', 'Giorgos']]), NOW, 10)

      expect(row!.offeredCourierId).toBe('rider-42')
      expect(row!.courierId).toBeNull()
      expect(row!.offeredRiderHasJob).toBe(false)
    })

    it('sets offeredRiderHasJob true when the offered rider holds another live job (ongoing or just taken), false when they only hold another open offer', () => {
      const offerForBusy = makeLiveDelivery({ id: 'del-off-busy', matchedCourierId: 'rider-busy', offeredAt: minutesAgo(3) })
      const heldJob = makeLiveDelivery({
        id: 'del-held',
        status: EnumDeliveryStatus.PICKED_UP,
        courierId: 'rider-busy',
        matchedCourierId: null,
      })

      const offerForPair1 = makeLiveDelivery({ id: 'del-p1', matchedCourierId: 'rider-free', offeredAt: minutesAgo(3) })
      const offerForPair2 = makeLiveDelivery({ id: 'del-p2', matchedCourierId: 'rider-free', offeredAt: minutesAgo(3) })

      const rows = offerUnansweredRows([offerForBusy, heldJob, offerForPair1, offerForPair2], new Map(), NOW, 10)

      expect(rows.find((r) => r.deliveryId === 'del-off-busy')!.offeredRiderHasJob).toBe(true)
      expect(rows.find((r) => r.deliveryId === 'del-p1')!.offeredRiderHasJob).toBe(false)
    })
  })

  describe('orderAttentionRows sorting and row limit (AC-2)', () => {
    const makeRow = (id: string, kind: string, sortAt: Date, extra: Partial<AttentionRow> = {}): AttentionRow => ({
      id,
      kind,
      since: sortAt,
      sortAt,
      deliveryId: id,
      sosId: null,
      issueId: null,
      threadId: null,
      status: null,
      courierId: null,
      orderReference: id,
      restaurantName: 'Shop',
      riderName: null,
      customerLabel: null,
      detail: id,
      detailCode: null,
      detailParams: null,
      held: false,
      ...extra,
    })

    it('sorts SOS first, then stuck offers, then all other rows, oldest first within each group', () => {
      const sosNewer = makeRow('sos-new', ATTENTION_KIND.SOS, minutesAgo(2))
      const sosOlder = makeRow('sos-old', ATTENTION_KIND.SOS, minutesAgo(5))
      // Even though stuckOlder is older than both SOS rows, value 3 keeps SOS on top.
      const stuckOlder = makeRow('stuck-old', ATTENTION_KIND.OFFER_UNANSWERED, minutesAgo(120), { stuck: true })
      const stuckNewer = makeRow('stuck-new', ATTENTION_KIND.OFFER_UNANSWERED, minutesAgo(15), { stuck: true })
      // Even though waitingOld is older than stuckNewer, stuck offers sort above ordinary rows.
      const waitingOld = makeRow('wait-old', ATTENTION_KIND.WAITING_FOR_RIDER, minutesAgo(60))
      const offerFresh = makeRow('offer-fresh', ATTENTION_KIND.OFFER_UNANSWERED, minutesAgo(3), { stuck: false })

      const { attention, attentionMore } = orderAttentionRows([
        offerFresh,
        waitingOld,
        stuckNewer,
        sosNewer,
        stuckOlder,
        sosOlder,
      ])

      expect(attention.map((r) => r.id)).toEqual([
        'sos-old',
        'sos-new',
        'stuck-old',
        'stuck-new',
        'wait-old',
        'offer-fresh',
      ])
      expect(attentionMore).toBe(0)
    })

    it('NEVER cuts stuck rows even when there are more stuck rows than DISPATCH_ATTENTION_ROW_LIMIT, and attentionMore counts only cut rows', () => {
      const sos = makeRow('sos-1', ATTENTION_KIND.SOS, minutesAgo(1))
      const stuckCount = DISPATCH_ATTENTION_ROW_LIMIT + 5
      const stuckRows = Array.from({ length: stuckCount }, (_, i) =>
        makeRow(`stuck-${String(i).padStart(2, '0')}`, ATTENTION_KIND.OFFER_UNANSWERED, minutesAgo(100 - i), {
          stuck: true,
        })
      )
      const ordinaryRows = Array.from({ length: 4 }, (_, i) =>
        makeRow(`wait-${i}`, ATTENTION_KIND.WAITING_FOR_RIDER, minutesAgo(50 - i))
      )

      const { attention, attentionMore } = orderAttentionRows([...ordinaryRows, ...stuckRows, sos])

      // SOS + every single stuck row survive; none of the ordinary rows fit.
      expect(attention).toHaveLength(1 + stuckCount)
      expect(attention[0]!.id).toBe('sos-1')
      expect(attention.slice(1).every((r) => r.stuck === true)).toBe(true)
      expect(attentionMore).toBe(4)
    })

    it('NEVER cuts SOS rows even when there are more SOS rows than DISPATCH_ATTENTION_ROW_LIMIT, and keeps stuck rows right after them', () => {
      const sosCount = DISPATCH_ATTENTION_ROW_LIMIT + 3
      const sosRows = Array.from({ length: sosCount }, (_, i) =>
        makeRow(`sos-${String(i).padStart(3, '0')}`, ATTENTION_KIND.SOS, minutesAgo(200 - i))
      )
      const stuck1 = makeRow('stuck-1', ATTENTION_KIND.OFFER_UNANSWERED, minutesAgo(40), { stuck: true })
      const stuck2 = makeRow('stuck-2', ATTENTION_KIND.OFFER_UNANSWERED, minutesAgo(25), { stuck: true })
      const ordinaryRows = Array.from({ length: 4 }, (_, i) =>
        makeRow(`wait-${i}`, ATTENTION_KIND.WAITING_FOR_RIDER, minutesAgo(60 - i))
      )

      const { attention, attentionMore } = orderAttentionRows([...ordinaryRows, stuck2, ...sosRows, stuck1])

      // Value 3 keeps every single SOS row on top, followed by every stuck row; only ordinary rows are cut.
      expect(attention).toHaveLength(sosCount + 2)
      expect(attention.slice(0, sosCount).map((r) => r.id)).toEqual(sosRows.map((r) => r.id))
      expect(attention.slice(sosCount).map((r) => r.id)).toEqual(['stuck-1', 'stuck-2'])
      expect(attentionMore).toBe(4)
    })

    it('fills remaining room under DISPATCH_ATTENTION_ROW_LIMIT with ordinary rows after SOS and stuck rows', () => {
      const sos = makeRow('sos-1', ATTENTION_KIND.SOS, minutesAgo(1))
      const stuck1 = makeRow('stuck-1', ATTENTION_KIND.OFFER_UNANSWERED, minutesAgo(30), { stuck: true })
      const stuck2 = makeRow('stuck-2', ATTENTION_KIND.OFFER_UNANSWERED, minutesAgo(20), { stuck: true })
      const ordinaryCount = DISPATCH_ATTENTION_ROW_LIMIT + 3
      const ordinaryRows = Array.from({ length: ordinaryCount }, (_, i) =>
        makeRow(`wait-${String(i).padStart(2, '0')}`, ATTENTION_KIND.WAITING_FOR_RIDER, minutesAgo(90 - i))
      )

      const { attention, attentionMore } = orderAttentionRows([...ordinaryRows, stuck2, sos, stuck1])

      const expectedOrdinaryShown = DISPATCH_ATTENTION_ROW_LIMIT - 3
      expect(attention).toHaveLength(DISPATCH_ATTENTION_ROW_LIMIT)
      expect(attention.slice(0, 3).map((r) => r.id)).toEqual(['sos-1', 'stuck-1', 'stuck-2'])
      expect(attentionMore).toBe(ordinaryCount - expectedOrdinaryShown)
    })
  })

  describe('DispatchBoardService.getBoard wires offerStuckMinutes once per build (AC-2)', () => {
    it('reads getOfferStuckMinutes from instanceConfig and marks stuck offers on the returned board', async () => {
      const getOfferStuckMinutes = jest.fn().mockResolvedValue(10)
      const stuckDelivery = makeLiveDelivery({
        id: 'del-board-stuck',
        offeredAt: minutesAgo(11),
        offerExpiresAt: null,
        matchedCourierId: 'rider-7',
      })
      const service = new DispatchBoardService(
        {
          findLiveDeliveries: jest.fn().mockResolvedValue([stuckDelivery]),
          findWorkingCouriers: jest.fn().mockResolvedValue([]),
          findDroppedOffBetween: jest.fn().mockResolvedValue([]),
        } as unknown as DispatchBoardRepository,
        { findOpen: jest.fn().mockResolvedValue([]) } as unknown as DeliveryIssueRepository,
        {
          getOfferViews: jest.fn().mockResolvedValue(offerViewsFor([['del-board-stuck', 'Kostas M']])),
        } as unknown as DeliveryDomainService,
        { listCurrent: jest.fn().mockResolvedValue([]) } as unknown as SosService,
        {
          adminOverview: jest.fn().mockResolvedValue({ current: null, scheduled: [], history: [] }),
        } as unknown as DispatchStopService,
        {
          instanceConfig: {
            getOfferTimingEnabled: jest.fn().mockResolvedValue(false),
            getPositionMaxAgeMinutes: jest.fn().mockResolvedValue(0),
            getOfferStuckMinutes,
          },
        } as unknown as ConfigDomainService,
        { findOpenForBoard: jest.fn().mockResolvedValue([]) } as any,
        { unreadThreadsForBoard: jest.fn().mockResolvedValue([]) } as any
      )

      const board = await service.getBoard(NOW)

      expect(getOfferStuckMinutes).toHaveBeenCalledTimes(1)
      expect(board.attention).toHaveLength(1)
      expect(board.attention[0]).toMatchObject({
        deliveryId: 'del-board-stuck',
        offeredCourierId: 'rider-7',
        offeredRiderHasJob: false,
        stuck: true,
        detailCode: 'STUCK_OFFER',
      })
    })
  })
})
