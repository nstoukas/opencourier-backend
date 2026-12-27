import { Delivery, Prisma } from '@prisma/types'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { SHIFT_DATE_KEY } from 'src/shared-types/rider-facing-settings'

// Spec 0080: rows for the `*.db.spec.ts` tests. Each maker writes one row, with real parent rows, and a test names only
// the fields it is about: `await addDelivery(prisma, { orderReference: 'A 12' })`. A parent the test does not name is made
// for it. This file ends in .spec.ts but holds no test of its own: neither Jest config runs it.
//
// `Partial<...>` makes every field optional. "Unchecked" is Prisma's name for the form that takes a parent by its id.

// The moment these tests call "now", passed to the queries. Never the real clock, so a result can't depend on the day.
export const NOW = new Date('2026-12-17T10:00:00Z')

const MINUTE_MS = 60 * 1000
const DAY_MS = 24 * 60 * MINUTE_MS

export function minutesAgo(minutes: number): Date {
  return new Date(NOW.getTime() - minutes * MINUTE_MS)
}

export function daysAgo(days: number): Date {
  return new Date(NOW.getTime() - days * DAY_MS)
}

// ---- People, restaurants and places ----

export function addUser(prisma: PrismaService, fields: Partial<Prisma.UserUncheckedCreateInput> = {}) {
  return prisma.user.create({ data: { role: ['ADMIN'], ...fields } })
}

export function addLocation(prisma: PrismaService, fields: Partial<Prisma.LocationUncheckedCreateInput> = {}) {
  return prisma.location.create({ data: { latitude: 39.36, longitude: 22.94, countryCode: 'GR', ...fields } })
}

export function addRestaurant(prisma: PrismaService, fields: Partial<Prisma.PartnerUncheckedCreateInput> = {}) {
  return prisma.partner.create({ data: { name: 'Test Kitchen', ...fields } })
}

// A rider. `position` is the map point, which Prisma can't write, so it is set with SQL.
export async function addRider(
  prisma: PrismaService,
  {
    position,
    ...fields
  }: Partial<Prisma.CourierUncheckedCreateInput> & { position?: { latitude: number; longitude: number } } = {}
) {
  const userId = fields.userId ?? (await addUser(prisma, { role: ['COURIER'] })).id
  const rider = await prisma.courier.create({ data: { firstName: 'Test', lastName: 'Rider', ...fields, userId } })
  if (position) {
    await prisma.$executeRaw`
      UPDATE "Courier" SET "currentLocation" = ST_SetSRID(ST_MakePoint(${position.longitude}, ${position.latitude}), 4326)
      WHERE "id" = ${rider.id}
    `
  }
  return rider
}

// `deliveryPolygon` is an area on the map, as text such as 'POLYGON((22 39, 23 39, 23 40, 22 39))', set with SQL too.
export async function addRiderSetting(
  prisma: PrismaService,
  { deliveryPolygon, ...fields }: Partial<Prisma.CourierSettingUncheckedCreateInput> & { deliveryPolygon?: string } = {}
) {
  const courierId = fields.courierId ?? (await addRider(prisma)).id
  const setting = await prisma.courierSetting.create({ data: { ...fields, courierId } })
  if (deliveryPolygon) {
    await prisma.$executeRaw`
      UPDATE "CourierSetting" SET "deliveryPolygon" = ST_GeomFromText(${deliveryPolygon}, 4326) WHERE "id" = ${setting.id}
    `
  }
  return setting
}

export async function addRiderDevice(
  prisma: PrismaService,
  fields: Partial<Prisma.CourierDeviceUncheckedCreateInput> = {}
) {
  const courierId = fields.courierId ?? (await addRider(prisma)).id
  // Every device belongs to a sign in (spec 0117).
  const loginId = fields.loginId ?? (await addRiderLogin(prisma, { courierId })).id
  return prisma.courierDevice.create({
    data: { token: `token-of-${courierId}`, platform: 'ANDROID', ...fields, courierId, loginId },
  })
}

export async function addRiderLogin(
  prisma: PrismaService,
  fields: Partial<Prisma.CourierLoginUncheckedCreateInput> = {}
) {
  const courierId = fields.courierId ?? (await addRider(prisma)).id
  return prisma.courierLogin.create({
    data: { platform: 'ANDROID', expiresAt: new Date(Date.now() + 30 * 24 * 3600 * 1000), ...fields, courierId },
  })
}

export async function addRiderAccountChange(
  prisma: PrismaService,
  fields: Partial<Prisma.CourierAccountChangeUncheckedCreateInput> = {}
) {
  const courierId = fields.courierId ?? (await addRider(prisma)).id
  return prisma.courierAccountChange.create({ data: { kind: 'FIELD_EDITED', ...fields, courierId } })
}

// Spec 0108: one line of a dashboard login's record. Both people are made when the test does not name them.
export async function addDashboardLoginChange(
  prisma: PrismaService,
  fields: Partial<Prisma.DashboardLoginChangeUncheckedCreateInput> = {}
) {
  const userId = fields.userId ?? (await addUser(prisma, { role: ['DISPATCHER'] })).id
  const actorUserId = fields.actorUserId ?? (await addUser(prisma)).id
  return prisma.dashboardLoginChange.create({
    data: { kind: 'CREATED', newRole: 'DISPATCHER', createdAt: NOW, ...fields, userId, actorUserId },
  })
}

export async function addAvailabilityChange(
  prisma: PrismaService,
  fields: Partial<Prisma.PartnerAvailabilityChangeUncheckedCreateInput> = {}
) {
  const partnerId = fields.partnerId ?? (await addRestaurant(prisma)).id
  return prisma.partnerAvailabilityChange.create({
    data: { action: 'PAUSED', actorRole: 'ADMIN', actorUserId: 'test-admin', ...fields, partnerId },
  })
}

export async function addSavedCustomer(
  prisma: PrismaService,
  fields: Partial<Prisma.SavedCustomerUncheckedCreateInput> = {}
) {
  const partnerId = fields.partnerId ?? (await addRestaurant(prisma)).id
  return prisma.savedCustomer.create({
    data: {
      name: '',
      phone: '',
      addressLine1: '',
      city: 'Volos',
      latitude: 39.36,
      longitude: 22.94,
      ...fields,
      partnerId,
    },
  })
}

// ---- Orders and what hangs on them ----

export async function addQuote(prisma: PrismaService, fields: Partial<Prisma.DeliveryQuoteUncheckedCreateInput> = {}) {
  const pickupLocationId = fields.pickupLocationId ?? (await addLocation(prisma)).id
  const dropoffLocationId = fields.dropoffLocationId ?? (await addLocation(prisma)).id
  return prisma.deliveryQuote.create({
    data: {
      quoteRangeFrom: 350,
      quoteRangeTo: 350,
      baseFee: 250,
      distanceFee: 100,
      currency: 'EUR',
      duration: 10,
      distance: 2,
      ...fields,
      pickupLocationId,
      dropoffLocationId,
    },
  })
}

// An order, with its own restaurant, quote and two addresses. Its customer has no name or phone unless the test gives one.
export async function addDelivery(prisma: PrismaService, fields: Partial<Prisma.DeliveryUncheckedCreateInput> = {}) {
  const partnerId = fields.partnerId === undefined ? (await addRestaurant(prisma)).id : fields.partnerId
  const pickupLocationId = fields.pickupLocationId ?? (await addLocation(prisma)).id
  const dropoffLocationId = fields.dropoffLocationId ?? (await addLocation(prisma)).id
  const deliveryQuoteId =
    fields.deliveryQuoteId ?? (await addQuote(prisma, { partnerId, pickupLocationId, dropoffLocationId })).id
  return prisma.delivery.create({
    data: {
      pickupName: '',
      pickupPhoneNumber: '',
      pickupBusinessName: 'Test Kitchen',
      dropoffName: '',
      dropoffPhoneNumber: '',
      boxSize: 'SMALL',
      boxUnits: 25,
      currencyCode: 'EUR',
      ...fields,
      partnerId,
      pickupLocationId,
      dropoffLocationId,
      deliveryQuoteId,
    },
  })
}

// A message to the restaurant's own system about this order: the first one, waiting and due now, unless the test says so.
export function addMessage(
  prisma: PrismaService,
  order: Pick<Delivery, 'id' | 'partnerId'>,
  fields: Partial<Omit<Prisma.PartnerWebhookMessageUncheckedCreateInput, 'deliveryId' | 'partnerId'>> = {}
) {
  if (!order.partnerId) throw new Error('A webhook message needs an order that has a restaurant')
  return prisma.partnerWebhookMessage.create({
    data: {
      sequence: 1,
      eventType: 'PICKED_UP',
      oldStatus: 'DISPATCHED',
      newStatus: 'PICKED_UP',
      occurredAt: NOW,
      nextTryAt: NOW,
      createdAt: NOW,
      ...fields,
      deliveryId: order.id,
      partnerId: order.partnerId,
    },
  })
}

export async function addEvent(prisma: PrismaService, fields: Partial<Prisma.DeliveryEventUncheckedCreateInput> = {}) {
  const deliveryId = fields.deliveryId ?? (await addDelivery(prisma)).id
  return prisma.deliveryEvent.create({
    data: {
      transitionSuccessful: true,
      type: 'PICKED_UP',
      actor: 'SYSTEM',
      eventSource: 'OPENCOURIER',
      ...fields,
      deliveryId,
    },
  })
}

// Why an offer went to a rider. The order and the rider are plain ids in this table, read here from the event.
export async function addOfferReason(
  prisma: PrismaService,
  fields: Partial<Prisma.OfferReasonUncheckedCreateInput> = {}
) {
  const event = fields.deliveryEventId
    ? await prisma.deliveryEvent.findUniqueOrThrow({ where: { id: fields.deliveryEventId } })
    : await addEvent(prisma, { type: 'OFFERED', courierId: (await addRider(prisma)).id })
  return prisma.offerReason.create({
    data: {
      deliveryId: event.deliveryId,
      courierId: event.courierId ?? '',
      strategy: 'FAIRNESS',
      values: {},
      ...fields,
      deliveryEventId: event.id,
    },
  })
}

export function addAddressNote(prisma: PrismaService, fields: Partial<Prisma.LocationNoteUncheckedCreateInput> = {}) {
  return prisma.locationNote.create({ data: { actor: 'COURIER', latitude: 39.36, longitude: 22.94, ...fields } })
}

export async function addAddressNoteFlag(
  prisma: PrismaService,
  fields: Partial<Prisma.LocationNoteFlagUncheckedCreateInput> = {}
) {
  const locationNoteId = fields.locationNoteId ?? (await addAddressNote(prisma)).id
  const courierId = fields.courierId ?? (await addRider(prisma)).id
  return prisma.locationNoteFlag.create({ data: { ...fields, locationNoteId, courierId } })
}

// A rider's complaint about the restaurant. The database checks that the one who filed matches `filedBy`, so a test that
// sets `filedBy` names that filer itself.
export async function addComplaint(prisma: PrismaService, fields: Partial<Prisma.ComplaintUncheckedCreateInput> = {}) {
  const deliveryId = fields.deliveryId ?? (await addDelivery(prisma)).id
  const byRider = (fields.filedBy ?? 'RIDER') === 'RIDER'
  const filerCourierId = byRider ? fields.filerCourierId ?? (await addRider(prisma)).id : fields.filerCourierId
  return prisma.complaint.create({
    data: {
      filedBy: 'RIDER',
      about: 'RESTAURANT',
      category: 'LONG_WAIT',
      text: '',
      status: 'OPEN',
      ...fields,
      deliveryId,
      filerCourierId,
    },
  })
}

export async function addReviewRequest(
  prisma: PrismaService,
  fields: Partial<Prisma.ReviewRequestUncheckedCreateInput> = {}
) {
  const courierId = fields.courierId ?? (await addRider(prisma)).id
  return prisma.reviewRequest.create({ data: { topic: 'PAY', note: '', dueAt: NOW, ...fields, courierId } })
}

export async function addRemovalRequest(
  prisma: PrismaService,
  fields: Partial<Prisma.DeliveryRemovalRequestUncheckedCreateInput> = {}
) {
  const deliveryId = fields.deliveryId ?? (await addDelivery(prisma)).id
  const courierId = fields.courierId ?? (await addRider(prisma)).id
  return prisma.deliveryRemovalRequest.create({
    data: {
      // One of the seven reasons a migration writes, so it is in every database.
      reasonId: 'removal_reason_other',
      label: 'Other',
      paidToRider: true,
      chargedToRestaurant: false,
      ...fields,
      deliveryId,
      courierId,
    },
  })
}

export async function addDeliveryIssue(
  prisma: PrismaService,
  fields: Partial<Prisma.DeliveryIssueUncheckedCreateInput> = {}
) {
  const deliveryId = fields.deliveryId ?? (await addDelivery(prisma)).id
  const courierId = fields.courierId ?? (await addRider(prisma)).id
  return prisma.deliveryIssue.create({ data: { reason: 'OTHER', ...fields, deliveryId, courierId } })
}

export async function addProductReport(
  prisma: PrismaService,
  fields: Partial<Prisma.ProductReportUncheckedCreateInput> = {}
) {
  const deliveryId = fields.deliveryId ?? (await addDelivery(prisma)).id
  return prisma.productReport.create({
    data: { kind: 'WRONG_ITEM', source: 'COURIER', reporterUserId: 'test-reporter', ...fields, deliveryId },
  })
}

export async function addSplitRequest(
  prisma: PrismaService,
  fields: Partial<Prisma.SplitRequestUncheckedCreateInput> = {}
) {
  const deliveryId = fields.deliveryId ?? (await addDelivery(prisma)).id
  const courierId = fields.courierId ?? (await addRider(prisma)).id
  return prisma.splitRequest.create({ data: { proposedLegs: [], ...fields, deliveryId, courierId } })
}

// ---- Safety, chat and comments ----

export async function addSos(prisma: PrismaService, fields: Partial<Prisma.SosIncidentUncheckedCreateInput> = {}) {
  const courierId = fields.courierId ?? (await addRider(prisma)).id
  return prisma.sosIncident.create({ data: { clientId: 'test-phone', startedAt: NOW, ...fields, courierId } })
}

export async function addSosPoint(
  prisma: PrismaService,
  fields: Partial<Prisma.SosLocationPointUncheckedCreateInput> = {}
) {
  const incidentId = fields.incidentId ?? (await addSos(prisma)).id
  return prisma.sosLocationPoint.create({
    data: { latitude: 39.36, longitude: 22.94, recordedAt: NOW, ...fields, incidentId },
  })
}

export async function addChatMessage(
  prisma: PrismaService,
  fields: Partial<Prisma.ChatMessageUncheckedCreateInput> = {}
) {
  const threadId =
    fields.threadId ?? (await prisma.chatThread.create({ data: { courierId: (await addRider(prisma)).id } })).id
  return prisma.chatMessage.create({ data: { senderKind: 'DISPATCH', body: '', ...fields, threadId } })
}

export function addComment(prisma: PrismaService, fields: Partial<Prisma.CommentUncheckedCreateInput> = {}) {
  return prisma.comment.create({ data: { commentableId: 'test-thing', commentableType: 'Test', ...fields } })
}

// ---- Money ----

export async function addCompensation(
  prisma: PrismaService,
  fields: Partial<Prisma.CourierCompensationUncheckedCreateInput> = {}
) {
  const deliveryId = fields.deliveryId ?? (await addDelivery(prisma)).id
  const courierId = fields.courierId ?? (await addRider(prisma)).id
  return prisma.courierCompensation.create({
    data: {
      amount: 100,
      currencyCode: 'EUR',
      reason: 'CANCELLATION',
      policy: 'FULL_COMPENSATION',
      ...fields,
      deliveryId,
      courierId,
    },
  })
}

export async function addBill(prisma: PrismaService, fields: Partial<Prisma.PartnerBillUncheckedCreateInput> = {}) {
  const partnerId = fields.partnerId ?? (await addRestaurant(prisma)).id
  return prisma.partnerBill.create({ data: { month: '2026-12', billedByLabel: 'test-admin', ...fields, partnerId } })
}

export async function addPayment(prisma: PrismaService, fields: Partial<Prisma.PaymentUncheckedCreateInput> = {}) {
  const deliveryId = fields.deliveryId ?? (await addDelivery(prisma)).id
  return prisma.payment.create({ data: { amount: 100, ...fields, deliveryId } })
}

export async function addPayout(prisma: PrismaService, fields: Partial<Prisma.PayoutUncheckedCreateInput> = {}) {
  const paymentId = fields.paymentId ?? (await addPayment(prisma)).id
  return prisma.payout.create({ data: { amount: 100, arrivalDate: NOW, status: 'PAID', ...fields, paymentId } })
}

export async function addRefund(prisma: PrismaService, fields: Partial<Prisma.RefundUncheckedCreateInput> = {}) {
  const paymentId = fields.paymentId ?? (await addPayment(prisma)).id
  return prisma.refund.create({ data: { amount: 100, ...fields, paymentId } })
}

export function addTransfer(prisma: PrismaService, fields: Partial<Prisma.TransferUncheckedCreateInput> = {}) {
  return prisma.transfer.create({
    data: { transferId: 'test-transfer', amount: 100, amountReversed: 0, destination: '', ...fields },
  })
}

export function addStripePaymentData(
  prisma: PrismaService,
  fields: Partial<Prisma.StripePaymentDataUncheckedCreateInput> = {}
) {
  return prisma.stripePaymentData.create({ data: { paymentIntentId: 'test-intent', paymentMethodId: '', ...fields } })
}

// ---- The co-op's own records ----

export function addDispatchStop(prisma: PrismaService, fields: Partial<Prisma.DispatchStopUncheckedCreateInput> = {}) {
  return prisma.dispatchStop.create({
    data: { reason: 'OTHER', startsAt: NOW, createdByUserId: 'test-admin', ...fields },
  })
}

export function addWeatherSupplement(
  prisma: PrismaService,
  fields: Partial<Prisma.WeatherSupplementUncheckedCreateInput> = {}
) {
  return prisma.weatherSupplement.create({
    data: { weather: 'RAIN', percent: 20, startsAt: NOW, startedByUserId: 'test-admin', ...fields },
  })
}

export async function addWeatherSupplementEndChange(
  prisma: PrismaService,
  fields: Partial<Prisma.WeatherSupplementEndChangeUncheckedCreateInput> = {}
) {
  const weatherSupplementId = fields.weatherSupplementId ?? (await addWeatherSupplement(prisma)).id
  return prisma.weatherSupplementEndChange.create({
    data: { changedByUserId: 'test-admin', createdAt: NOW, ...fields, weatherSupplementId },
  })
}

// A customer's open request about their data. For a rider or a restaurant the test sets `subjectKind` and names them.
export function addDataRequest(prisma: PrismaService, fields: Partial<Prisma.DataRequestUncheckedCreateInput> = {}) {
  return prisma.dataRequest.create({
    data: { kind: 'ERASURE', subjectKind: 'CUSTOMER', receivedAt: NOW, dueAt: NOW, ...fields },
  })
}

export function addShiftSlot(prisma: PrismaService, fields: Partial<Prisma.ShiftSlotUncheckedCreateInput> = {}) {
  return prisma.shiftSlot.create({
    data: { weekday: 3, startMinute: 600, endMinute: 900, riderCap: 4, ...fields },
  })
}

export async function addShiftDateChange(
  prisma: PrismaService,
  fields: Partial<Prisma.ShiftDateChangeUncheckedCreateInput> = {}
) {
  const shiftSlotId = fields.shiftSlotId ?? (await addShiftSlot(prisma)).id
  return prisma.shiftDateChange.create({
    data: { date: '2026-12-25', closed: true, changedByUserId: 'test-admin', ...fields, shiftSlotId },
  })
}

export async function addShiftSlotChange(
  prisma: PrismaService,
  fields: Partial<Prisma.ShiftSlotChangeUncheckedCreateInput> = {}
) {
  const shiftSlotId = fields.shiftSlotId ?? (await addShiftSlot(prisma)).id
  return prisma.shiftSlotChange.create({
    data: { action: 'DATE_CHANGED', changedByUserId: 'test-admin', ...fields, shiftSlotId },
  })
}

export function addSettingChange(
  prisma: PrismaService,
  fields: Partial<Prisma.SettingChangeUncheckedCreateInput> = {}
) {
  return prisma.settingChange.create({
    data: { key: SHIFT_DATE_KEY, ...fields },
  })
}

export function addRemovalReason(
  prisma: PrismaService,
  fields: Partial<Prisma.RemovalReasonUncheckedCreateInput> = {}
) {
  return prisma.removalReason.create({
    data: { label: 'Test reason', position: 100, ...fields },
  })
}
