import { execFileSync } from 'child_process'
import { randomUUID } from 'crypto'
import { Redis } from 'ioredis'
import { CacheService } from './cache.service'
import { RedisClient } from '../redis/models/RedisClient'
import {
  addCourierToRejectedList,
  takeBackSkipListEntry,
  getRejectedCourierIds,
  courierIdFromSkipListMember,
  getSkippedCouriersWithEnds,
} from './rejected-couriers'
import { CacheHelpers } from './cache.helpers'

// Probes whether Redis is listening before running real Redis tests.
// If Redis cannot be reached (e.g. running on a machine without Docker or with a closed port),
// describe.skip is used so the test suite skips cleanly and Jest exits 0 immediately — unless
// REQUIRE_REDIS=1 is set (spec 0060, AC-8), in which case this file throws at load time.
function checkRedisReachable(urlStr: string): boolean {
  try {
    const url = new URL(urlStr)
    const host = url.hostname || 'localhost'
    const port = url.port || '6379'
    const probe = `
      const net = require('net');
      const socket = net.createConnection({ host: '${host}', port: ${port}, timeout: 400 });
      socket.on('connect', () => { socket.end(); process.exit(0); });
      socket.on('timeout', () => { socket.destroy(); process.exit(1); });
      socket.on('error', () => { process.exit(1); });
    `
    execFileSync(process.execPath, ['-e', probe], { timeout: 1000 })
    return true
  } catch {
    return false
  }
}

const redisUrl = process.env.REDIS_URL || 'redis://localhost:6389'
const isRedisAvailable = checkRedisReachable(redisUrl)
// Spec 0060 (AC-8): with REQUIRE_REDIS=1 an unreachable Redis fails this file instead of skipping it, so a
// run that was meant to race real Redis can never pass having tested nothing.
if (!isRedisAvailable && process.env.REQUIRE_REDIS === '1') {
  throw new Error(`REQUIRE_REDIS=1 is set, but Redis at ${redisUrl} could not be reached`)
}
const describeSuite = isRedisAvailable ? describe : describe.skip

// Scope row 148 & spec 0060 (row 189): Each act writes its own entry `<courierId>|<uuid>` on a delivery's
// skip list sorted set in Redis, scored by its own end time.
describeSuite('Row 148 & Spec 0060: Skip list Lua script and sorted set operations (against real Redis)', () => {
  let redis: Redis
  let cacheService: CacheService

  // Non-colliding key prefix for raw sorted-set tests; every key created in a test is deleted afterwards.
  const testKey = `test-skip-list:del-148-${randomUUID()}`
  const keysToClean = new Set<string>([testKey])

  function freshDeliveryId(label: string): { deliveryId: string; key: string } {
    const deliveryId = `test-0060-${label}-${randomUUID()}`
    const key = CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId)
    keysToClean.add(key)
    return { deliveryId, key }
  }

  beforeAll(async () => {
    if (!isRedisAvailable) {
      return
    }
    const url = new URL(redisUrl)
    redis = new Redis({
      host: url.hostname,
      port: parseInt(url.port || '6379', 10),
      maxRetriesPerRequest: 0,
      connectTimeout: 500,
      retryStrategy: () => null,
      lazyConnect: true,
    })
    try {
      await redis.connect()
      cacheService = new CacheService(redis as unknown as RedisClient)
    } catch (err) {
      if (redis) {
        redis.disconnect()
      }
      throw err
    }
  })

  afterAll(async () => {
    if (redis) {
      try {
        if (keysToClean.size > 0) {
          await redis.del(...keysToClean)
        }
      } catch {}
      redis.disconnect()
    }
  })

  beforeEach(async () => {
    if (redis) {
      await redis.del(testKey)
    }
  })

  afterEach(async () => {
    jest.restoreAllMocks()
    if (redis && keysToClean.size > 0) {
      await redis.del(...keysToClean)
    }
  })

  // Done when (1): A rider put on a delivery's skip list can be offered it again once offerSkipMinutes
  // has passed for them, whatever riders were added after.
  // Done when (5): A test fails if a later add restarts an earlier rider's time.
  describe('Clause 1 & 5: Riders expire at their own time independently; later add never restarts earlier rider time', () => {
    it('rider-1 expires after their own duration even when rider-2 is added later', async () => {
      const t0 = 1000000000000 // fixed reference epoch ms

      // Step 1: Add rider-1 with 10s skip duration (ends at t0 + 10s)
      const res1 = await cacheService.addWithOwnExpiry(testKey, 'rider-1|a', t0, t0 + 10000)
      expect(res1).toBeUndefined()

      // Step 2: 5s later, add rider-2 with 10s skip duration (ends at t0 + 15s)
      const res2 = await cacheService.addWithOwnExpiry(testKey, 'rider-2|b', t0 + 5000, t0 + 15000)
      expect(res2).toBeUndefined()

      // Both riders count at t0 + 6s
      const countingAt6s = await cacheService.membersStillCounting(testKey, t0 + 6000)
      expect(countingAt6s.sort()).toEqual(['rider-1|a', 'rider-2|b'])

      // At t0 + 11s (rider-1's 10s has passed, but rider-2's 15s has NOT passed):
      // Rider-1 is NO LONGER counting (can be offered again), while rider-2 is STILL counting.
      const countingAt11s = await cacheService.membersStillCounting(testKey, t0 + 11000)
      expect(countingAt11s).toEqual(['rider-2|b'])
      expect(countingAt11s).not.toContain('rider-1|a')

      // At t0 + 16s (both have passed):
      const countingAt16s = await cacheService.membersStillCounting(testKey, t0 + 16000)
      expect(countingAt16s).toEqual([])
    })

    it('score in Redis sorted set remains rider-1 original end time after rider-2 is added', async () => {
      const t0 = 2000000000000
      await cacheService.addWithOwnExpiry(testKey, 'rider-1|a', t0, t0 + 10000)

      // Add rider-2 later with higher end time
      await cacheService.addWithOwnExpiry(testKey, 'rider-2|b', t0 + 5000, t0 + 15000)

      // Score for rider-1 must be exactly t0 + 10000, NOT reset to anything else
      const scoreRider1 = await redis.zscore(testKey, 'rider-1|a')
      const scoreRider2 = await redis.zscore(testKey, 'rider-2|b')

      expect(Number(scoreRider1)).toBe(t0 + 10000)
      expect(Number(scoreRider2)).toBe(t0 + 15000)
    })
  })

  // Done when (2): Undoing one entry leaves other entries and their end times untouched.
  describe('Clause 2: Undoing one entry leaves other entries and their end times untouched', () => {
    it('removing rider-1 entry leaves rider-2 entry on the skip list with its original score', async () => {
      const t0 = 3000000000000
      await cacheService.addWithOwnExpiry(testKey, 'rider-1|a', t0, t0 + 10000)
      await cacheService.addWithOwnExpiry(testKey, 'rider-2|b', t0, t0 + 20000)

      // Undo rider-1 entry
      await cacheService.removeMember(testKey, 'rider-1|a')

      // Rider-1 is gone
      const scoreRider1 = await redis.zscore(testKey, 'rider-1|a')
      expect(scoreRider1).toBeNull()

      // Rider-2 is still present and its end time is still intact
      const scoreRider2 = await redis.zscore(testKey, 'rider-2|b')
      expect(Number(scoreRider2)).toBe(t0 + 20000)

      // At t0 + 15000, rider-2 is still counting
      const counting = await cacheService.membersStillCounting(testKey, t0 + 15000)
      expect(counting).toEqual(['rider-2|b'])
    })
  })

  // Done when (3): Expired entries never keep a rider skipped.
  describe('Clause 3: Expired entries never keep a rider skipped, and Lua drops expired members', () => {
    it('exact end moment is exclusive: entry at now = end no longer counts', async () => {
      const t0 = 4000000000000
      const ends = t0 + 10000
      await cacheService.addWithOwnExpiry(testKey, 'rider-1|a', t0, ends)

      // 1 ms before end: still counting
      expect(await cacheService.membersStillCounting(testKey, ends - 1)).toEqual(['rider-1|a'])

      // Exactly at end: '(' bound makes it non-counting
      expect(await cacheService.membersStillCounting(testKey, ends)).toEqual([])

      // After end: non-counting
      expect(await cacheService.membersStillCounting(testKey, ends + 1)).toEqual([])
    })

    it('Lua script purges expired members via ZREMRANGEBYSCORE when adding a new member', async () => {
      const t0 = 5000000000000

      // Rider-1 ends at t0 + 5000
      await cacheService.addWithOwnExpiry(testKey, 'rider-1|a', t0, t0 + 5000)

      // Now is t0 + 8000: rider-1 has expired. We add rider-2 ending at t0 + 18000.
      await cacheService.addWithOwnExpiry(testKey, 'rider-2|b', t0 + 8000, t0 + 18000)

      // Check raw Redis members in sorted set: rider-1 must have been purged from the set!
      const rawMembers = await redis.zrange(testKey, 0, -1)
      expect(rawMembers).toEqual(['rider-2|b'])
      expect(rawMembers).not.toContain('rider-1|a')
    })

    it('Lua script sets key PEXPIRE to match last member remaining end time', async () => {
      const now = Date.now()
      const endMs = now + 60000

      await cacheService.addWithOwnExpiry(testKey, 'rider-ttl|a', now, endMs)

      const pttl = await redis.pttl(testKey)
      // PTTL should be close to 60000 ms (allowing slight test execution margin)
      expect(pttl).toBeGreaterThan(55000)
      expect(pttl).toBeLessThanOrEqual(60000)
    })
  })

  describe('Spec 0060 (AC-1, AC-2, AC-3, AC-8): per-act claims on real Redis', () => {
    // (a) The reported race: A adds, B adds, A takes back -> the rider still counts until B's end,
    // and A's own entry is actually gone (fails both if takeBack removes by courier id OR if add writes plain courierId).
    it('(a) reported race: A adds, B adds, A takes back -> A entry is gone and rider still counts until B end (AC-1, AC-2)', async () => {
      const { deliveryId, key } = freshDeliveryId('race-ab')
      const t0 = 1_800_000_000_000
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(t0)

      // Act A adds courier-A for 30 s (ends at t0 + 30_000).
      const claimA = await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 30)
      // Act B adds courier-A for 15 s (ends at t0 + 15_000).
      const claimB = await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 15)

      expect(claimA).not.toBe(claimB)
      expect(claimA).toMatch(/^courier-A\|/)
      expect(claimB).toMatch(/^courier-A\|/)
      expect(courierIdFromSkipListMember(claimA)).toBe('courier-A')
      expect(courierIdFromSkipListMember(claimB)).toBe('courier-A')

      // Act A loses the race and takes back ONLY its own claim.
      await takeBackSkipListEntry(cacheService, deliveryId, claimA)

      // Raw Redis check: A's claim was removed; B's claim survived with B's exact score.
      expect(await redis.zscore(key, claimA)).toBeNull()
      expect(Number(await redis.zscore(key, claimB))).toBe(t0 + 15_000)

      // Just before B's end: rider still counts as skipped.
      nowSpy.mockReturnValue(t0 + 14_999)
      expect(await getRejectedCourierIds(cacheService, deliveryId)).toEqual(['courier-A'])

      // At B's end (even though A's original end was t0 + 30_000): rider no longer counts.
      nowSpy.mockReturnValue(t0 + 15_000)
      expect(await getRejectedCourierIds(cacheService, deliveryId)).toEqual([])
    })

    // (b) Three acts A, B, C add; A and B take back -> rider counts until C's end.
    it('(b) three acts: A, B, C add and A, B take back -> rider counts until C end (AC-2)', async () => {
      const { deliveryId, key } = freshDeliveryId('race-abc')
      const t0 = 1_810_000_000_000
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(t0)

      const claimA = await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 40)
      nowSpy.mockReturnValue(t0 + 1_000)
      const claimB = await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 35)
      nowSpy.mockReturnValue(t0 + 2_000)
      const claimC = await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 20) // ends at t0 + 22_000

      // A and B lose and take back their own claims; C won.
      await takeBackSkipListEntry(cacheService, deliveryId, claimA)
      await takeBackSkipListEntry(cacheService, deliveryId, claimB)

      expect(await redis.zscore(key, claimA)).toBeNull()
      expect(await redis.zscore(key, claimB)).toBeNull()
      expect(Number(await redis.zscore(key, claimC))).toBe(t0 + 22_000)

      // Rider still counts 1 ms before C's end.
      nowSpy.mockReturnValue(t0 + 21_999)
      expect(await getRejectedCourierIds(cacheService, deliveryId)).toEqual(['courier-A'])

      // Rider stops counting at C's end (neither A's 40s nor B's 36s lingers).
      nowSpy.mockReturnValue(t0 + 22_000)
      expect(await getRejectedCourierIds(cacheService, deliveryId)).toEqual([])
    })

    // (c) Reading: two entries for one rider plus a plain old pre-deploy member (no `|`) -> each id once.
    it('(c) reading: two tagged entries for one rider plus a plain pre-deploy member returns each id once (AC-3)', async () => {
      const { deliveryId, key } = freshDeliveryId('read-dedup')
      const t0 = 1_820_000_000_000
      jest.spyOn(Date, 'now').mockReturnValue(t0)

      // Two tagged entries for courier-A
      await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 60)
      await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 90)
      // Plain old pre-deploy member (no `|`) written directly to Redis
      await redis.zadd(key, t0 + 60_000, 'courier-legacy')

      // Confirm Redis really holds 3 distinct members
      expect(await redis.zcard(key)).toBe(3)

      const ids = await getRejectedCourierIds(cacheService, deliveryId)
      expect(ids.sort()).toEqual(['courier-A', 'courier-legacy'])
      expect(ids).toHaveLength(2)
    })

    // (d) The key's expiry follows its last member, even when a shorter entry is added after a longer one.
    it('(d) key PEXPIRE follows its last member (never shortened by an earlier-ending add) (AC-1)', async () => {
      const { deliveryId, key } = freshDeliveryId('key-expiry')
      const now = Date.now()
      jest.spyOn(Date, 'now').mockReturnValue(now)

      // First add ends in 60 s
      await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 60)
      // Second add ends in only 10 s: the key must still stay alive for the 60 s entry!
      await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 10)

      const pttlAfterShorter = await redis.pttl(key)
      expect(pttlAfterShorter).toBeGreaterThan(50_000)
      expect(pttlAfterShorter).toBeLessThanOrEqual(60_000)

      // Third add ends in 120 s: the key expiry extends to 120 s.
      await addCourierToRejectedList(cacheService, deliveryId, 'courier-B', 120)
      const pttlAfterLonger = await redis.pttl(key)
      expect(pttlAfterLonger).toBeGreaterThan(110_000)
      expect(pttlAfterLonger).toBeLessThanOrEqual(120_000)
    })

    // (e) Taking back an entry that already ended (or does not exist) removes nothing and does not throw.
    it('(e) taking back an entry already ended removes nothing else and does not throw (AC-2)', async () => {
      const { deliveryId, key } = freshDeliveryId('take-back-ended')
      const t0 = 1_830_000_000_000
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(t0)

      // Entry A ends at t0 + 5_000
      const claimA = await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 5)

      // Advance past A's end; adding B purges expired A via ZREMRANGEBYSCORE
      nowSpy.mockReturnValue(t0 + 10_000)
      const claimB = await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 30)
      expect(await redis.zscore(key, claimA)).toBeNull()

      // Taking back the already-ended claimA must not throw and must leave claimB intact
      await expect(takeBackSkipListEntry(cacheService, deliveryId, claimA)).resolves.toBeUndefined()
      expect(Number(await redis.zscore(key, claimB))).toBe(t0 + 40_000)
      expect(await getRejectedCourierIds(cacheService, deliveryId)).toEqual(['courier-A'])

      // Taking back from a non-existent delivery key also does not throw
      await expect(
        takeBackSkipListEntry(cacheService, `test-0060-missing-${randomUUID()}`, 'courier-A|missing')
      ).resolves.toBeUndefined()
    })
  })

  describe('Edge cases and end-to-end helpers on real Redis', () => {
    it('membersStillCounting returns empty array on non-existent key', async () => {
      const result = await cacheService.membersStillCounting(`non-existent-key-${randomUUID()}`, Date.now())
      expect(result).toEqual([])
    })

    it('removeMember silently succeeds on non-existent key or member', async () => {
      await expect(
        cacheService.removeMember(`non-existent-key-${randomUUID()}`, 'non-member')
      ).resolves.not.toThrow()
    })

    it('addCourierToRejectedList, getRejectedCourierIds, and takeBackSkipListEntry work end-to-end', async () => {
      const { deliveryId } = freshDeliveryId('e2e')

      // Add courier-A twice (two distinct claims) and courier-B once
      const claimA1 = await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 60)
      const claimA2 = await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 60)
      const claimB = await addCourierToRejectedList(cacheService, deliveryId, 'courier-B', 60)

      expect(claimA1).not.toBe(claimA2)
      expect((await getRejectedCourierIds(cacheService, deliveryId)).sort()).toEqual(['courier-A', 'courier-B'])

      // Removing one of courier-A's claims still leaves courier-A skipped (via claimA2)
      await takeBackSkipListEntry(cacheService, deliveryId, claimA1)
      expect((await getRejectedCourierIds(cacheService, deliveryId)).sort()).toEqual(['courier-A', 'courier-B'])

      // Removing courier-A's second claim removes courier-A, leaving courier-B
      await takeBackSkipListEntry(cacheService, deliveryId, claimA2)
      expect(await getRejectedCourierIds(cacheService, deliveryId)).toEqual(['courier-B'])

      // Removing courier-B leaves the list empty
      await takeBackSkipListEntry(cacheService, deliveryId, claimB)
      expect(await getRejectedCourierIds(cacheService, deliveryId)).toEqual([])
    })
  })
  // Row 262: the no rider record's read, through the real ioredis client and ZRANGEBYSCORE ... WITHSCORES, the path the app uses.
  describe('Row 262: each skipped rider with until when, on real Redis', () => {
    it('membersWithEndsStillCounting gives each live member with its own end as a number, and leaves out ended ones', async () => {
      const t0 = 1000000000000
      await cacheService.addWithOwnExpiry(testKey, 'rider-1|a', t0, t0 + 60000)
      await cacheService.addWithOwnExpiry(testKey, 'rider-2|b', t0, t0 + 120000)
      await cacheService.addWithOwnExpiry(testKey, 'rider-3|c', t0, t0 + 5000)

      const result = await cacheService.membersWithEndsStillCounting(testKey, t0 + 10000)

      expect(result).toEqual([
        { member: 'rider-1|a', endsAtMs: t0 + 60000 },
        { member: 'rider-2|b', endsAtMs: t0 + 120000 },
      ])
    })

    it('getSkippedCouriersWithEnds after two acts by one rider and one by another: one row each, latest end, earliest first', async () => {
      const { deliveryId } = freshDeliveryId('262')
      const t0 = Date.now()
      const nowSpy = jest.spyOn(Date, 'now')

      nowSpy.mockReturnValue(t0)
      await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 600) // ends t0 + 10 min
      await addCourierToRejectedList(cacheService, deliveryId, 'courier-B', 300) // ends t0 + 5 min
      nowSpy.mockReturnValue(t0 + 60000)
      await addCourierToRejectedList(cacheService, deliveryId, 'courier-A', 1200) // ends t0 + 21 min

      nowSpy.mockReturnValue(t0 + 120000)
      const result = await getSkippedCouriersWithEnds(cacheService, deliveryId)

      expect(result).toEqual([
        { courierId: 'courier-B', until: new Date(t0 + 300000) },
        { courierId: 'courier-A', until: new Date(t0 + 60000 + 1200000) },
      ])
    })
  })
})
