import type { ChatUnreadThread } from 'src/domains/chat/chat.domain.service'
import { EnumCourierStatus, EnumDeliveryIssueReason, EnumDeliveryStatus } from '@prisma/types'
import { DISPATCH_ATTENTION_ROW_LIMIT, INSTANCE_TIMEZONE } from 'src/constants'
import { dayjs } from 'src/core/utils/time'
import { SentenceParams } from 'src/localization/coded-sentence'
import { translate } from 'src/localization/translate'
import { median } from 'src/domains/partner/wait-record'
import { DeliveryOfferView } from 'src/domains/delivery/types/delivery-offer-view.type'
import { addOnFigures, addOnJobIdOf, isAddOnOffer } from 'src/domains/delivery/add-on'
import { DeliveredToday, LiveDelivery, WorkingCourier } from 'src/persistence/repositories/dispatch-board.repository'
import { OpenDeliveryIssue } from 'src/persistence/repositories/delivery-issue.repository'
import { SosIncidentWithPeople } from 'src/persistence/repositories/sos-incident.repository'
import { OwedMoneyOrder } from 'src/persistence/repositories/owed-money.repository'
import { OwedMoneyItem, oldestRetried } from 'src/services/owed-money/owed-money'
import { OpenRemovalRequest } from 'src/persistence/repositories/removal-request.repository'
import { DELIVERY_ISSUE_REASON_TO_HUMAN, DELIVERY_PICKED_UP_STATUSES } from 'src/shared-types'

// Spec 0034. Plain functions, so each rule of the board can be tested on its own. A row's kind
// depends only on the state of the delivery, the report or the SOS, never on how long a rider has
// spent on anything in their own hands (AC-10), and no figure here is per rider.

const TO_PICKUP: EnumDeliveryStatus[] = [
  EnumDeliveryStatus.ACCEPTED,
  EnumDeliveryStatus.DISPATCHED,
  EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION,
]
const TO_DROPOFF: EnumDeliveryStatus[] = [
  EnumDeliveryStatus.PICKED_UP,
  EnumDeliveryStatus.ON_THE_WAY,
  EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
]

const MINUTE_MS = 60_000

export const ATTENTION_KIND = {
  SOS: 'SOS',
  WAITING_FOR_RIDER: 'WAITING_FOR_RIDER',
  OFFER_UNANSWERED: 'OFFER_UNANSWERED',
  RESTAURANT_LATE: 'RESTAURANT_LATE',
  RIDER_REPORT: 'RIDER_REPORT',
  REMOVAL_REQUEST: 'REMOVAL_REQUEST',
  UNREAD_MESSAGE: 'UNREAD_MESSAGE',
  // Spec 0109: a payment, charge or money record still missing more than a day after it was earned.
  MONEY_UNFINISHED: 'MONEY_UNFINISHED',
} as const

export type AttentionRow = {
  id: string
  // A plain string, not a closed union: rows 24 and 111 add kinds (spec 0034's contract).
  kind: string
  // Null means the page shows no minutes: an offer with its deadline running (AC-5).
  since: Date | null
  // Sorting only, never sent: an offer's place in the list must not need its time on the wire.
  sortAt: Date
  deliveryId: string | null
  sosId: string | null
  issueId: string | null
  threadId: string | null
  status: EnumDeliveryStatus | null
  courierId: string | null
  orderReference: string | null
  restaurantName: string | null
  riderName: string | null
  customerLabel: string | null
  detail: string
  // Spec 0054 (AC-2, review of 2026-11-22): `detail` as a code (a key of `server.board` in
  // src/localization/en.ts) with its values, so the admin page says it in its reader's language. A `note`
  // value is the person's own words, shown on a second line as written. Null when the line has no words of
  // the co-op's own (a chat preview, an SOS line) or a name it needs is missing: the page then shows `detail`.
  detailCode: string | null
  detailParams: SentenceParams | null
  held: boolean
  // Only on an OFFER_UNANSWERED row (spec 0069): the rider the offer is to (`courierId` stays the holder, which Assign
  // reads), whether that rider holds a job now (the Withdraw dialog's Offline tick), and whether the offer is stuck
  // (no deadline, older than the co-op's offerStuckMinutes).
  offeredCourierId?: string
  offeredRiderHasJob?: boolean
  stuck?: boolean
  // Only on a REMOVAL_REQUEST row (spec 0035): the request, and whether the food is with the rider.
  removalRequestId?: string
  pickedUp?: boolean
  // Only on an OFFER_UNANSWERED row of a stack (spec 0048, AC-12): the other order offered with it.
  pairedDeliveryId?: string
  pairedOrderReference?: string | null
  // Row 81 (AC-12): true on an OFFER_UNANSWERED row of an add on, one more order offered to a rider on a job;
  // the paired fields above then name that job.
  addOn?: boolean
}

// A row's `detailCode` and `detailParams` (spec 0054): no params without a code.
function codedDetail(code: string | null, params: SentenceParams): Pick<AttentionRow, 'detailCode' | 'detailParams'> {
  return code ? { detailCode: code, detailParams: params } : { detailCode: null, detailParams: null }
}

export type DispatchBoardCards = {
  active: { total: number; toPickup: number; toDropoff: number }
  waiting: { total: number; oldestWaitingMinutes: number | null }
  // Row 221: `free` counts only riders matching could reach; `noPosition` the free ones it cannot (no position,
  // or one older than the co-op's limit), so the board says why waiting orders find nobody.
  couriers: { total: number; busy: number; free: number; lastCall: number; noPosition: number }
  deliveredToday: { total: number; medianMinutes: number | null }
}

export type DispatchMapCourier = {
  id: string
  name: string
  latitude: number
  longitude: number
  state: 'FREE' | 'BUSY'
  carrying: { deliveryId: string; orderReference: string | null; offered: boolean; paired?: boolean }[]
}

export type DispatchMapWaitingDelivery = {
  deliveryId: string
  orderReference: string | null
  latitude: number
  longitude: number
}

export type DispatchMap = { couriers: DispatchMapCourier[]; waitingDeliveries: DispatchMapWaitingDelivery[] }

function clock(date: Date): string {
  return dayjs(date).tz(INSTANCE_TIMEZONE).format('HH:mm')
}

function isLooking(delivery: LiveDelivery): boolean {
  return delivery.status === EnumDeliveryStatus.ASSIGNING_COURIER && !delivery.courierId
}

function isCarried(delivery: LiveDelivery): boolean {
  return TO_PICKUP.includes(delivery.status) || TO_DROPOFF.includes(delivery.status)
}

function riderNameOf(delivery: LiveDelivery): string | null {
  return delivery.courier ? `${delivery.courier.firstName} ${delivery.courier.lastName}`.trim() : null
}

// The fields every row about a delivery shares.
function deliveryFields(delivery: {
  status: EnumDeliveryStatus
  courierId: string | null
  orderReference: string | null
  pickupBusinessName: string
  dropoffName: string
  dropoffBusinessName: string | null
}) {
  return {
    status: delivery.status,
    courierId: delivery.courierId,
    orderReference: delivery.orderReference,
    restaurantName: delivery.pickupBusinessName,
    // `||`, not `??`: an order with no business stores an empty business name (row 140); trimmed, so a
    // name of only spaces falls back too (row 140 review).
    customerLabel: delivery.dropoffBusinessName?.trim() || delivery.dropoffName,
  }
}

const NO_SOURCE_IDS = { sosId: null, issueId: null, threadId: null }

export function buildCards(
  live: LiveDelivery[],
  couriers: WorkingCourier[],
  delivered: DeliveredToday[],
  now: Date
): DispatchBoardCards {
  const toPickup = live.filter((d) => TO_PICKUP.includes(d.status)).length
  const toDropoff = live.filter((d) => TO_DROPOFF.includes(d.status)).length
  const waiting = live.filter(isLooking)
  const oldest = waiting.reduce<Date | null>(
    (soonest, d) => (soonest === null || d.createdAt < soonest ? d.createdAt : soonest),
    null
  )
  const online = couriers.filter((c) => c.status === EnumCourierStatus.ONLINE)
  const busy = online.filter((c) => c.busy).length
  const idle = online.filter((c) => !c.busy)
  const free = idle.filter((c) => c.reachable).length
  const lastCall = couriers.filter((c) => c.status === EnumCourierStatus.LAST_CALL).length
  const doorToDoor = delivered.map((d) => (d.occurredAt.getTime() - d.createdAt.getTime()) / MINUTE_MS)

  return {
    active: { total: toPickup + toDropoff, toPickup, toDropoff },
    waiting: {
      total: waiting.length,
      oldestWaitingMinutes: oldest === null ? null : Math.floor((now.getTime() - oldest.getTime()) / MINUTE_MS),
    },
    couriers: { total: online.length + lastCall, busy, free, lastCall, noPosition: idle.length - free },
    deliveredToday: {
      total: delivered.length,
      medianMinutes: doorToDoor.length === 0 ? null : Math.round(median(doorToDoor)),
    },
  }
}

// AC-4. Nobody is offered this delivery. A held one (specs 0031 and 0033) stays listed and says why.
export function waitingForRiderRows(
  live: LiveDelivery[],
  offerViews: Map<string, DeliveryOfferView>,
  offerTimingEnabled: boolean,
  now: Date,
  // Row 369: during a dispatch stop nothing is offered to anyone, so the row says that instead.
  dispatchStopped = false
): AttentionRow[] {
  return live
    .filter((d) => isLooking(d) && !d.matchedCourierId)
    .map((delivery) => {
      const waitingSince = offerViews.get(delivery.id)?.waitingForCourierSince ?? null
      const readyTime = delivery.foodReadyAt ?? delivery.readyAt
      const held =
        waitingSince === null &&
        (delivery.undispatchedAt !== null || offerTimingEnabled) &&
        readyTime !== null &&
        readyTime > now
      const since = waitingSince ?? delivery.createdAt
      return {
        id: `${ATTENTION_KIND.WAITING_FOR_RIDER}:${delivery.id}`,
        kind: ATTENTION_KIND.WAITING_FOR_RIDER,
        since,
        sortAt: since,
        deliveryId: delivery.id,
        ...NO_SOURCE_IDS,
        ...deliveryFields(delivery),
        riderName: null,
        ...waitingDetail(held ? readyTime : null, dispatchStopped),
        held,
      }
    })
}

// The words of a waiting row, in English and by code. `heldUntil`: when the food of a held order is ready, else null.
function waitingDetail(heldUntil: Date | null, dispatchStopped: boolean) {
  if (dispatchStopped) {
    return { detail: 'Waiting, dispatch is stopped', ...codedDetail('WAITING_DISPATCH_STOPPED', {}) }
  }
  if (heldUntil) {
    return {
      detail: `Not offered yet, food ready ${clock(heldUntil)}`,
      ...codedDetail('NOT_OFFERED_YET', { readyAt: heldUntil.toISOString() }),
    }
  }
  return { detail: 'No rider yet', ...codedDetail('NO_COURIER_ACCEPTED', {}) }
}

// AC-5. An offer with its deadline running sends no time at all, so a normal offer never shows a
// rider's response time. Only an offer that never expires, usually a dead phone, shows its minutes.
// Spec 0069 (AC-2): `now` and `stuckMinutes` (the co-op's offerStuckMinutes, 0 = never) mark an offer with no deadline as
// stuck once it is strictly older than that; a stuck row says so in its words. The mark is about the offer, never a sum
// or a ranking of the rider (value 5).
export function offerUnansweredRows(
  live: LiveDelivery[],
  offerViews: Map<string, DeliveryOfferView>,
  now: Date = new Date(),
  stuckMinutes = 0
): AttentionRow[] {
  return live
    .filter((d) => isLooking(d) && d.matchedCourierId)
    .map((delivery) => withOfferedRider(offerRow(delivery, live, offerViews), delivery, live, now, stuckMinutes))
}

// Spec 0069: the offered rider, whether they hold a job (an order they carry or have just taken: the same "holds" the
// limit of two reads), and the stuck mark with its words.
function withOfferedRider(
  row: AttentionRow,
  delivery: LiveDelivery,
  live: LiveDelivery[],
  now: Date,
  stuckMinutes: number
): AttentionRow {
  const offeredCourierId = delivery.matchedCourierId as string
  const offeredRiderHasJob = live.some((d) => d.id !== delivery.id && d.courierId === offeredCourierId)
  const stuck = stuckMinutes > 0 && row.since !== null && now.getTime() - row.since.getTime() > stuckMinutes * 60_000
  if (!stuck) return { ...row, offeredCourierId, offeredRiderHasJob, stuck: false }
  const stuckCode =
    row.detailCode === 'OFFERED_PAIR'
      ? 'STUCK_OFFER_PAIR'
      : row.detailCode === 'OFFERED_ADD_ON' || row.detailCode === 'OFFERED_ADD_ON_NO_FIGURES'
      ? 'STUCK_OFFER_ADD_ON'
      : row.detailCode === 'OFFERED'
      ? 'STUCK_OFFER'
      : null
  return {
    ...row,
    offeredCourierId,
    offeredRiderHasJob,
    stuck: true,
    detail: `Stuck offer: ${row.detail}`,
    ...(stuckCode ? { detailCode: stuckCode } : {}),
  }
}

// One offer's row, as before spec 0069.
function offerRow(
  delivery: LiveDelivery,
  live: LiveDelivery[],
  offerViews: Map<string, DeliveryOfferView>
): AttentionRow {
  const offeredAt = delivery.offeredAt ?? delivery.createdAt
  const name = offerViews.get(delivery.id)?.matchedCourierName ?? null
  // Spec 0048 (AC-12): one of two orders offered together. The row names the other, so an admin sees
  // the pair (answered together by the rider) rather than two unrelated offers.
  const partner = stackPartnerOf(delivery, live)
  if (partner) {
    return {
      id: `${ATTENTION_KIND.OFFER_UNANSWERED}:${delivery.id}`,
      kind: ATTENTION_KIND.OFFER_UNANSWERED,
      since: delivery.offerExpiresAt === null ? offeredAt : null,
      sortAt: offeredAt,
      deliveryId: delivery.id,
      ...NO_SOURCE_IDS,
      ...deliveryFields(delivery),
      riderName: name,
      detail: `Offered to ${name ?? 'a courier'} together with ${
        partner.orderReference ?? 'another order'
      }, unanswered`,
      ...codedDetail(name && partner.orderReference ? 'OFFERED_PAIR' : null, {
        rider: name,
        otherOrder: partner.orderReference,
      }),
      held: false,
      pairedDeliveryId: partner.id,
      pairedOrderReference: partner.orderReference,
    }
  }
  // Row 81 (AC-12): one more order offered to a rider on a job. The row names the job and what it adds.
  const job = addOnJobOf(delivery, live)
  if (job) {
    const figures = addOnFigures(delivery.addOnExtraMetres, delivery.addOnExtraSeconds)
    const adds = figures ? ` (+${figures.extraKm} km, +${figures.extraMinutes} min)` : ''
    return {
      id: `${ATTENTION_KIND.OFFER_UNANSWERED}:${delivery.id}`,
      kind: ATTENTION_KIND.OFFER_UNANSWERED,
      since: delivery.offerExpiresAt === null ? offeredAt : null,
      sortAt: offeredAt,
      deliveryId: delivery.id,
      ...NO_SOURCE_IDS,
      ...deliveryFields(delivery),
      riderName: name,
      detail: `Offered to ${name ?? 'a courier'} as one more order on the way with ${
        job.orderReference ?? 'their job'
      }${adds}, unanswered`,
      ...codedDetail(name && job.orderReference ? (figures ? 'OFFERED_ADD_ON' : 'OFFERED_ADD_ON_NO_FIGURES') : null, {
        rider: name,
        job: job.orderReference,
        ...(figures ? { extraKm: figures.extraKm, extraMinutes: figures.extraMinutes } : {}),
      }),
      held: false,
      pairedDeliveryId: job.id,
      pairedOrderReference: job.orderReference,
      addOn: true,
    }
  }
  return {
    id: `${ATTENTION_KIND.OFFER_UNANSWERED}:${delivery.id}`,
    kind: ATTENTION_KIND.OFFER_UNANSWERED,
    since: delivery.offerExpiresAt === null ? offeredAt : null,
    sortAt: offeredAt,
    deliveryId: delivery.id,
    ...NO_SOURCE_IDS,
    ...deliveryFields(delivery),
    riderName: name,
    detail: `Offered to ${name ?? 'a courier'}, unanswered`,
    ...codedDetail(name ? 'OFFERED' : null, { rider: name }),
    held: false,
  }
}

// Row 81 (AC-12): for an open add on offer, the job it would ride with: the delivery its stop list names,
// carried by the rider it is offered to. null for anything else.
function addOnJobOf(delivery: LiveDelivery, live: LiveDelivery[]): LiveDelivery | null {
  if (!isAddOnOffer(delivery)) return null
  const jobId = addOnJobIdOf(delivery)
  return live.find((d) => d.id === jobId && isCarried(d) && d.courierId === delivery.matchedCourierId) ?? null
}

// Spec 0048 (AC-12): the other delivery of the same stack, offered to the same rider or carried by them,
// or null for a delivery on its own.
function stackPartnerOf(delivery: LiveDelivery, live: LiveDelivery[]): LiveDelivery | null {
  if (!delivery.offerGroupId) return null
  const riderOf = (d: LiveDelivery) => (isLooking(d) ? d.matchedCourierId : d.courierId)
  const rider = riderOf(delivery)
  if (!rider) return null
  return (
    live.find((d) => d.id !== delivery.id && d.offerGroupId === delivery.offerGroupId && riderOf(d) === rider) ?? null
  )
}

// AC-6. The rider is at the restaurant, the food is not marked ready and the promised time has gone.
export function restaurantLateRows(live: LiveDelivery[], now: Date): AttentionRow[] {
  const late: AttentionRow[] = []
  for (const delivery of live) {
    const promised = delivery.promisedReadyAt
    if (
      delivery.status !== EnumDeliveryStatus.COURIER_ARRIVED_AT_PICKUP_LOCATION ||
      delivery.foodReadyAt !== null ||
      promised === null ||
      promised >= now
    ) {
      continue
    }
    const riderName = riderNameOf(delivery)
    late.push({
      id: `${ATTENTION_KIND.RESTAURANT_LATE}:${delivery.id}`,
      kind: ATTENTION_KIND.RESTAURANT_LATE,
      since: promised,
      sortAt: promised,
      deliveryId: delivery.id,
      ...NO_SOURCE_IDS,
      ...deliveryFields(delivery),
      riderName,
      detail: `${riderName ?? 'A courier'} waiting at ${delivery.pickupBusinessName}, food was due ${clock(promised)}`,
      ...codedDetail(riderName ? 'RESTAURANT_LATE' : null, {
        rider: riderName,
        restaurant: delivery.pickupBusinessName,
        promisedAt: promised.toISOString(),
      }),
      held: false,
    })
  }
  return late
}

function reasonWords(reason: EnumDeliveryIssueReason): string {
  return DELIVERY_ISSUE_REASON_TO_HUMAN[reason]
}

// AC-7. A report nobody has handled, whatever the delivery's status. The note is the second line.
export function riderReportRows(issues: OpenDeliveryIssue[]): AttentionRow[] {
  return issues.map((issue) => {
    const riderName = `${issue.courier.firstName} ${issue.courier.lastName}`.trim()
    const headline = `${riderName} reported: ${reasonWords(issue.reason)}`
    return {
      id: `${ATTENTION_KIND.RIDER_REPORT}:${issue.id}`,
      kind: ATTENTION_KIND.RIDER_REPORT,
      since: issue.createdAt,
      sortAt: issue.createdAt,
      deliveryId: issue.deliveryId,
      sosId: null,
      issueId: issue.id,
      threadId: null,
      ...deliveryFields(issue.delivery),
      riderName,
      detail: issue.note ? `${headline}\n${issue.note}` : headline,
      ...codedDetail('RIDER_REPORT', { rider: riderName, reason: issue.reason, note: issue.note }),
      held: false,
    }
  })
}

// Spec 0035, AC-6: an open removal request. The note is the second line. `pickedUp` comes from this
// read, and the approve sends it back, so a stale board can never cancel an order (AC-8). Nothing
// here counts or ranks a rider's requests (AC-22).
export function removalRequestRows(requests: OpenRemovalRequest[]): AttentionRow[] {
  return requests.map((request) => {
    const riderName = `${request.courier.firstName} ${request.courier.lastName}`.trim()
    const pickedUp = DELIVERY_PICKED_UP_STATUSES.includes(request.delivery.status)
    const paid = request.paidToRider ? 'Paid' : 'Not paid'
    const consequence = pickedUp ? '. Food already picked up: approving cancels the order.' : ''
    const headline = `${riderName} asks to come off this order: ${request.label} (${paid})${consequence}`
    return {
      id: `${ATTENTION_KIND.REMOVAL_REQUEST}:${request.id}`,
      kind: ATTENTION_KIND.REMOVAL_REQUEST,
      since: request.createdAt,
      sortAt: request.createdAt,
      deliveryId: request.deliveryId,
      ...NO_SOURCE_IDS,
      ...deliveryFields(request.delivery),
      riderName,
      detail: request.note ? `${headline}\n${request.note}` : headline,
      ...codedDetail(`REMOVAL_${request.paidToRider ? 'PAID' : 'NOT_PAID'}${pickedUp ? '_PICKED_UP' : ''}`, {
        rider: riderName,
        label: request.label,
        // The label as copied when the rider asked (spec 0054, AC-7); the English one when it had no Greek.
        // Read through a cast, as removal-request.service.ts does, so this compiles against a Prisma client
        // generated before the column existed.
        labelEl: (request as { labelEl?: string | null }).labelEl ?? request.label,
        note: request.note,
      }),
      held: false,
      removalRequestId: request.id,
      pickedUp,
    }
  })
}

// The longest piece of a chat message a board row repeats; the rest is one click away.
export const UNREAD_MESSAGE_PREVIEW_LENGTH = 140

// Spec 0034 (chat), AC-17: a thread with a message dispatch has not read. `since` is the oldest unread
// message. The row shows the rider or restaurant and the newest unread message they wrote (never a
// dispatch reply or a SYSTEM line under their name); nothing here counts or times a rider's messages.
export function unreadMessageRows(threads: ChatUnreadThread[]): AttentionRow[] {
  return threads.map((thread) => {
    const body = thread.lastMessageBody ?? ''
    const preview =
      body.length > UNREAD_MESSAGE_PREVIEW_LENGTH ? `${body.slice(0, UNREAD_MESSAGE_PREVIEW_LENGTH)}…` : body
    const isRider = thread.courierId !== null
    return {
      id: `${ATTENTION_KIND.UNREAD_MESSAGE}:${thread.threadId}`,
      kind: ATTENTION_KIND.UNREAD_MESSAGE,
      since: thread.oldestUnreadAt,
      sortAt: thread.oldestUnreadAt,
      deliveryId: null,
      sosId: null,
      issueId: null,
      threadId: thread.threadId,
      status: null,
      courierId: thread.courierId,
      orderReference: null,
      restaurantName: isRider ? null : thread.name,
      riderName: isRider ? thread.name : null,
      customerLabel: null,
      detail: preview ? `${thread.name}: ${preview}` : thread.name,
      ...codedDetail(null, {}),
      held: false,
    }
  })
}

// What the money rows are built from: the unfinished items, and the orders and rider names they need.
export type OwedMoneyForBoard = { items: OwedMoneyItem[]; orders: OwedMoneyOrder[]; riderNames: Map<string, string> }

// Spec 0109 (AC-9, AC-10): one row for each order with money unfinished. One item speaks for the order: the oldest pay
// the rider is owed, else the oldest unfinished record. No amount, and nothing counted per rider (AC-13).
export function moneyUnfinishedRows({ items, orders, riderNames }: OwedMoneyForBoard, now: Date): AttentionRow[] {
  const oldestFirst = [...items].sort((a, b) => a.earnedAt.getTime() - b.earnedAt.getTime())
  return orders.flatMap((order) => {
    const mine = oldestFirst.filter((item) => item.deliveryId === order.id)
    const speaks = mine.find((item) => item.riderOwed) ?? mine[0]
    if (!speaks) return []
    // Past 30 days no job retries it, so the row says a person must.
    const stopped = speaks.earnedAt.getTime() < oldestRetried(now).getTime()
    const code = `${speaks.riderOwed ? 'PAY_OWED' : 'MONEY_RECORDS_UNFINISHED'}${stopped ? '_STOPPED' : ''}`
    return [
      {
        id: `${ATTENTION_KIND.MONEY_UNFINISHED}:${order.id}`,
        kind: ATTENTION_KIND.MONEY_UNFINISHED,
        since: speaks.earnedAt,
        sortAt: speaks.earnedAt,
        deliveryId: order.id,
        ...NO_SOURCE_IDS,
        ...deliveryFields(order),
        // The rider the money is about, who may not be the one on the order now.
        courierId: speaks.courierId,
        riderName: speaks.courierId ? riderNames.get(speaks.courierId) ?? null : null,
        detail: translate('en', `server.board.${code}`),
        ...codedDetail(code, {}),
        held: false,
      },
    ]
  })
}

// AC-8. Every incident active or awaiting close. No position on the row.
export function sosRows(incidents: SosIncidentWithPeople[]): AttentionRow[] {
  return incidents.map((incident) => {
    const riderName = `${incident.courier.firstName} ${incident.courier.lastName}`.trim()
    return {
      id: `${ATTENTION_KIND.SOS}:${incident.id}`,
      kind: ATTENTION_KIND.SOS,
      since: incident.startedAt,
      sortAt: incident.startedAt,
      deliveryId: incident.deliveryId,
      sosId: incident.id,
      issueId: null,
      threadId: null,
      status: null,
      courierId: incident.courierId,
      orderReference: null,
      restaurantName: null,
      riderName,
      customerLabel: null,
      detail: `${riderName}, SOS`,
      ...codedDetail(null, {}),
      held: false,
    }
  })
}

// AC-3: SOS first, then every other row, each group oldest first, cut at the limit. Spec 0069 (AC-2): stuck offers come
// right after SOS (value 3 keeps SOS on top) and are never cut; the limit cuts only the rows after them. Spec 0109 (AC-9):
// unfinished money comes last, whatever its age, so rows that are days old never push down or cut a live one.
export function orderAttentionRows(rows: AttentionRow[]): { attention: AttentionRow[]; attentionMore: number } {
  const byOldest = (a: AttentionRow, b: AttentionRow) =>
    a.sortAt.getTime() - b.sortAt.getTime() || a.id.localeCompare(b.id)
  const sos = rows.filter((r) => r.kind === ATTENTION_KIND.SOS).sort(byOldest)
  const stuck = rows.filter((r) => r.kind !== ATTENTION_KIND.SOS && r.stuck === true).sort(byOldest)
  const isMoney = (r: AttentionRow) => r.kind === ATTENTION_KIND.MONEY_UNFINISHED
  const live = rows.filter((r) => r.kind !== ATTENTION_KIND.SOS && r.stuck !== true && !isMoney(r)).sort(byOldest)
  const others = [...live, ...rows.filter(isMoney).sort(byOldest)]
  const room = Math.max(0, DISPATCH_ATTENTION_ROW_LIMIT - sos.length - stuck.length)
  return {
    // Neither SOS nor stuck rows are ever cut (value 3 keeps SOS on top; agy review); the limit cuts only the rest.
    attention: [...sos, ...stuck, ...others.slice(0, room)],
    attentionMore: Math.max(0, others.length - room),
  }
}

// AC-11 to AC-13. Only the latest position of a working rider with a fresh fix, and no age or history.
export function buildMap(live: LiveDelivery[], couriers: WorkingCourier[]): DispatchMap {
  const carryingOf = (courierId: string) =>
    live.flatMap((d) => {
      // Spec 0048 (AC-12): `paired` marks the two orders of a stack, offered or carried together.
      // Row 81: an open add on is paired with the job it would ride with (that job is marked from its side too).
      const paired =
        stackPartnerOf(d, live) !== null ||
        addOnJobOf(d, live) !== null ||
        live.some((o) => addOnJobOf(o, live)?.id === d.id)
          ? { paired: true }
          : {}
      if (isCarried(d) && d.courierId === courierId) {
        return [{ deliveryId: d.id, orderReference: d.orderReference, offered: false, ...paired }]
      }
      if (isLooking(d) && d.matchedCourierId === courierId) {
        return [{ deliveryId: d.id, orderReference: d.orderReference, offered: true, ...paired }]
      }
      return []
    })

  const mapCouriers: DispatchMapCourier[] = []
  for (const courier of couriers) {
    if (courier.latitude === null || courier.longitude === null) continue
    const carrying = carryingOf(courier.id)
    // A Last Call rider is on the map only while still carrying something (AC-11).
    if (courier.status === EnumCourierStatus.LAST_CALL && !carrying.some((c) => !c.offered)) continue
    mapCouriers.push({
      id: courier.id,
      name: courier.name,
      latitude: courier.latitude,
      longitude: courier.longitude,
      state: courier.status === EnumCourierStatus.LAST_CALL || courier.busy ? 'BUSY' : 'FREE',
      carrying,
    })
  }

  const waitingDeliveries: DispatchMapWaitingDelivery[] = []
  for (const delivery of live) {
    if (!isLooking(delivery) || !delivery.pickupLocation) continue
    waitingDeliveries.push({
      deliveryId: delivery.id,
      orderReference: delivery.orderReference,
      latitude: delivery.pickupLocation.latitude,
      longitude: delivery.pickupLocation.longitude,
    })
  }

  return { couriers: mapCouriers, waitingDeliveries }
}

// The first and last instant of the day `now` falls on, in the co-op's own time zone (AC-2).
export function todayBounds(now: Date): { start: Date; end: Date } {
  const today = dayjs(now).tz(INSTANCE_TIMEZONE)
  // The next midnight, not 24 hours on: the two days the clocks change last 25 and 23 hours.
  return { start: today.startOf('day').toDate(), end: today.add(1, 'day').startOf('day').toDate() }
}
