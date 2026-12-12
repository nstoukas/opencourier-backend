import { Injectable } from '@nestjs/common'
import { RedisClient } from '../redis/models/RedisClient'

// KEYS[1] is the counter, ARGV[1] its lifetime in seconds. TTL answers -1 for a key with no expiry.
const INCREMENT_WITH_EXPIRY = `
local count = redis.call('INCR', KEYS[1])
if redis.call('TTL', KEYS[1]) == -1 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return count`

// Row 148: a sorted set where each member's score is the time (ms) it stops counting. KEYS[1] is the set,
// ARGV[1] the member, ARGV[2] now and ARGV[3] the member's end, both in ms. It drops members already
// past their end, adds this member with its end, then sets the key's own expiry to its last member's
// end, so Redis deletes the set once nobody in it counts any more.
// Spec 0060: each caller sends a member of its own (one per act), so there is no earlier end to keep. The
// script's answer (1) means nothing and is ignored: the caller already knows which member it wrote.
const ADD_WITH_OWN_EXPIRY = `
local now = tonumber(ARGV[2])
local ends = tonumber(ARGV[3])
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
redis.call('ZADD', KEYS[1], ends, ARGV[1])
local last = redis.call('ZRANGE', KEYS[1], -1, -1, 'WITHSCORES')
redis.call('PEXPIRE', KEYS[1], math.max(1, tonumber(last[2]) - now))
return 1`

@Injectable()
export class CacheService {
  constructor(private readonly redisClient: RedisClient) {}

  public async save<T>(key: string, value: T, ttlSeconds: number) {
    await this.redisClient.set(key, JSON.stringify(value), 'EX', ttlSeconds)
  }

  public async delete(key: string) {
    await this.redisClient.del(key)
  }

  public async get<T>(key: string): Promise<T | null> {
    const value = await this.redisClient.get(key)
    return value === null ? null : JSON.parse(value) // might throw an exception if not valid JSON
  }

  // The three below each run as one step in Redis, so two requests at the same moment can never both
  // pass the guard they implement (row 17, spec 0039: password reset codes).

  // Adds 1 and returns the new count. The expiry is set when the count has none (it was just
  // created), so the window runs from the first increment, not the latest. A Lua script runs in Redis
  // as one step: no crash or other request can land between the INCR and the EXPIRE, and a counter
  // that somehow lost its expiry gets one back instead of counting up forever.
  public async increment(key: string, ttlSeconds: number): Promise<number> {
    const count = await this.redisClient.eval(INCREMENT_WITH_EXPIRY, 1, key, ttlSeconds)
    return Number(count)
  }

  // Reads the value and deletes it in one step (GETDEL): of two callers at once, only one gets it.
  public async take<T>(key: string): Promise<T | null> {
    const value = await this.redisClient.getdel(key)
    return value === null ? null : JSON.parse(value)
  }

  // Saves only if the key does not exist yet (SET NX EX). True when this call saved it.
  public async setIfAbsent<T>(key: string, value: T, ttlSeconds: number): Promise<boolean> {
    const result = await this.redisClient.set(key, JSON.stringify(value), 'EX', ttlSeconds, 'NX')
    return result === 'OK'
  }

  public async getOrDefault<T>(key: string, defValue: T): Promise<T> {
    const value = await this.redisClient.get(key)
    return value === null ? defValue : JSON.parse(value) // might throw an exception if not valid JSON
  }

  // Row 148: sets whose members each count for their own time (a delivery's skip list). Adds the member
  // until `endsAtMs`, in one step in Redis (spec 0060: each act adds a member of its own).
  public async addWithOwnExpiry(key: string, member: string, nowMs: number, endsAtMs: number): Promise<void> {
    await this.redisClient.eval(ADD_WITH_OWN_EXPIRY, 1, key, member, nowMs, endsAtMs)
  }

  // The members whose end is still ahead of `nowMs`. An empty array when the key is missing.
  public async membersStillCounting(key: string, nowMs: number): Promise<string[]> {
    // '(' makes the bound exclusive: a member whose end is exactly now no longer counts.
    return this.redisClient.zrangebyscore(key, `(${nowMs}`, '+inf')
  }

  // Row 262: the same members with their own ends (the score each was written with), for a record that says until when.
  public async membersWithEndsStillCounting(key: string, nowMs: number): Promise<{ member: string; endsAtMs: number }[]> {
    // WITHSCORES answers one flat list, member then score, member then score.
    const flat = await this.redisClient.zrangebyscore(key, `(${nowMs}`, '+inf', 'WITHSCORES')
    const pairs: { member: string; endsAtMs: number }[] = []
    for (let i = 0; i + 1 < flat.length; i += 2) {
      // An index can read past the end as far as TypeScript knows, so each value is checked before use.
      const member = flat[i]
      const score = flat[i + 1]
      if (member !== undefined && score !== undefined) pairs.push({ member, endsAtMs: Number(score) })
    }
    return pairs
  }

  // Takes one member out and leaves the rest with their own ends. Redis deletes a set left empty.
  public async removeMember(key: string, member: string): Promise<void> {
    await this.redisClient.zrem(key, member)
  }
}
