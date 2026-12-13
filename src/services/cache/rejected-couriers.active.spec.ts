import { CacheService } from './cache.service'
import { CacheHelpers } from './cache.helpers'
import {
  SkipListClaim,
  addCourierToRejectedList,
  takeBackSkipListEntry,
  courierIdFromSkipListMember,
  getRejectedCourierIds,
  getSkippedCouriersWithEnds,
} from './rejected-couriers'

// Scope rows 144, 148 & spec 0060 (row 189): Each act writes its own entry `<courierId>|<uuid>`
// on a delivery's skip list sorted set, returns it as a claim, and takes back only that exact claim.
describe('rejected-couriers cache helpers (rows 144, 148 & spec 0060)', () => {
  let mockCacheService: {
    addWithOwnExpiry: jest.Mock
    removeMember: jest.Mock
    membersStillCounting: jest.Mock
    membersWithEndsStillCounting: jest.Mock
  }

  const deliveryId = 'del-skip-1'
  const courierId = 'courier-1'
  const key = CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId)

  beforeEach(() => {
    mockCacheService = {
      addWithOwnExpiry: jest.fn().mockResolvedValue(undefined),
      removeMember: jest.fn().mockResolvedValue(undefined),
      membersStillCounting: jest.fn().mockResolvedValue([]),
      membersWithEndsStillCounting: jest.fn().mockResolvedValue([]),
    }
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('key format (row 148)', () => {
    it('uses delivery-skip-list:<id> sorted set key, not old array key', () => {
      expect(key).toBe(`delivery-skip-list:${deliveryId}`)
    })
  })

  describe('addCourierToRejectedList (AC-1)', () => {
    it('writes a fresh `<courierId>|<uuid>` member with nowMs and endsAtMs = now + ttlSeconds * 1000, and returns that claim', async () => {
      const fixedNow = 1732460000000
      jest.spyOn(Date, 'now').mockReturnValue(fixedNow)

      const claim: SkipListClaim = await addCourierToRejectedList(
        mockCacheService as unknown as CacheService,
        deliveryId,
        courierId,
        300
      )

      expect(claim).toMatch(new RegExp(`^${courierId}\\|[0-9a-f-]{36}$`, 'i'))
      expect(mockCacheService.addWithOwnExpiry).toHaveBeenCalledTimes(1)
      expect(mockCacheService.addWithOwnExpiry).toHaveBeenCalledWith(
        key,
        claim,
        fixedNow,
        fixedNow + 300 * 1000
      )
    })

    it('two calls for the same rider on the same delivery return two distinct claims', async () => {
      const claimA = await addCourierToRejectedList(
        mockCacheService as unknown as CacheService,
        deliveryId,
        courierId,
        420
      )
      const claimB = await addCourierToRejectedList(
        mockCacheService as unknown as CacheService,
        deliveryId,
        courierId,
        420
      )

      expect(claimA).not.toBe(claimB)
      expect(courierIdFromSkipListMember(claimA)).toBe(courierId)
      expect(courierIdFromSkipListMember(claimB)).toBe(courierId)
    })

    it('propagates Redis failure so callers can log or roll back (AC-7)', async () => {
      mockCacheService.addWithOwnExpiry.mockRejectedValueOnce(new Error('Redis down'))

      await expect(
        addCourierToRejectedList(mockCacheService as unknown as CacheService, deliveryId, courierId, 300)
      ).rejects.toThrow('Redis down')
    })
  })

  describe('takeBackSkipListEntry (AC-2, AC-5)', () => {
    it('calls removeMember with the delivery key and the exact claim', async () => {
      const claim: SkipListClaim = `${courierId}|11111111-1111-4111-8111-111111111111`

      await takeBackSkipListEntry(
        mockCacheService as unknown as CacheService,
        deliveryId,
        claim
      )

      expect(mockCacheService.removeMember).toHaveBeenCalledTimes(1)
      expect(mockCacheService.removeMember).toHaveBeenCalledWith(key, claim)
    })
  })

  describe('courierIdFromSkipListMember (AC-3)', () => {
    it('returns text before the last `|` for tagged members', () => {
      expect(courierIdFromSkipListMember('courier-1|abc-123')).toBe('courier-1')
      // Even if a rider id itself contained `|`, cutting at the last `|` preserves it.
      expect(courierIdFromSkipListMember('coop|courier-1|abc-123')).toBe('coop|courier-1')
    })

    it('returns the member itself when there is no `|` (plain pre-deploy member)', () => {
      expect(courierIdFromSkipListMember('courier-legacy')).toBe('courier-legacy')
    })
  })

  describe('getRejectedCourierIds (AC-3)', () => {
    it('strips tags at the last `|`, keeps plain legacy members, and returns each rider id once', async () => {
      const fixedNow = 1732460050000
      jest.spyOn(Date, 'now').mockReturnValue(fixedNow)
      mockCacheService.membersStillCounting.mockResolvedValueOnce([
        'courier-1|uuid-a',
        'courier-1|uuid-b',
        'courier-2',
        'courier-2|uuid-c',
        'courier-3|uuid-d',
      ])

      const result = await getRejectedCourierIds(
        mockCacheService as unknown as CacheService,
        deliveryId
      )

      expect(mockCacheService.membersStillCounting).toHaveBeenCalledWith(key, fixedNow)
      expect(result).toEqual(['courier-1', 'courier-2', 'courier-3'])
    })

    it('returns empty array when membersStillCounting returns empty array', async () => {
      mockCacheService.membersStillCounting.mockResolvedValueOnce([])

      const result = await getRejectedCourierIds(
        mockCacheService as unknown as CacheService,
        deliveryId
      )

      expect(result).toEqual([])
    })
  })
  // Row 262: each rider still skipped for the order, once, with the end of their latest entry, earliest end first, for
  // the no rider record that says who is left out and until when.
  describe('getSkippedCouriersWithEnds (row 262)', () => {
    it('reads the delivery skip list key with Date.now()', async () => {
      const fixedNow = 1732460050000
      jest.spyOn(Date, 'now').mockReturnValue(fixedNow)

      await getSkippedCouriersWithEnds(mockCacheService as unknown as CacheService, deliveryId)

      expect(mockCacheService.membersWithEndsStillCounting).toHaveBeenCalledWith(key, fixedNow)
    })

    it('a rider with two entries (a decline and a hand back) gives one row with the LATER end', async () => {
      mockCacheService.membersWithEndsStillCounting.mockResolvedValueOnce([
        { member: 'courier-1|uuid-late', endsAtMs: 1732460900000 },
        { member: 'courier-1|uuid-early', endsAtMs: 1732460300000 },
      ])

      const result = await getSkippedCouriersWithEnds(mockCacheService as unknown as CacheService, deliveryId)

      expect(result).toEqual([{ courierId: 'courier-1', until: new Date(1732460900000) }])
    })

    it('rows come earliest end first, whatever order Redis gave them', async () => {
      mockCacheService.membersWithEndsStillCounting.mockResolvedValueOnce([
        { member: 'courier-late|u1', endsAtMs: 3000 },
        { member: 'courier-early|u2', endsAtMs: 1000 },
        { member: 'courier-middle|u3', endsAtMs: 2000 },
      ])

      const result = await getSkippedCouriersWithEnds(mockCacheService as unknown as CacheService, deliveryId)

      expect(result.map((row) => row.courierId)).toEqual(['courier-early', 'courier-middle', 'courier-late'])
      expect(result.map((row) => row.until.getTime())).toEqual([1000, 2000, 3000])
    })

    it('a plain member written before spec 0060 (no separator) is the rider id itself', async () => {
      mockCacheService.membersWithEndsStillCounting.mockResolvedValueOnce([
        { member: 'courier-legacy', endsAtMs: 5000 },
      ])

      const result = await getSkippedCouriersWithEnds(mockCacheService as unknown as CacheService, deliveryId)

      expect(result).toEqual([{ courierId: 'courier-legacy', until: new Date(5000) }])
    })

    it('nobody skipped gives an empty list', async () => {
      const result = await getSkippedCouriersWithEnds(mockCacheService as unknown as CacheService, deliveryId)

      expect(result).toEqual([])
    })

    it('propagates a Redis failure (the caller decides what to write)', async () => {
      mockCacheService.membersWithEndsStillCounting.mockRejectedValueOnce(new Error('Redis down'))

      await expect(
        getSkippedCouriersWithEnds(mockCacheService as unknown as CacheService, deliveryId)
      ).rejects.toThrow('Redis down')
    })
  })
})
