export function courierNotificationChannel(userId: string) {
  return `COURIER:${userId}`
}

export function adminBroadcastNotificationChannel() {
  return `ADMIN:*`
}

export function merchantGroupAdminNotificationChannel(merchantGroupId: string) {
  return `MERCHANT:${merchantGroupId}`
}

export enum NotificationEventType {
  NEW_DELIVERY_OFFER = 'NEW_DELIVERY_OFFER',
  DELIVERY_STATUS_UPDATED = 'DELIVERY_STATUS_UPDATED',
  // An offer this rider held has ended on the server (spec 0002): drop it from the screen.
  OFFER_ENDED = 'OFFER_ENDED',
  // A job this rider held was cancelled (spec 0015): the app raises its own alert and shows the card.
  JOB_CANCELLED = 'JOB_CANCELLED',
  // Spec 0070: a job this rider held was taken away (a Reassign, or a dispatch stop's return). Carries the delivery id and
  // `kind` (REASSIGNED or DISPATCH_STOP) only; the app reads the rest from its own route and shows the card.
  JOB_TAKEN_AWAY = 'JOB_TAKEN_AWAY',
  // The restaurant moved the ready time of a job this rider holds, or marked the food ready (spec 0023).
  JOB_READY_UPDATED = 'JOB_READY_UPDATED',
  // Row 164: the restaurant changed the notes or the times of a job this rider holds.
  JOB_EDITED = 'JOB_EDITED',
  // Spec 0055: dispatch marked a job this rider held delivered for them (their phone had died).
  JOB_FINISHED_BY_DISPATCH = 'JOB_FINISHED_BY_DISPATCH',
  // Row 368: an admin accepted this rider's open offer for them, so the job is theirs without a tap.
  JOB_ACCEPTED_BY_DISPATCH = 'JOB_ACCEPTED_BY_DISPATCH',
  // Spec 0081: dispatch recorded for this rider what happened to food cancelled after pickup.
  FOOD_OUTCOME_BY_DISPATCH = 'FOOD_OUTCOME_BY_DISPATCH',
  // A rider's removal request was answered (spec 0035): the app refetches and shows the outcome.
  REMOVAL_REQUEST_DECIDED = 'REMOVAL_REQUEST_DECIDED',
  // Spec 0047: dispatch confirmed or refused this rider's split request.
  SPLIT_REQUEST_DECIDED = 'SPLIT_REQUEST_DECIDED',
  // Chat (spec 0034): a new message in a thread. To a rider it carries their message; to admins
  // (room `dispatch` on the `admins` namespace) the thread id and the message.
  CHAT_MESSAGE = 'CHAT_MESSAGE',
  // Chat (spec 0034, AC-6): dispatch read the rider's thread up to this time, so their own messages show "read".
  CHAT_READ_BY_DISPATCH = 'CHAT_READ_BY_DISPATCH',
  // Chat (spec 0034, AC-7): an admin read a thread, so every admin's unread mark for it clears.
  CHAT_THREAD_READ = 'CHAT_THREAD_READ',
  // Spec 0038 (AC-9): a person answered this rider's review request. Data only, the request id alone;
  // the phone shows "Your review request has an answer" on the chat's quiet channel.
  REVIEW_ANSWERED = 'REVIEW_ANSWERED',
  // Spec 0052 (AC-4): a complaint about this rider needs their reply. Data only, the complaint id alone;
  // the phone shows "A complaint about a job needs your reply" (translated) on the chat's quiet channel.
  COMPLAINT_NEEDS_REPLY = 'COMPLAINT_NEEDS_REPLY',
  // Row 207: dispatch stopped (heat, a storm) or restarted. Sent to every Online rider, live and by push, so
  // the phone tells them at once instead of the rider learning it only when no offer comes (value 3).
  DISPATCH_STOP_CHANGED = 'DISPATCH_STOP_CHANGED',
  // Spec 0066 (row 209): an admin, or Last call ending at an accept, changed the rider's status.
  COURIER_STATUS_CHANGED = 'COURIER_STATUS_CHANGED',
}

// Why an offer ended without the rider answering: the deadline passed, or the rider went offline.
// MOVED: an admin gave the offer to another rider (row 61 review). STOPPED: dispatch was stopped
// for heat or a storm (spec 0014); not the rider's miss, so no skip list entry.
// ANSWERED (row 154): the rider accepted or declined it, on one of their phones; their other phones stop
// ringing. Sent to every phone of the rider, the one that answered included (it has nothing left to drop).
// WITHDRAWN (spec 0058): an admin withdrew the offer; the card goes away quietly like the others.
export type OfferEndedReason = 'EXPIRED' | 'OFFLINE' | 'MOVED' | 'STOPPED' | 'ANSWERED' | 'WITHDRAWN'

export interface OfferEndedMessage {
  deliveryId: string
  reason: OfferEndedReason
  // Row 155: when the offer that ended was made, as ISO text, so a phone can drop a late push of exactly that
  // offer and still ring for a new offer of the same delivery. Null when the server no longer knows it.
  offeredAt: string | null
}

// Row 164: what a restaurant's edit changed that the rider reads on the job: the notes, the times, or both.
export type JobEditedField = 'NOTES' | 'TIMES'

// Row 164: what a rider holding a job is told when its restaurant edits it. Ids, the restaurant's business name and
// which kinds changed, never the notes themselves: the app reads the job again for those. Nothing reports back
// whether the rider saw it (binding value 5).
export interface JobEditedMessage {
  deliveryId: string
  restaurantName: string
  changed: JobEditedField[]
  // When the server sent it (ISO time). The same edit arrives twice (live and by push); the phone shows it once.
  editedAt: string
}

// The order code riders, restaurants and admins read: the last 6 characters of the delivery's id, the same rule as the
// courier app's `orderCodeOf` and adminweb's `shortId` (row 376).
export function orderCodeOf(deliveryId: string): string {
  return deliveryId.slice(-6)
}

// Row 368: what the rider is told when dispatch accepted their offer for them. Ids, the restaurant's business name and
// times only: no admin name, no customer detail, no money. `handBackUntil` (ISO time) is the end of the free hand back,
// null when the co-op gives none.
export interface JobAcceptedByDispatchMessage {
  deliveryId: string
  shortId: string
  restaurantName: string
  acceptedAt: string
  handBackUntil: string | null
}

// Spec 0055 (AC-10): what the rider is told when dispatch finished their job for them. Ids and times only: no reason,
// no customer detail, no money. `shortId` is the order code the job screens show (`orderCodeOf`).
export interface JobFinishedByDispatchMessage {
  deliveryId: string
  shortId: string
  // When dispatch says it was delivered (ISO time). The live copy and the push are shown once.
  finishedAt: string
  // Whether dispatch also set the rider Offline, so the notice can say so.
  setOffline: boolean
}

// Spec 0081 (AC-13): what the rider is told when dispatch recorded the food's outcome for them. No note, no admin
// name, no money. `shortId` is the order code the job screens show (`orderCodeOf`).
export interface FoodOutcomeByDispatchMessage {
  deliveryId: string
  shortId: string
  outcome: 'RETURNED' | 'NOT_RETURNED'
}

// Spec 0023 (AC-6): what a rider holding a job is told when its readiness changes. Ids, the
// restaurant's business name and times only: no customer detail, no position.
export interface JobReadyUpdatedMessage {
  deliveryId: string
  restaurantName: string
  readyAt: string | null // ISO time
  foodReadyAt: string | null // ISO time
  delayMinutes: number | null // null for "Food ready"
}

// Spec 0035 (AC-11): what the rider is told when dispatch answers their request. `payAmount` is null
// when the reason is not paid. `decisionNote` is dispatch's own sentence: never logged.
// Spec 0047 (AC-7, cross check 12): dispatch's answer to a split request. On a confirm, the rider keeps leg
// `legNumber` of `legCount` in the size `boxSize`; on a refusal, the admin's sentence, if any.
export interface SplitRequestDecidedMessage {
  deliveryId: string
  outcome: 'CONFIRMED' | 'REFUSED'
  adminNote: string | null
  legNumber: number | null
  legCount: number | null
  boxSize: string | null
}

export interface RemovalRequestDecidedMessage {
  deliveryId: string
  outcome: 'APPROVED' | 'DECLINED'
  decisionNote: string | null
  paid: boolean
  payAmount: number | null
  currencyCode: string
}

// Spec 0034 (chat). What a rider's phone gets over its live connection. `message` is the rider's own
// DTO shape (ChatMessageCourierDto); typed loosely here so this file stays free of DTO imports.
export interface ChatMessageToCourier {
  message: { id: string; [field: string]: unknown }
}

// Spec 0034 (chat), AC-6: the time dispatch has read the rider's thread up to, as ISO text. Nothing is
// ever sent the other way: dispatch never learns whether a rider read anything.
export interface ChatReadByDispatchMessage {
  dispatchLastReadAt: string
}

// Spec 0034 (chat): what admins get on the `admins` namespace, room `dispatch`.
export interface ChatMessageToDispatch {
  threadId: string
  message: { id: string; [field: string]: unknown }
}

// Row 207: what every Online rider is told when a dispatch stop starts or ends. STOPPED carries the same sentence the
// Home banner reads from `dispatch-state` (its code and values, so the phone says it in the rider's language, and the
// English as `message`); RESTARTED carries no sentence, the phone words it. Reason and times only, never who (AC-10 of
// spec 0014). The same notice arrives twice (live and by push): the phone shows it once, by `stopId` and `kind`.
export type DispatchStopNoticeKind = 'STOPPED' | 'RESTARTED'

export interface DispatchStopNoticeMessage {
  kind: DispatchStopNoticeKind
  stopId: string
  // Null on RESTARTED.
  message: string | null
  messageCode: string | null
  messageParams: Record<string, string | number | null>
  // When the server sent it (ISO time).
  sentAt: string
}

// Spec 0066 (row 209): the rider's new status, sent to their own phones so tracking follows it at once. Nothing else: not
// the cause, never the admin.
export interface CourierStatusChangedMessage {
  status: string
  // When the change was recorded (ISO time).
  changedAt: string
}

export interface ChatThreadReadMessage {
  threadId: string
  dispatchLastReadAt: string
}
