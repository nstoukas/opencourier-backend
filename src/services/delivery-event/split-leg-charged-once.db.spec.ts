import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import {
  EnumCancelledBy,
  EnumChargeWaivedCause,
  EnumCourierCompensationReason,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumPartnerChargeReason,
  EnumRemovalRequestStatus,
} from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { SettingChangeRepository } from 'src/persistence/repositories/setting-change.repository'
import { freshDatabase } from 'src/persistence/test-database.spec'
import {
  NOW,
  addDelivery,
  addEvent,
  addRemovalRequest,
  addRestaurant,
  addRider,
  addUser,
  minutesAgo,
} from 'src/persistence/test-rows.spec'
import { CancellationSweepService } from 'src/services/cancellation/cancellation-sweep.service'
import { DispatchStopRepository } from 'src/persistence/repositories/dispatch-stop.repository'
import { RemovalRequestService } from 'src/services/removal-request/removal-request.service'
import { ConfigKey } from 'src/shared-types'
import { DeliveryEventService } from './delivery-event.service'

// Stand-in for outward-only side effects (sockets, pushes, webhooks, queues, Redis skip list).
// Every method resolves to undefined so only the real database writes run.
function silent<T>(): T {
  const made: Record<string | symbol, jest.Mock | undefined> = {}
  return new Proxy(made, {
    get: (target, name) => (name === 'then' ? undefined : (target[name] ??= jest.fn().mockResolvedValue(undefined))),
  }) as unknown as T
}

// Row 417 & Spec 0035 AC-15 on a real Postgres: a leg made by a split is charged once for its rider's pay when taken
// off its rider after pickup, unless that split charge was waived.
describe('Row 417 / AC-15 on real Postgres: split leg charged once on removal after pickup', () => {
  const database = freshDatabase()

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {})
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // Wires real repositories, real DeliveryEventService, real RemovalRequestService and real CancellationSweepService
  // against this test's fresh Postgres database.
  function buildServices() {
    const { prisma } = database
    const settingChanges = new SettingChangeRepository(prisma)
    const configRepository = new ConfigRepository(prisma)
    const configDomain = new ConfigDomainService(
      configRepository,
      new InstanceConfigDomainService(configRepository, { get: jest.fn() } as unknown as ConfigService, settingChanges)
    )
    const deliveryRepository = new DeliveryRepository(prisma)
    const deliveryEventRepository = new DeliveryEventRepository(prisma)
    const deliveryQuoteRepository = new DeliveryQuoteRepository(prisma)
    const courierRepository = new CourierRepository(prisma)
    const courierCompensationRepository = new CourierCompensationRepository(prisma)
    const partnerChargeRepository = new PartnerChargeRepository(prisma)
    const removalRequestRepository = new RemovalRequestRepository(prisma)

    const deliveryEventService = new DeliveryEventService(
      { get: jest.fn() } as unknown as ConfigService,
      silent(),
      courierRepository,
      deliveryRepository,
      deliveryEventRepository,
      silent(),
      silent(),
      silent(),
      silent(),
      silent(),
      silent(),
      configDomain,
      silent(),
      silent(),
      { findOn: jest.fn().mockResolvedValue(null) } as unknown as DispatchStopRepository,
      silent(),
      courierCompensationRepository,
      partnerChargeRepository,
      removalRequestRepository,
      undefined,
      undefined,
      undefined,
      undefined,
      deliveryQuoteRepository
    )

    // Stub post-removal re-offering (needs matching/OSRM) while keeping every DB write real.
    jest.spyOn(deliveryEventService, 'offerOrWait').mockResolvedValue(undefined)
    jest.spyOn(deliveryEventService, 'matchWaitingDeliveries').mockResolvedValue(undefined)

    const removalRequestService = new RemovalRequestService(
      removalRequestRepository,
      deliveryRepository,
      deliveryEventRepository,
      deliveryEventService,
      configDomain
    )

    const sweepService = new CancellationSweepService(
      deliveryRepository,
      deliveryEventService,
      silent(),
      silent(),
      removalRequestRepository,
      removalRequestService,
      undefined,
      deliveryEventRepository
    )

    return {
      prisma,
      partnerChargeRepository,
      removalRequestRepository,
      deliveryEventService,
      removalRequestService,
      sweepService,
    }
  }

  async function setPayoutSettings() {
    const { prisma } = database
    const rows: Array<{ key: ConfigKey; type: string; value: string }> = [
      { key: ConfigKey.CANCELLATION_PAYOUT_POLICY, type: 'string', value: 'FULL_COMPENSATION' },
      { key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY, type: 'string', value: 'FULL_COMPENSATION' },
      {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        type: 'object',
        value: JSON.stringify({ FULL_COMPENSATION: 100 }),
      },
      { key: ConfigKey.WAIT_PAY_ENABLED, type: 'boolean', value: 'false' },
    ]
    for (const row of rows) {
      await prisma.config.upsert({
        where: { key: row.key },
        create: row,
        update: { type: row.type, value: row.value },
      })
    }
  }

  // Creates a custom admin-defined removal reason (none of the 7 seeded reasons charges the restaurant).
  async function addChargedReason(paidToRider: boolean, chargedToRestaurant: boolean) {
    return database.prisma.removalReason.create({
      data: {
        label: paidToRider ? 'Restaurant fault (paid)' : 'Restaurant fault (unpaid)',
        paidToRider,
        chargedToRestaurant,
        needsNote: false,
        position: 99,
      },
    })
  }

  // Seeds a leg created by a split, already accepted by a rider, with its SPLIT_LEG charge in Postgres.
  async function seedSplitLeg(options: {
    status: EnumDeliveryStatus
    paidToRider: boolean
    chargedToRestaurant: boolean
    waived?: boolean
  }) {
    const { prisma } = database
    await setPayoutSettings()
    const admin = await addUser(prisma, { role: ['ADMIN'], displayName: 'Eleni' })
    const partner = await addRestaurant(prisma, { name: 'Volos Grill' })
    const rider = await addRider(prisma)
    const leg = await addDelivery(prisma, {
      partnerId: partner.id,
      courierId: rider.id,
      status: options.status,
      legNumber: 2,
      legCount: 2,
      totalCompensation: 500,
      totalCost: 0,
      currencyCode: 'EUR',
    })
    // A picked-up or dispatched leg has an ACCEPTED event on the trail (so cancel does not take back the split charge).
    await addEvent(prisma, {
      deliveryId: leg.id,
      type: EnumDeliveryEventType.ACCEPTED,
      courierId: rider.id,
      occurredAt: minutesAgo(20),
      createdAt: minutesAgo(20),
    })
    const splitCharge = await prisma.partnerCharge.create({
      data: {
        partnerId: partner.id,
        deliveryId: leg.id,
        splitLegOf: leg.id,
        amount: 500,
        currencyCode: 'EUR',
        reason: EnumPartnerChargeReason.SPLIT_LEG,
        ...(options.waived
          ? {
              waivedAt: NOW,
              waivedCause: EnumChargeWaivedCause.ADMIN,
              waivedByUserId: admin.id,
              waivedByLabel: 'Eleni',
              waiveReason: 'Waived by admin',
            }
          : {}),
      },
    })
    const reason = await addChargedReason(options.paidToRider, options.chargedToRestaurant)
    const request = await addRemovalRequest(prisma, {
      deliveryId: leg.id,
      courierId: rider.id,
      reasonId: reason.id,
      label: reason.label,
      paidToRider: reason.paidToRider,
      chargedToRestaurant: reason.chargedToRestaurant,
      status: EnumRemovalRequestStatus.OPEN,
      openFor: leg.id,
    })
    return { admin, partner, rider, leg, splitCharge, request }
  }

  describe('PartnerChargeRepository.splitLegChargeCounts on Postgres', () => {
    test('returns true for an unwaived SPLIT_LEG charge, false for missing, waived, or non-split charges', async () => {
      const { prisma, partnerChargeRepository } = buildServices()
      const admin = await addUser(prisma, { role: ['ADMIN'] })
      const partner = await addRestaurant(prisma)
      const countingLeg = await addDelivery(prisma, { partnerId: partner.id })
      const waivedLeg = await addDelivery(prisma, { partnerId: partner.id })
      const ordinaryOrder = await addDelivery(prisma, { partnerId: partner.id })
      const waitOnlyOrder = await addDelivery(prisma, { partnerId: partner.id })

      await prisma.partnerCharge.create({
        data: {
          partnerId: partner.id,
          deliveryId: countingLeg.id,
          splitLegOf: countingLeg.id,
          amount: 500,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.SPLIT_LEG,
        },
      })
      await prisma.partnerCharge.create({
        data: {
          partnerId: partner.id,
          deliveryId: waivedLeg.id,
          splitLegOf: waivedLeg.id,
          amount: 500,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.SPLIT_LEG,
          waivedAt: NOW,
          waivedCause: EnumChargeWaivedCause.ADMIN,
          waivedByUserId: admin.id,
          waivedByLabel: 'Admin',
          waiveReason: 'Goodwill waiver',
        },
      })
      await prisma.partnerCharge.create({
        data: {
          partnerId: partner.id,
          deliveryId: waitOnlyOrder.id,
          waitOf: `${waitOnlyOrder.id}:wait-1`,
          amount: 120,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.WAITING,
        },
      })

      await expect(partnerChargeRepository.splitLegChargeCounts(countingLeg.id)).resolves.toBe(true)
      await expect(partnerChargeRepository.splitLegChargeCounts(waivedLeg.id)).resolves.toBe(false)
      await expect(partnerChargeRepository.splitLegChargeCounts(ordinaryOrder.id)).resolves.toBe(false)
      await expect(partnerChargeRepository.splitLegChargeCounts(waitOnlyOrder.id)).resolves.toBe(false)
    })
  })

  test('clause 1 (paid reason): split leg removed after pickup leaves one charge (SPLIT_LEG), no PARTNER_CHARGED_FOR_REMOVAL event, settles the request, pays the rider, and re-settling changes nothing', async () => {
    const { prisma, removalRequestService, deliveryEventService, removalRequestRepository } = buildServices()
    const { admin, rider, leg, splitCharge, request } = await seedSplitLeg({
      status: EnumDeliveryStatus.PICKED_UP,
      paidToRider: true,
      chargedToRestaurant: true,
    })

    const outcome = await removalRequestService.approve(request.id, admin.id, true)
    expect(outcome).toEqual({
      status: EnumRemovalRequestStatus.APPROVED,
      deliveryStatus: EnumDeliveryStatus.CANCELED,
    })

    // Only the original SPLIT_LEG charge exists; no REMOVAL or CANCELLATION charge.
    const charges = await prisma.partnerCharge.findMany({ where: { deliveryId: leg.id } })
    expect(charges).toHaveLength(1)
    expect(charges[0]).toMatchObject({
      id: splitCharge.id,
      reason: EnumPartnerChargeReason.SPLIT_LEG,
      splitLegOf: leg.id,
      amount: 500,
      waivedAt: null,
    })

    // No PARTNER_CHARGED_FOR_REMOVAL event recorded.
    const chargeEvents = await prisma.deliveryEvent.findMany({
      where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_CHARGED_FOR_REMOVAL },
    })
    expect(chargeEvents).toHaveLength(0)

    // Rider is paid 500 cents via the cancellation award, with its COURIER_PAID_FOR_CANCELLATION event.
    const awards = await prisma.courierCompensation.findMany({ where: { deliveryId: leg.id } })
    expect(awards).toHaveLength(1)
    expect(awards[0]).toMatchObject({
      courierId: rider.id,
      reason: EnumCourierCompensationReason.CANCELLATION,
      cancellationOf: leg.id,
      amount: 500,
      currencyCode: 'EUR',
    })
    const paidEvents = await prisma.deliveryEvent.findMany({
      where: { deliveryId: leg.id, type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION },
    })
    expect(paidEvents).toHaveLength(1)

    // Request is settled so the sweep stops finding it.
    const storedRequest = await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: request.id } })
    expect(storedRequest.status).toBe(EnumRemovalRequestStatus.APPROVED)
    expect(storedRequest.afterPickup).toBe(true)
    expect(storedRequest.settledAt).not.toBeNull()
    const decidedAt = storedRequest.decidedAt ?? NOW
    const unsettled = await removalRequestRepository.findApprovedUnsettled(
      new Date(0),
      new Date(decidedAt.getTime() + 60_000)
    )
    expect(unsettled).toHaveLength(0)

    // Settling again (sweep / replay) changes nothing.
    const countsBefore = {
      charges: await prisma.partnerCharge.count(),
      awards: await prisma.courierCompensation.count(),
      events: await prisma.deliveryEvent.count(),
    }
    await deliveryEventService.settleCancellation(leg.id)
    await deliveryEventService.settleRemoval(request.id)
    expect({
      charges: await prisma.partnerCharge.count(),
      awards: await prisma.courierCompensation.count(),
      events: await prisma.deliveryEvent.count(),
    }).toEqual(countsBefore)
  })

  test('clause 1 (unpaid reason): split leg removed after pickup with unpaid reason writes no rider pay, no REMOVAL charge, no charge event, settles the request, and re-settling changes nothing', async () => {
    const { prisma, removalRequestService, deliveryEventService } = buildServices()
    const { admin, leg, splitCharge, request } = await seedSplitLeg({
      status: EnumDeliveryStatus.ON_THE_WAY,
      paidToRider: false,
      chargedToRestaurant: true,
    })

    await removalRequestService.approve(request.id, admin.id, true)

    // Still only the SPLIT_LEG charge.
    const charges = await prisma.partnerCharge.findMany({ where: { deliveryId: leg.id } })
    expect(charges).toHaveLength(1)
    expect(charges[0]?.id).toBe(splitCharge.id)

    // No PARTNER_CHARGED_FOR_REMOVAL event and no rider compensation.
    expect(
      await prisma.deliveryEvent.count({
        where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_CHARGED_FOR_REMOVAL },
      })
    ).toBe(0)
    expect(await prisma.courierCompensation.count({ where: { deliveryId: leg.id } })).toBe(0)
    expect(
      await prisma.deliveryEvent.count({
        where: { deliveryId: leg.id, type: EnumDeliveryEventType.COURIER_PAID_FOR_CANCELLATION },
      })
    ).toBe(0)

    // Request is settled.
    const storedRequest = await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: request.id } })
    expect(storedRequest.settledAt).not.toBeNull()

    // Re-settling changes nothing.
    const countsBefore = {
      charges: await prisma.partnerCharge.count(),
      awards: await prisma.courierCompensation.count(),
      events: await prisma.deliveryEvent.count(),
    }
    await deliveryEventService.settleCancellation(leg.id)
    await deliveryEventService.settleRemoval(request.id)
    expect({
      charges: await prisma.partnerCharge.count(),
      awards: await prisma.courierCompensation.count(),
      events: await prisma.deliveryEvent.count(),
    }).toEqual(countsBefore)
  })

  test('clause 2: split leg removed BEFORE pickup writes both the REMOVAL charge and PARTNER_CHARGED_FOR_REMOVAL event alongside the existing SPLIT_LEG charge', async () => {
    const { prisma, removalRequestService } = buildServices()
    const { admin, rider, leg, request } = await seedSplitLeg({
      status: EnumDeliveryStatus.DISPATCHED,
      paidToRider: true,
      chargedToRestaurant: true,
    })

    const outcome = await removalRequestService.approve(request.id, admin.id, false)
    expect(outcome).toEqual({
      status: EnumRemovalRequestStatus.APPROVED,
      deliveryStatus: EnumDeliveryStatus.ASSIGNING_COURIER,
    })

    // Both the SPLIT_LEG charge and the new REMOVAL charge exist.
    const charges = await prisma.partnerCharge.findMany({
      where: { deliveryId: leg.id },
      orderBy: { reason: 'asc' },
    })
    expect(charges).toHaveLength(2)
    expect(charges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: EnumPartnerChargeReason.SPLIT_LEG,
          splitLegOf: leg.id,
          amount: 500,
        }),
        expect.objectContaining({
          reason: EnumPartnerChargeReason.REMOVAL,
          removalOf: request.id,
          amount: 500,
        }),
      ])
    )

    // PARTNER_CHARGED_FOR_REMOVAL event is recorded on the leg.
    const chargeEvents = await prisma.deliveryEvent.findMany({
      where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_CHARGED_FOR_REMOVAL },
    })
    expect(chargeEvents).toHaveLength(1)

    // Rider is paid via the pre-pickup REMOVAL award, and request is settled.
    const awards = await prisma.courierCompensation.findMany({ where: { deliveryId: leg.id } })
    expect(awards).toHaveLength(1)
    expect(awards[0]).toMatchObject({
      courierId: rider.id,
      reason: EnumCourierCompensationReason.REMOVAL,
      removalOf: request.id,
      amount: 500,
    })
    const storedRequest = await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: request.id } })
    expect(storedRequest.afterPickup).toBe(false)
    expect(storedRequest.settledAt).not.toBeNull()
  })

  test('clause 3: ordinary order and kept first leg of a split removed after pickup both write the REMOVAL charge and event', async () => {
    const { prisma, removalRequestService } = buildServices()
    await setPayoutSettings()
    const admin = await addUser(prisma, { role: ['ADMIN'], displayName: 'Eleni' })
    const partner = await addRestaurant(prisma, { name: 'Volos Grill' })
    const reason = await addChargedReason(true, true)

    // (a) Ordinary order (no split).
    const rider1 = await addRider(prisma)
    const ordinary = await addDelivery(prisma, {
      partnerId: partner.id,
      courierId: rider1.id,
      status: EnumDeliveryStatus.PICKED_UP,
      totalCompensation: 420,
      totalCost: 500,
      currencyCode: 'EUR',
    })
    const reqOrdinary = await addRemovalRequest(prisma, {
      deliveryId: ordinary.id,
      courierId: rider1.id,
      reasonId: reason.id,
      label: reason.label,
      paidToRider: true,
      chargedToRestaurant: true,
      status: EnumRemovalRequestStatus.OPEN,
      openFor: ordinary.id,
    })

    // (b) Kept first leg of a split: leg 1 has no SPLIT_LEG charge even though sibling leg 2 has one.
    const rider2 = await addRider(prisma)
    const keptLeg1 = await addDelivery(prisma, {
      partnerId: partner.id,
      courierId: rider2.id,
      status: EnumDeliveryStatus.PICKED_UP,
      legNumber: 1,
      legCount: 2,
      orderReference: 'SPLIT-REF-1',
      totalCompensation: 480,
      totalCost: 550,
      currencyCode: 'EUR',
    })
    const siblingLeg2 = await addDelivery(prisma, {
      partnerId: partner.id,
      status: EnumDeliveryStatus.ASSIGNING_COURIER,
      legNumber: 2,
      legCount: 2,
      orderReference: 'SPLIT-REF-1',
      totalCompensation: 480,
      totalCost: 0,
      currencyCode: 'EUR',
    })
    await prisma.partnerCharge.create({
      data: {
        partnerId: partner.id,
        deliveryId: siblingLeg2.id,
        splitLegOf: siblingLeg2.id,
        amount: 480,
        currencyCode: 'EUR',
        reason: EnumPartnerChargeReason.SPLIT_LEG,
      },
    })
    const reqKeptLeg1 = await addRemovalRequest(prisma, {
      deliveryId: keptLeg1.id,
      courierId: rider2.id,
      reasonId: reason.id,
      label: reason.label,
      paidToRider: true,
      chargedToRestaurant: true,
      status: EnumRemovalRequestStatus.OPEN,
      openFor: keptLeg1.id,
    })

    await removalRequestService.approve(reqOrdinary.id, admin.id, true)
    await removalRequestService.approve(reqKeptLeg1.id, admin.id, true)

    for (const [deliveryId, requestId, expectedAmount] of [
      [ordinary.id, reqOrdinary.id, 420],
      [keptLeg1.id, reqKeptLeg1.id, 480],
    ] as const) {
      const charges = await prisma.partnerCharge.findMany({ where: { deliveryId } })
      expect(charges).toHaveLength(1)
      expect(charges[0]).toMatchObject({
        reason: EnumPartnerChargeReason.REMOVAL,
        removalOf: requestId,
        amount: expectedAmount,
      })
      const events = await prisma.deliveryEvent.findMany({
        where: { deliveryId, type: EnumDeliveryEventType.PARTNER_CHARGED_FOR_REMOVAL },
      })
      expect(events).toHaveLength(1)
      const stored = await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: requestId } })
      expect(stored.settledAt).not.toBeNull()
    }
  })

  test('clause 4: split leg whose SPLIT_LEG charge was waived by an admin writes the REMOVAL charge and event', async () => {
    const { prisma, removalRequestService } = buildServices()
    const { admin, rider, leg, splitCharge, request } = await seedSplitLeg({
      status: EnumDeliveryStatus.PICKED_UP,
      paidToRider: true,
      chargedToRestaurant: true,
      waived: true,
    })

    await removalRequestService.approve(request.id, admin.id, true)

    // The waived SPLIT_LEG charge remains waived, and the new counting REMOVAL charge is written.
    const charges = await prisma.partnerCharge.findMany({ where: { deliveryId: leg.id } })
    expect(charges).toHaveLength(2)
    expect(charges).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: splitCharge.id,
          reason: EnumPartnerChargeReason.SPLIT_LEG,
          waivedAt: NOW,
        }),
        expect.objectContaining({
          reason: EnumPartnerChargeReason.REMOVAL,
          removalOf: request.id,
          amount: 500,
          waivedAt: null,
        }),
      ])
    )

    // PARTNER_CHARGED_FOR_REMOVAL event recorded and rider paid as before.
    expect(
      await prisma.deliveryEvent.count({
        where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_CHARGED_FOR_REMOVAL },
      })
    ).toBe(1)
    expect(await prisma.courierCompensation.findMany({ where: { deliveryId: leg.id } })).toMatchObject([
      { courierId: rider.id, reason: EnumCourierCompensationReason.CANCELLATION, amount: 500 },
    ])

    const storedRequest = await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: request.id } })
    expect(storedRequest.settledAt).not.toBeNull()
  })

  test('clause 5: reason that does not charge the restaurant writes no REMOVAL charge and never looks up the split charge', async () => {
    const { prisma, partnerChargeRepository, removalRequestService } = buildServices()
    const { admin, leg, splitCharge, request } = await seedSplitLeg({
      status: EnumDeliveryStatus.PICKED_UP,
      paidToRider: true,
      chargedToRestaurant: false,
    })
    const lookupSpy = jest.spyOn(partnerChargeRepository, 'splitLegChargeCounts')

    await removalRequestService.approve(request.id, admin.id, true)

    expect(lookupSpy).not.toHaveBeenCalled()
    const charges = await prisma.partnerCharge.findMany({ where: { deliveryId: leg.id } })
    expect(charges).toHaveLength(1)
    expect(charges[0]?.id).toBe(splitCharge.id)
    expect(
      await prisma.deliveryEvent.count({
        where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_CHARGED_FOR_REMOVAL },
      })
    ).toBe(0)
    const storedRequest = await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: request.id } })
    expect(storedRequest.settledAt).not.toBeNull()
  })

  test('clause 6: lookup failure leaves no REMOVAL charge and settledAt null without throwing, and the next sweep finishes settlement', async () => {
    const { prisma, partnerChargeRepository, deliveryEventService, sweepService } = buildServices()
    await setPayoutSettings()
    const admin = await addUser(prisma, { role: ['ADMIN'], displayName: 'Eleni' })
    const partner = await addRestaurant(prisma, { name: 'Volos Grill' })
    const rider = await addRider(prisma)
    const reason = await addChargedReason(true, true)

    // Seed a split leg already cancelled 10 minutes before NOW, with its approval on the trail and settledAt null.
    const leg = await addDelivery(prisma, {
      partnerId: partner.id,
      courierId: rider.id,
      status: EnumDeliveryStatus.CANCELED,
      cancelledBy: EnumCancelledBy.COOP,
      cancelledFromStatus: EnumDeliveryStatus.PICKED_UP,
      cancelledAt: minutesAgo(10),
      legNumber: 2,
      legCount: 2,
      totalCompensation: 500,
      totalCost: 0,
      currencyCode: 'EUR',
    })
    const splitCharge = await prisma.partnerCharge.create({
      data: {
        partnerId: partner.id,
        deliveryId: leg.id,
        splitLegOf: leg.id,
        amount: 500,
        currencyCode: 'EUR',
        reason: EnumPartnerChargeReason.SPLIT_LEG,
      },
    })
    const request = await addRemovalRequest(prisma, {
      deliveryId: leg.id,
      courierId: rider.id,
      reasonId: reason.id,
      label: reason.label,
      paidToRider: true,
      chargedToRestaurant: true,
      status: EnumRemovalRequestStatus.APPROVED,
      openFor: null,
      decidedAt: minutesAgo(10),
      decidedByUserId: admin.id,
      payAmount: 500,
      payPolicy: 'FULL_COMPENSATION',
      afterPickup: true,
      settledAt: null,
    })
    await addEvent(prisma, {
      deliveryId: leg.id,
      type: EnumDeliveryEventType.REMOVAL_APPROVED,
      courierId: rider.id,
      occurredAt: minutesAgo(10),
      createdAt: minutesAgo(10),
    })

    // First attempt fails when checking the split charge: must not throw, leaves settledAt null and no REMOVAL charge.
    jest.spyOn(partnerChargeRepository, 'splitLegChargeCounts').mockRejectedValueOnce(new Error('DB read error'))

    await expect(deliveryEventService.settleCancellation(leg.id)).resolves.toBeUndefined()

    expect((await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: request.id } })).settledAt).toBeNull()
    expect(await prisma.partnerCharge.findMany({ where: { deliveryId: leg.id } })).toMatchObject([
      { id: splitCharge.id, reason: EnumPartnerChargeReason.SPLIT_LEG },
    ])
    expect(
      await prisma.deliveryEvent.count({
        where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_CHARGED_FOR_REMOVAL },
      })
    ).toBe(0)
    // Rider compensation was already written in the first pass.
    expect(await prisma.courierCompensation.findMany({ where: { deliveryId: leg.id } })).toMatchObject([
      { courierId: rider.id, reason: EnumCourierCompensationReason.CANCELLATION, amount: 500 },
    ])

    // Next sweep runs at fixed NOW (10 minutes after decision): hits real Postgres, sees the counting SPLIT_LEG charge,
    // writes no REMOVAL charge, and marks the request settled.
    await sweepService.sweep(NOW)

    expect(
      (await prisma.deliveryRemovalRequest.findUniqueOrThrow({ where: { id: request.id } })).settledAt
    ).not.toBeNull()
    expect(await prisma.partnerCharge.findMany({ where: { deliveryId: leg.id } })).toMatchObject([
      { id: splitCharge.id, reason: EnumPartnerChargeReason.SPLIT_LEG },
    ])
    expect(
      await prisma.deliveryEvent.count({
        where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_CHARGED_FOR_REMOVAL },
      })
    ).toBe(0)
    expect(await prisma.courierCompensation.count({ where: { deliveryId: leg.id } })).toBe(1)
  })
})
