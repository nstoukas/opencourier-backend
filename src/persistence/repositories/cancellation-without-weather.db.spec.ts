import {
  EnumCancelledBy,
  EnumCourierCompensationReason,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumSplitRequestStatus,
  Prisma,
} from '@prisma/types'
import { cancellationLeftOutSupplement } from 'src/domains/delivery-quote/rider-pay'
import { CancelledJobsCourierService } from 'src/rest-api/delivery/courier/cancelled-jobs.courier.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { DELIVERY_ONGOING_STATUSES } from 'src/shared-types'
import { freshDatabase } from '../test-database.spec'
import {
  addCompensation,
  addDelivery,
  addEvent,
  addQuote,
  addRider,
  addSplitRequest,
  addWeatherSupplement,
  minutesAgo,
  NOW,
} from '../test-rows.spec'
import { CourierCompensationRepository } from './courier-compensation.repository'
import { DeliveryEventRepository } from './delivery-event.repository'
import { DeliveryRepository } from './delivery.repository'
import { TimeWorkedRepository } from './time-worked.repository'

// Row 419 (spec 0112, AC-16) on a real Postgres: a customer cancel (paid without the supplement) and a restaurant
// cancel (paid with it) of orders with the harsh weather supplement, read through both repositories, proving that
// only COURIER_PAID_FOR_CANCELLATION events count as the pay record.
describe('Row 419: cancellation without harsh weather on a real Postgres', () => {
  const database = freshDatabase()

  // Seeds an order priced during a 20% harsh weather period (base 200 + distance 300 + weather 100 = 600).
  async function seedSupplementOrder(fields: {
    riderId: string
    cancelledBy: EnumCancelledBy
    cancelledAt: Date
    weatherFee?: number
  }) {
    const { prisma } = database
    const weatherFee = fields.weatherFee ?? 100
    const supplement = weatherFee > 0 ? await addWeatherSupplement(prisma, { percent: 20 }) : null
    const quote = await addQuote(prisma, {
      baseFee: 200,
      distanceFee: 300,
      weatherPercent: supplement ? 20 : 0,
      weatherFee,
      weatherSupplementId: supplement?.id ?? null,
      quoteRangeFrom: 550 + weatherFee,
      quoteRangeTo: 550 + weatherFee,
    })
    return addDelivery(prisma, {
      status: EnumDeliveryStatus.CANCELED,
      courierId: fields.riderId,
      deliveryQuoteId: quote.id,
      totalCompensation: 500 + weatherFee,
      cancelledBy: fields.cancelledBy,
      cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
      cancelledAt: fields.cancelledAt,
    })
  }

  test('customer cancel vs restaurant cancel of orders with the supplement across findDeliveryPay, findPaymentsAndCharges and findCancelledJobsForCourier', async () => {
    const { prisma } = database
    const rider = await addRider(prisma)

    // 1. Customer cancel: paid 500 (no supplement), plus a return trip payment on the same order.
    const customerOrder = await seedSupplementOrder({
      riderId: rider.id,
      cancelledBy: EnumCancelledBy.CUSTOMER,
      cancelledAt: minutesAgo(10),
    })
    await addCompensation(prisma, {
      deliveryId: customerOrder.id,
      courierId: rider.id,
      amount: 500,
      reason: EnumCourierCompensationReason.CANCELLATION,
      cancellationOf: customerOrder.id,
      createdAt: minutesAgo(10),
    })
    await addCompensation(prisma, {
      deliveryId: customerOrder.id,
      courierId: rider.id,
      amount: 150,
      reason: EnumCourierCompensationReason.RETURN_TRIP,
      createdAt: minutesAgo(9),
    })
    await addEvent(prisma, {
      deliveryId: customerOrder.id,
      courierId: rider.id,
      type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
      messageParams: { amount: 500, currency: 'EUR', weatherCents: 0 },
    })
    // Decoy event of another type carrying a positive weatherCents: must never be read as the pay record.
    await addEvent(prisma, {
      deliveryId: customerOrder.id,
      courierId: rider.id,
      type: EnumDeliveryEventType.CANCELED,
      messageParams: { weatherCents: 100 },
    })

    // 2. Restaurant cancel: paid 600 (includes the 100 supplement).
    const restaurantOrder = await seedSupplementOrder({
      riderId: rider.id,
      cancelledBy: EnumCancelledBy.RESTAURANT,
      cancelledAt: minutesAgo(5),
    })
    await addCompensation(prisma, {
      deliveryId: restaurantOrder.id,
      courierId: rider.id,
      amount: 600,
      reason: EnumCourierCompensationReason.CANCELLATION,
      cancellationOf: restaurantOrder.id,
      createdAt: minutesAgo(5),
    })
    await addEvent(prisma, {
      deliveryId: restaurantOrder.id,
      courierId: rider.id,
      type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
      messageParams: { amount: 600, currency: 'EUR', weatherCents: 100 },
    })
    // Decoy event of another type carrying weatherCents: 0 must never turn this into "without harsh weather".
    await addEvent(prisma, {
      deliveryId: restaurantOrder.id,
      courierId: rider.id,
      type: EnumDeliveryEventType.WEATHER_SUPPLEMENT_ADDED,
      messageParams: { weatherCents: 0 },
    })

    const timeWorkedRepo = new TimeWorkedRepository(prisma)
    const deliveryRepo = new DeliveryRepository(prisma)
    const cancelledJobsService = new CancelledJobsCourierService(
      deliveryRepo,
      {} as DeliveryEventService,
      {} as DeliveryEventRepository,
      {} as CourierCompensationRepository
    )

    // --- TimeWorkedRepository.findDeliveryPay ---
    const customerPay = await timeWorkedRepo.findDeliveryPay(customerOrder.id)
    expect(customerPay).not.toBeNull()
    if (!customerPay) throw new Error('Expected customerPay row')
    expect(customerPay.weatherFee).toBe(100)
    expect(customerPay.cancellationWeatherCents).toBe(0)
    expect(customerPay.cancellationPaidRecords).toEqual([
      { messageParams: { amount: 500, currency: 'EUR', weatherCents: 0 } },
    ])
    expect(cancellationLeftOutSupplement(500, customerPay.weatherFee, customerPay.cancellationPaidRecords)).toBe(true)

    const restaurantPay = await timeWorkedRepo.findDeliveryPay(restaurantOrder.id)
    expect(restaurantPay).not.toBeNull()
    if (!restaurantPay) throw new Error('Expected restaurantPay row')
    expect(restaurantPay.weatherFee).toBe(100)
    expect(restaurantPay.cancellationWeatherCents).toBe(100)
    expect(restaurantPay.cancellationPaidRecords).toEqual([
      { messageParams: { amount: 600, currency: 'EUR', weatherCents: 100 } },
    ])
    expect(cancellationLeftOutSupplement(600, restaurantPay.weatherFee, restaurantPay.cancellationPaidRecords)).toBe(
      false
    )

    // --- DeliveryRepository.findPaymentsAndCharges ---
    const customerPayments = (await deliveryRepo.findPaymentsAndCharges(customerOrder.id)).payments
    expect(customerPayments).toHaveLength(2)
    expect(customerPayments.find((p) => p.reason === EnumCourierCompensationReason.CANCELLATION)).toMatchObject({
      amount: 500,
      withoutWeather: true,
    })
    expect(customerPayments.find((p) => p.reason === EnumCourierCompensationReason.RETURN_TRIP)).toMatchObject({
      amount: 150,
      withoutWeather: false,
    })

    const restaurantPayments = (await deliveryRepo.findPaymentsAndCharges(restaurantOrder.id)).payments
    expect(restaurantPayments).toHaveLength(1)
    expect(restaurantPayments[0]).toMatchObject({
      reason: EnumCourierCompensationReason.CANCELLATION,
      amount: 600,
      withoutWeather: false,
    })

    // --- DeliveryRepository.findCancelledJobsForCourier & CancelledJobsCourierService ---
    const rawRows = await deliveryRepo.findCancelledJobsForCourier(rider.id, minutesAgo(60), DELIVERY_ONGOING_STATUSES)
    expect(rawRows).toHaveLength(2)
    const rawCustomer = rawRows.find((r) => r.id === customerOrder.id)
    const rawRestaurant = rawRows.find((r) => r.id === restaurantOrder.id)
    expect(rawCustomer?.delivery.weatherFee).toBe(100)
    expect(rawCustomer?.deliveryEvent).toEqual([{ messageParams: { amount: 500, currency: 'EUR', weatherCents: 0 } }])
    expect(rawRestaurant?.delivery.weatherFee).toBe(100)
    expect(rawRestaurant?.deliveryEvent).toEqual([
      { messageParams: { amount: 600, currency: 'EUR', weatherCents: 100 } },
    ])

    const dtos = await cancelledJobsService.getMyCancelledJobs(rider.id, NOW)
    expect(dtos.find((d) => d.id === customerOrder.id)).toMatchObject({
      payAmount: 500,
      payWithoutWeather: true,
    })
    expect(dtos.find((d) => d.id === restaurantOrder.id)).toMatchObject({
      payAmount: 600,
      payWithoutWeather: false,
    })
  })

  test('events of another type are never counted as the pay record when COURIER_PAID_FOR_CANCELLATION is absent', async () => {
    const { prisma } = database
    const rider = await addRider(prisma)

    const order = await seedSupplementOrder({
      riderId: rider.id,
      cancelledBy: EnumCancelledBy.CUSTOMER,
      cancelledAt: minutesAgo(10),
    })
    await addCompensation(prisma, {
      deliveryId: order.id,
      courierId: rider.id,
      amount: 500,
      reason: EnumCourierCompensationReason.CANCELLATION,
      cancellationOf: order.id,
      createdAt: minutesAgo(10),
    })
    // Only non-cancellation-pay events exist (with 0-supplement or null params). None of them may satisfy the rule.
    await addEvent(prisma, {
      deliveryId: order.id,
      courierId: rider.id,
      type: EnumDeliveryEventType.ACCEPTED,
      messageParams: Prisma.DbNull,
    })
    await addEvent(prisma, {
      deliveryId: order.id,
      courierId: rider.id,
      type: EnumDeliveryEventType.CANCELED,
      messageParams: { amount: 500, weatherCents: 0 },
    })
    await addEvent(prisma, {
      deliveryId: order.id,
      courierId: rider.id,
      type: EnumDeliveryEventType.COURIER_PAID_FOR_RETURN_TRIP,
      messageParams: { amount: 150, weatherCents: 0 },
    })

    const timeWorkedRepo = new TimeWorkedRepository(prisma)
    const deliveryRepo = new DeliveryRepository(prisma)
    const cancelledJobsService = new CancelledJobsCourierService(
      deliveryRepo,
      {} as DeliveryEventService,
      {} as DeliveryEventRepository,
      {} as CourierCompensationRepository
    )

    const pay = await timeWorkedRepo.findDeliveryPay(order.id)
    expect(pay).not.toBeNull()
    if (!pay) throw new Error('Expected pay row')
    expect(pay.cancellationPaidRecords).toEqual([])
    expect(pay.cancellationWeatherCents).toBe(0)
    expect(cancellationLeftOutSupplement(500, pay.weatherFee, pay.cancellationPaidRecords)).toBe(false)

    const { payments } = await deliveryRepo.findPaymentsAndCharges(order.id)
    expect(payments).toHaveLength(1)
    expect(payments[0]).toMatchObject({
      reason: EnumCourierCompensationReason.CANCELLATION,
      amount: 500,
      withoutWeather: false,
    })

    const rawRows = await deliveryRepo.findCancelledJobsForCourier(rider.id, minutesAgo(60), DELIVERY_ONGOING_STATUSES)
    expect(rawRows).toHaveLength(1)
    expect(rawRows[0]?.deliveryEvent).toEqual([])

    const dtos = await cancelledJobsService.getMyCancelledJobs(rider.id, NOW)
    expect(dtos).toHaveLength(1)
    expect(dtos[0]).toMatchObject({ payAmount: 500, payWithoutWeather: false })
  })

  test('a job the rider left after an unanswered split also reports payWithoutWeather true on a real Postgres', async () => {
    const { prisma } = database
    const rider = await addRider(prisma)

    const order = await seedSupplementOrder({
      riderId: rider.id,
      cancelledBy: EnumCancelledBy.COOP,
      cancelledAt: minutesAgo(10),
    })
    const left = await addSplitRequest(prisma, {
      deliveryId: order.id,
      courierId: rider.id,
      status: EnumSplitRequestStatus.LEFT,
    })
    await addCompensation(prisma, {
      deliveryId: order.id,
      courierId: rider.id,
      amount: 500,
      reason: EnumCourierCompensationReason.CANCELLATION,
      cancellationOf: order.id,
      createdAt: minutesAgo(10),
    })
    await addCompensation(prisma, {
      deliveryId: order.id,
      courierId: rider.id,
      amount: 120,
      reason: EnumCourierCompensationReason.WAITING,
      splitWaitOf: left.id,
      createdAt: minutesAgo(11),
    })
    await addEvent(prisma, {
      deliveryId: order.id,
      courierId: rider.id,
      type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION,
      messageParams: { amount: 500, currency: 'EUR', weatherCents: 0 },
    })

    const deliveryRepo = new DeliveryRepository(prisma)
    const cancelledJobsService = new CancelledJobsCourierService(
      deliveryRepo,
      {} as DeliveryEventService,
      {} as DeliveryEventRepository,
      {} as CourierCompensationRepository
    )

    const dtos = await cancelledJobsService.getMyCancelledJobs(rider.id, NOW)
    expect(dtos).toHaveLength(1)
    expect(dtos[0]).toMatchObject({
      id: order.id,
      leftSplit: true,
      payAmount: 500,
      splitWaitPayAmount: 120,
      payWithoutWeather: true,
    })
  })
})
