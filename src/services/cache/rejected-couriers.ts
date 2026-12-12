import { randomUUID } from 'crypto'
import { CacheService } from './cache.service'
import { CacheHelpers } from './cache.helpers'

// How long a courier stays excluded from re-offers of one delivery after declining it, or after
// letting its offer expire (spec 0002), is the co-op setting offerSkipMinutes (row 144). Callers read it
// and pass it in seconds as `ttlSeconds`.
//
// Row 148: each entry on the list has an end time of its own (a Redis sorted set, scored by that end),
// so a later add to the same delivery never starts anyone else's time again.
//
// Spec 0060: each act that ends a rider's turn writes an entry of its own, `<courierId>|<random id>`,
// so two acts racing on one offer (a withdraw and a decline, an expiry and a decline) each hold their
// own entry. The act whose write lost takes back only the entry it wrote, never the winner's.

// What an add hands back: the exact member it wrote, the only thing its act may take back later.
// A plain type alias (another name for `string`) keeps the callers' intent readable.
export type SkipListClaim = string

// The separator between a rider's id and the act's own random id in a member.
const CLAIM_SEPARATOR = '|'

// The one place a courier is put on a delivery's skip list. Every call writes a new entry of its own,
// ending `ttlSeconds` from now, and returns it as the caller's claim. Throws when Redis fails (callers
// catch it, as they always have).
export async function addCourierToRejectedList(
  cacheService: CacheService,
  deliveryId: string,
  courierId: string,
  ttlSeconds: number
): Promise<SkipListClaim> {
  const rejectedKey = CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId)
  const claim: SkipListClaim = `${courierId}${CLAIM_SEPARATOR}${randomUUID()}`
  const now = Date.now()
  await cacheService.addWithOwnExpiry(rejectedKey, claim, now, now + ttlSeconds * 1000)
  return claim
}

// Takes back the one entry an act wrote (its claim), after the act's write lost. Every other entry,
// the same rider's from another act included, keeps its own end. An entry already ended removes nothing.
export async function takeBackSkipListEntry(
  cacheService: CacheService,
  deliveryId: string,
  claim: SkipListClaim
): Promise<void> {
  await cacheService.removeMember(CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId), claim)
}

// The rider id inside a member: the text before the last separator. A plain id written before
// spec 0060 has no separator and is the id itself.
export function courierIdFromSkipListMember(member: string): string {
  const at = member.lastIndexOf(CLAIM_SEPARATOR)
  return at === -1 ? member : member.slice(0, at)
}

// The couriers still skipped for this delivery: those with at least one entry whose end has not come
// yet, each id once. Every reader of the skip list (matching, stacking, add ons) goes through here.
export async function getRejectedCourierIds(cacheService: CacheService, deliveryId: string): Promise<string[]> {
  const members = await cacheService.membersStillCounting(
    CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId),
    Date.now()
  )
  // A Set keeps each id once: one rider can hold several entries, one per act.
  return [...new Set(members.map(courierIdFromSkipListMember))]
}

// Row 262: each rider still skipped for this delivery, with the end of their latest entry, earliest end first. Read for the
// "no other rider free" record after a hand back or a decline, so the trail says who is left out and until when.
export async function getSkippedCouriersWithEnds(
  cacheService: CacheService,
  deliveryId: string
): Promise<{ courierId: string; until: Date }[]> {
  const members = await cacheService.membersWithEndsStillCounting(
    CacheHelpers.getDeliveryRejectedCouriersKey(deliveryId),
    Date.now()
  )
  // A Map keeps one end per rider: the latest, since that is when the rider counts again.
  const latestEnd = new Map<string, number>()
  for (const { member, endsAtMs } of members) {
    const courierId = courierIdFromSkipListMember(member)
    latestEnd.set(courierId, Math.max(latestEnd.get(courierId) ?? 0, endsAtMs))
  }
  return [...latestEnd.entries()]
    .sort((a, b) => a[1] - b[1])
    .map(([courierId, endsAtMs]) => ({ courierId, until: new Date(endsAtMs) }))
}
