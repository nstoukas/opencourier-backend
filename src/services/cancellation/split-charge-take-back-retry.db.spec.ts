import { ConflictException, Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import {
  EnumCancelledBy,
  EnumChargeWaivedCause,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumPartnerChargeReason,
  Prisma,
  PrismaClient,
} from '@prisma/types'
import { athensMonthOf } from 'src/domains/partner-billing/billing-month'
import { PartnerChargesAlreadyBilledException } from 'src/errors'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DispatchStopRepository } from 'src/persistence/repositories/dispatch-stop.repository'
import { OwedMoneyRepository } from 'src/persistence/repositories/owed-money.repository'
import { PartnerBillingRepository } from 'src/persistence/repositories/partner-billing.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { SettingChangeRepository } from 'src/persistence/repositories/setting-change.repository'
import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { freshDatabase, waitForLockWaiter } from 'src/persistence/test-database.spec'
import {
  addDelivery,
  addEvent,
  addRemovalRequest,
  addRestaurant,
  addRider,
  addUser,
  minutesAgo,
} from 'src/persistence/test-rows.spec'
import { runAsAdmin } from 'src/services/acting-admin/acting-admin'
import { ChargeCorrectionService } from 'src/services/charge-correction/charge-correction.service'
import { DeliveryCalculationService } from 'src/services/delivery-calculation/delivery-calculation.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { OwedMoneyService } from 'src/services/owed-money/owed-money.service'
import { PartnerBillingService } from 'src/services/partner-billing/partner-billing.service'
import { RemovalRequestService } from 'src/services/removal-request/removal-request.service'
import { ConfigKey } from 'src/shared-types'
import { CancellationSweepService } from './cancellation-sweep.service'

const SECOND_MS = 1000
const MINUTE_MS = 60 * SECOND_MS
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

// Stand-in for outward-only side effects (sockets, pushes, webhooks, queues, Redis).
// Every method resolves to undefined so only the real Postgres reads and writes run.
function silent<T>(): T {
  const made: Record<string | symbol, jest.Mock | undefined> = {}
  return new Proxy(made, {
    get: (target, name) => (name === 'then' ? undefined : (target[name] ??= jest.fn().mockResolvedValue(undefined))),
  }) as unknown as T
}

// Small helper for coordinating two concurrent database operations in lock tests.
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

// Scope row 422 on a real Postgres:
// When taking back an ended split leg's charge fails at the moment the leg ends, the minute sweep
// (1 minute to 1 day old) and hourly owed-pay check (1 day to 30 days old) try again in one transaction,
// respecting admin put-backs, open bills, existing waivers, paid riders, and concurrent runs.
describe('Row 422 on real Postgres: failed take-back of a split charge is tried again by the sweeps', () => {
  const database = freshDatabase()

  let warnLogSpy: jest.SpyInstance
  let errorLogSpy: jest.SpyInstance

  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {})
    warnLogSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    errorLogSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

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
    const partnerBillingRepository = new PartnerBillingRepository(prisma)
    const removalRequestRepository = new RemovalRequestRepository(prisma)
    const splitRequestRepository = new SplitRequestRepository(prisma)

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
      silent<DeliveryCalculationService>(),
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
      splitRequestRepository,
      undefined,
      undefined,
      deliveryQuoteRepository
    )

    // Stub matching triggers that need OSRM/Redis while keeping every database write real.
    jest.spyOn(deliveryEventService, 'offerOrWait').mockResolvedValue(undefined)
    jest.spyOn(deliveryEventService, 'matchWaitingDeliveries').mockResolvedValue(undefined)

    const partnerBillingService = new PartnerBillingService(partnerBillingRepository)
    const chargeCorrectionService = new ChargeCorrectionService(
      deliveryRepository,
      partnerChargeRepository,
      removalRequestRepository,
      deliveryEventService,
      partnerBillingService,
      deliveryQuoteRepository,
      deliveryEventRepository
    )
    const removalRequestService = new RemovalRequestService(
      removalRequestRepository,
      deliveryRepository,
      deliveryEventRepository,
      deliveryEventService,
      configDomain,
      deliveryQuoteRepository
    )
    const owedMoneyService = new OwedMoneyService(
      new OwedMoneyRepository(prisma),
      deliveryEventRepository,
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
      deliveryEventRepository,
      owedMoneyService
    )

    return {
      prisma,
      partnerChargeRepository,
      partnerBillingRepository,
      partnerBillingService,
      deliveryEventRepository,
      deliveryEventService,
      chargeCorrectionService,
      removalRequestService,
      sweepService,
    }
  }

  // Installs a Postgres BEFORE INSERT trigger on DeliveryEvent that refuses PARTNER_SPLIT_CHARGE_VOIDED
  // (for every delivery when onlyDeliveryId is omitted, or only for one delivery when given).
  async function withRefusedVoidEventTrigger<T>(
    prisma: PrismaClient,
    work: () => Promise<T>,
    onlyDeliveryId?: string
  ): Promise<T> {
    const condition = onlyDeliveryId
      ? `NEW."type" = 'PARTNER_SPLIT_CHARGE_VOIDED' AND NEW."deliveryId" = '${onlyDeliveryId.replace(/'/g, "''")}'`
      : `NEW."type" = 'PARTNER_SPLIT_CHARGE_VOIDED'`
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION refuse_split_charge_voided_event() RETURNS trigger AS $$
      BEGIN
        IF ${condition} THEN
          RAISE EXCEPTION 'Simulated Postgres failure saving PARTNER_SPLIT_CHARGE_VOIDED';
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql
    `)
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER trg_refuse_split_charge_voided_event
      BEFORE INSERT ON "DeliveryEvent"
      FOR EACH ROW EXECUTE FUNCTION refuse_split_charge_voided_event()
    `)
    try {
      return await work()
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS trg_refuse_split_charge_voided_event ON "DeliveryEvent"`)
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS refuse_split_charge_voided_event()`)
    }
  }

  async function addAdminUser(email = 'eleni@coop.gr', displayName = 'Eleni') {
    const user = await addUser(database.prisma, { role: ['ADMIN'], email, displayName })
    return { id: user.id, email: user.email, username: user.username, displayName: user.displayName }
  }

  async function seedSplitLeg(options?: {
    partnerId?: string
    amount?: number
    currencyCode?: string
    status?: EnumDeliveryStatus
  }) {
    const { prisma } = database
    const partner = options?.partnerId
      ? await prisma.partner.findUniqueOrThrow({ where: { id: options.partnerId } })
      : await addRestaurant(prisma, { name: 'Volos Grill' })
    const leg = await addDelivery(prisma, {
      partnerId: partner.id,
      status: options?.status ?? EnumDeliveryStatus.ASSIGNING_COURIER,
      legNumber: 2,
      legCount: 2,
      totalCompensation: options?.amount ?? 420,
      totalCost: 0,
      currencyCode: options?.currencyCode ?? 'EUR',
    })
    const charge = await prisma.partnerCharge.create({
      data: {
        partnerId: partner.id,
        deliveryId: leg.id,
        splitLegOf: leg.id,
        amount: options?.amount ?? 420,
        currencyCode: options?.currencyCode ?? 'EUR',
        reason: EnumPartnerChargeReason.SPLIT_LEG,
      },
    })
    return { partner, leg, charge }
  }

  async function billAndUndo(
    partnerBillingRepository: PartnerBillingRepository,
    input: { partnerId: string; chargeId: string; adminId: string; reference?: string }
  ) {
    const bill = await partnerBillingRepository.createBillIfAllUnbilled({
      partnerId: input.partnerId,
      month: '2026-12',
      reference: input.reference ?? 'BILL-UNDONE-01',
      chargeIds: [input.chargeId],
      billedByUserId: input.adminId,
      billedByLabel: 'Eleni',
    })
    expect(bill).not.toBeNull()
    const undone = await partnerBillingRepository.undoBill({
      billId: bill!.id,
      undoneByUserId: input.adminId,
      undoneByLabel: 'Eleni',
      undoReason: 'Wrong period',
    })
    expect(undone).toBe('UNDONE')
    return bill!
  }

  const endEvent = (
    deliveryId: string,
    endingStatus: 'CANCELED' | 'FAILED',
    actor: EnumEventActor = EnumEventActor.ADMIN
  ) =>
    endingStatus === 'CANCELED'
      ? ({
          deliveryId,
          type: EnumDeliveryEventType.CANCELED,
          actor,
          source: EnumDeliveryEventSource.OPENCOURIER,
          cancelledBy: actor === EnumEventActor.PARTNER ? EnumCancelledBy.RESTAURANT : EnumCancelledBy.COOP,
        } as const)
      : ({
          deliveryId,
          type: EnumDeliveryEventType.FAILED,
          actor,
          source: EnumDeliveryEventSource.OPENCOURIER,
        } as const)

  // Ends a split leg while Postgres refuses the void event, leaving the charge behind for the sweeps to retry.
  async function endWithFailedTakeBack(
    services: ReturnType<typeof buildServices>,
    deliveryId: string,
    endingStatus: 'CANCELED' | 'FAILED',
    options?: { adminUserId?: string; actor?: EnumEventActor; endedAt?: Date }
  ) {
    const { prisma, deliveryEventService } = services
    const run = () =>
      withRefusedVoidEventTrigger(prisma, () =>
        deliveryEventService.processDeliveryEvent(endEvent(deliveryId, endingStatus, options?.actor))
      )
    if (options?.adminUserId) {
      await runAsAdmin(options.adminUserId, run)
    } else {
      await run()
    }
    if (options?.endedAt) {
      const eventType =
        endingStatus === 'CANCELED' ? EnumDeliveryEventType.CANCELED : EnumDeliveryEventType.FAILED
      await prisma.deliveryEvent.updateMany({
        where: { deliveryId, type: eventType, transitionSuccessful: true },
        data: { createdAt: options.endedAt },
      })
    }
    errorLogSpy.mockClear()
    warnLogSpy.mockClear()
  }

  // Configures payout settings needed for the Row 417 removal-before-pickup path.
  async function seedRemovalSettings(prisma: PrismaClient) {
    for (const row of [
      { key: ConfigKey.CANCELLATION_PAYOUT_POLICY, type: 'string', value: 'FULL_COMPENSATION' },
      { key: ConfigKey.REASSIGNMENT_PAYOUT_DEFAULT_POLICY, type: 'string', value: 'FULL_COMPENSATION' },
      {
        key: ConfigKey.REASSIGNMENT_PAYOUT_POLICIES,
        type: 'object',
        value: JSON.stringify({ FULL_COMPENSATION: 100 }),
      },
      { key: ConfigKey.WAIT_PAY_ENABLED, type: 'boolean', value: 'false' },
    ]) {
      await prisma.config.upsert({ where: { key: row.key }, create: row, update: row })
    }
  }

  // Seeds a split leg accepted by a rider, then removed before pickup for a reason charged to the restaurant (row 417).
  async function seedRow417Leg(
    services: ReturnType<typeof buildServices>,
    adminId: string,
    options?: { amount?: number }
  ) {
    const { prisma, removalRequestService } = services
    await seedRemovalSettings(prisma)
    const rider = await addRider(prisma)
    const { partner, leg, charge: splitCharge } = await seedSplitLeg({
      amount: options?.amount ?? 420,
      currencyCode: 'EUR',
      status: EnumDeliveryStatus.DISPATCHED,
    })
    await prisma.delivery.update({ where: { id: leg.id }, data: { courierId: rider.id } })
    await addEvent(prisma, {
      deliveryId: leg.id,
      type: EnumDeliveryEventType.ACCEPTED,
      courierId: rider.id,
      occurredAt: minutesAgo(10),
      createdAt: minutesAgo(10),
    })
    const reason = await prisma.removalReason.create({
      data: {
        label: 'Kitchen delay',
        paidToRider: true,
        chargedToRestaurant: true,
        needsNote: false,
        position: 99,
      },
    })
    const removalReq = await addRemovalRequest(prisma, {
      deliveryId: leg.id,
      courierId: rider.id,
      reasonId: reason.id,
      label: reason.label,
      paidToRider: true,
      chargedToRestaurant: true,
    })
    await removalRequestService.approve(removalReq.id, adminId, false)
    const removalCharge = await prisma.partnerCharge.findUniqueOrThrow({ where: { removalOf: removalReq.id } })
    return { partner, leg, splitCharge, removalReq, removalCharge, rider }
  }

  const voidEventsOf = (deliveryId: string) =>
    database.prisma.deliveryEvent.findMany({
      where: { deliveryId, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
    })

  // Sweep clock helper: `minutesLater` after the real clock when the leg ended.
  const later = (offsetMs: number) => new Date(Date.now() + offsetMs)

  describe('Clause (a): failed take-back is retried automatically once with one PARTNER_SPLIT_CHARGE_VOIDED event', () => {
    it.each(['CANCELED', 'FAILED'] as const)(
      'never-billed charge (%s): minute sweep deletes the charge with 1 event; running again adds no second event',
      async (endingStatus) => {
        const services = buildServices()
        const { prisma, sweepService } = services
        const { leg, charge } = await seedSplitLeg({ amount: 420, currencyCode: 'EUR' })

        await endWithFailedTakeBack(services, leg.id, endingStatus)

        // Still counting before the retry runs.
        expect(await prisma.partnerCharge.findUnique({ where: { id: charge.id } })).not.toBeNull()
        expect(await voidEventsOf(leg.id)).toHaveLength(0)

        await sweepService.sweep(later(5 * MINUTE_MS))

        expect(await prisma.partnerCharge.findUnique({ where: { id: charge.id } })).toBeNull()
        const events = await voidEventsOf(leg.id)
        expect(events).toHaveLength(1)
        expect(events[0]).toMatchObject({
          deliveryId: leg.id,
          type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED,
          actor: EnumEventActor.SYSTEM,
          eventSource: EnumDeliveryEventSource.OPENCOURIER,
          oldStatus: endingStatus,
          newStatus: endingStatus,
          transitionSuccessful: true,
          messageCode: 'SPLIT_LEG_CHARGE_VOIDED',
          messageParams: { amount: 420, currency: 'EUR' },
        })
        expect(errorLogSpy).not.toHaveBeenCalled()

        // Running both jobs again adds no second event.
        await sweepService.sweep(later(6 * MINUTE_MS))
        await sweepService.checkOwedPay(later(2 * DAY_MS))
        expect(await voidEventsOf(leg.id)).toHaveLength(1)
      }
    )

    it.each(['CANCELED', 'FAILED'] as const)(
      'undone-bill charge (%s): minute sweep waives the charge as LEG_ENDED with 1 event and keeps the bill line; running again adds no second event',
      async (endingStatus) => {
        const services = buildServices()
        const { prisma, partnerBillingRepository, sweepService } = services
        const admin = await addAdminUser()
        const { partner, leg, charge } = await seedSplitLeg({ amount: 460, currencyCode: 'EUR' })
        const undoneBill = await billAndUndo(partnerBillingRepository, {
          partnerId: partner.id,
          chargeId: charge.id,
          adminId: admin.id,
          reference: 'UNDONE-422',
        })

        await endWithFailedTakeBack(services, leg.id, endingStatus)

        const beforeRetry = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
        expect(beforeRetry.waivedAt).toBeNull()
        expect(await voidEventsOf(leg.id)).toHaveLength(0)

        await sweepService.sweep(later(5 * MINUTE_MS))

        const waived = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
        expect(waived.waivedAt).not.toBeNull()
        expect(waived.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
        expect(waived.waivedByUserId).toBeNull()
        expect(waived.waivedByLabel).toBeNull()
        expect(waived.waiveReason).toBeNull()
        expect(
          await prisma.partnerBillLine.count({ where: { billId: undoneBill.id, chargeId: charge.id } })
        ).toBe(1)

        const events = await voidEventsOf(leg.id)
        expect(events).toHaveLength(1)
        expect(events[0]).toMatchObject({
          deliveryId: leg.id,
          type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED,
          actor: EnumEventActor.SYSTEM,
          oldStatus: endingStatus,
          newStatus: endingStatus,
          transitionSuccessful: true,
          messageCode: 'SPLIT_LEG_CHARGE_VOIDED',
          messageParams: { amount: 460, currency: 'EUR' },
        })
        expect(errorLogSpy).not.toHaveBeenCalled()

        await sweepService.sweep(later(6 * MINUTE_MS))
        await sweepService.checkOwedPay(later(2 * DAY_MS))
        expect(await voidEventsOf(leg.id)).toHaveLength(1)
      }
    )

    it('hourly check (checkOwedPay) takes back failed charges (both deleted and undone-bill paths) aged 2 days with 1 event each', async () => {
      const services = buildServices()
      const { prisma, partnerBillingRepository, sweepService } = services
      const admin = await addAdminUser()

      const { leg: deletedLeg, charge: deletedCharge } = await seedSplitLeg({ amount: 400 })
      const { partner, leg: waivedLeg, charge: waivedCharge } = await seedSplitLeg({ amount: 450 })
      await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: waivedCharge.id,
        adminId: admin.id,
        reference: 'UNDONE-HOURLY',
      })

      await endWithFailedTakeBack(services, deletedLeg.id, 'CANCELED')
      await endWithFailedTakeBack(services, waivedLeg.id, 'FAILED')

      await sweepService.checkOwedPay(later(2 * DAY_MS))

      expect(await prisma.partnerCharge.findUnique({ where: { id: deletedCharge.id } })).toBeNull()
      expect(await voidEventsOf(deletedLeg.id)).toHaveLength(1)

      const waived = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: waivedCharge.id } })
      expect(waived.waivedAt).not.toBeNull()
      expect(waived.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
      expect(await voidEventsOf(waivedLeg.id)).toHaveLength(1)

      // Running the hourly check again adds no second event.
      await sweepService.checkOwedPay(later(2 * DAY_MS + HOUR_MS))
      expect(await voidEventsOf(deletedLeg.id)).toHaveLength(1)
      expect(await voidEventsOf(waivedLeg.id)).toHaveLength(1)
      expect(errorLogSpy).not.toHaveBeenCalled()
    })

    it('row 417 path (accepted, removed before pickup for a charged reason, then cancelled while waiting): sweep deletes split charge, keeps removal charge, records 1 event', async () => {
      const services = buildServices()
      const { prisma, sweepService } = services
      const admin = await addAdminUser()
      const { leg, splitCharge, removalCharge } = await seedRow417Leg(services, admin.id, { amount: 430 })

      await endWithFailedTakeBack(services, leg.id, 'CANCELED', { adminUserId: admin.id })

      expect(await prisma.partnerCharge.findUnique({ where: { id: splitCharge.id } })).not.toBeNull()
      expect(await voidEventsOf(leg.id)).toHaveLength(0)

      await sweepService.sweep(later(5 * MINUTE_MS))

      expect(await prisma.partnerCharge.findUnique({ where: { id: splitCharge.id } })).toBeNull()
      // The removal charge that covers the removed rider stays intact.
      const keptRemoval = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: removalCharge.id } })
      expect(keptRemoval.waivedAt).toBeNull()

      const events = await voidEventsOf(leg.id)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        deliveryId: leg.id,
        type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED,
        oldStatus: EnumDeliveryStatus.CANCELED,
        newStatus: EnumDeliveryStatus.CANCELED,
        messageParams: { amount: 430, currency: 'EUR' },
      })

      await sweepService.sweep(later(6 * MINUTE_MS))
      expect(await voidEventsOf(leg.id)).toHaveLength(1)
    })
  })

  describe('Clause (b): one transaction on retry — failure rolls back, logs, does not throw, other legs succeed, next run takes it back', () => {
    it.each(['deleted', 'undone-bill'] as const)(
      'minute sweep (%s path): when the void event fails for one leg, its charge stays counting, job does not throw, other leg is handled, and the next run takes it back',
      async (path) => {
        const services = buildServices()
        const { prisma, partnerBillingRepository, sweepService } = services
        const admin = await addAdminUser()

        // Create blockedLeg first so it is processed before healthyLeg (oldest-first ordering).
        const {
          partner: blockedPartner,
          leg: blockedLeg,
          charge: blockedCharge,
        } = await seedSplitLeg({ amount: 410 })
        const {
          partner: healthyPartner,
          leg: healthyLeg,
          charge: healthyCharge,
        } = await seedSplitLeg({ amount: 480 })

        if (path === 'undone-bill') {
          await billAndUndo(partnerBillingRepository, {
            partnerId: blockedPartner.id,
            chargeId: blockedCharge.id,
            adminId: admin.id,
            reference: 'UNDONE-BLOCKED',
          })
          await billAndUndo(partnerBillingRepository, {
            partnerId: healthyPartner.id,
            chargeId: healthyCharge.id,
            adminId: admin.id,
            reference: 'UNDONE-HEALTHY',
          })
        }

        await endWithFailedTakeBack(services, blockedLeg.id, 'CANCELED')
        await endWithFailedTakeBack(services, healthyLeg.id, 'FAILED')

        // Trigger refuses PARTNER_SPLIT_CHARGE_VOIDED only for blockedLeg during this sweep run.
        await withRefusedVoidEventTrigger(
          prisma,
          async () => {
            await expect(sweepService.sweep(later(5 * MINUTE_MS))).resolves.toBeUndefined()
          },
          blockedLeg.id
        )

        // blockedLeg rolled back: charge still counts, 0 void events, error logged.
        const stillCounting = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: blockedCharge.id } })
        expect(stillCounting).toMatchObject({
          id: blockedCharge.id,
          amount: 410,
          billId: null,
          waivedAt: null,
          waivedCause: null,
        })
        expect(await voidEventsOf(blockedLeg.id)).toHaveLength(0)
        expect(
          errorLogSpy.mock.calls
            .map((call) => String(call[0]))
            .some((line) => line.includes(`Could not take back the split charge of delivery ${blockedLeg.id}`))
        ).toBe(true)

        // healthyLeg was still handled in the SAME sweep run.
        if (path === 'deleted') {
          expect(await prisma.partnerCharge.findUnique({ where: { id: healthyCharge.id } })).toBeNull()
        } else {
          const waivedHealthy = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: healthyCharge.id } })
          expect(waivedHealthy.waivedAt).not.toBeNull()
          expect(waivedHealthy.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
        }
        expect(await voidEventsOf(healthyLeg.id)).toHaveLength(1)

        // Trigger is now dropped: the next sweep run takes back blockedLeg cleanly.
        errorLogSpy.mockClear()
        await sweepService.sweep(later(6 * MINUTE_MS))

        if (path === 'deleted') {
          expect(await prisma.partnerCharge.findUnique({ where: { id: blockedCharge.id } })).toBeNull()
        } else {
          const waivedBlocked = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: blockedCharge.id } })
          expect(waivedBlocked.waivedAt).not.toBeNull()
          expect(waivedBlocked.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
        }
        expect(await voidEventsOf(blockedLeg.id)).toHaveLength(1)
        expect(await voidEventsOf(healthyLeg.id)).toHaveLength(1)
        expect(errorLogSpy).not.toHaveBeenCalled()
      }
    )

    it('hourly check: when the void event fails for one leg, its charge stays counting, job does not throw, other leg is handled, and the next run takes it back', async () => {
      const services = buildServices()
      const { prisma, sweepService } = services
      const { leg: blockedLeg, charge: blockedCharge } = await seedSplitLeg({ amount: 410 })
      const { leg: healthyLeg, charge: healthyCharge } = await seedSplitLeg({ amount: 480 })

      await endWithFailedTakeBack(services, blockedLeg.id, 'CANCELED')
      await endWithFailedTakeBack(services, healthyLeg.id, 'CANCELED')

      await withRefusedVoidEventTrigger(
        prisma,
        async () => {
          await expect(sweepService.checkOwedPay(later(2 * DAY_MS))).resolves.toBeUndefined()
        },
        blockedLeg.id
      )

      expect(await prisma.partnerCharge.findUnique({ where: { id: blockedCharge.id } })).not.toBeNull()
      expect(await voidEventsOf(blockedLeg.id)).toHaveLength(0)
      expect(await prisma.partnerCharge.findUnique({ where: { id: healthyCharge.id } })).toBeNull()
      expect(await voidEventsOf(healthyLeg.id)).toHaveLength(1)

      errorLogSpy.mockClear()
      await sweepService.checkOwedPay(later(2 * DAY_MS + HOUR_MS))
      expect(await prisma.partnerCharge.findUnique({ where: { id: blockedCharge.id } })).toBeNull()
      expect(await voidEventsOf(blockedLeg.id)).toHaveLength(1)
      expect(errorLogSpy).not.toHaveBeenCalled()
    })
  })

  describe('Clause (c): admin put-back is respected forever, scoped to chargeId, and held under a row lock', () => {
    it('a charge waived as LEG_ENDED on an undone bill and put back by an admin is never taken again by either job', async () => {
      const services = buildServices()
      const { prisma, partnerBillingRepository, deliveryEventService, chargeCorrectionService, sweepService } = services
      const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
      const { partner, leg, charge } = await seedSplitLeg({ amount: 450 })
      await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: charge.id,
        adminId: admin.id,
        reference: 'UNDONE-PUTBACK',
      })

      // Leg ends normally: charge is waived as LEG_ENDED with 1 PARTNER_SPLIT_CHARGE_VOIDED event.
      await runAsAdmin(admin.id, () => deliveryEventService.processDeliveryEvent(endEvent(leg.id, 'CANCELED')))
      expect((await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })).waivedCause).toBe(
        EnumChargeWaivedCause.LEG_ENDED
      )
      expect(await voidEventsOf(leg.id)).toHaveLength(1)

      // Admin puts the charge back on purpose via real ChargeCorrectionService.putBack.
      await runAsAdmin(admin.id, () => chargeCorrectionService.putBack(charge.id, 'Restaurant agreed to pay', admin))
      expect((await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })).waivedAt).toBeNull()

      // Both jobs run multiple times: the charge must stay counting and no second void event may be recorded.
      await sweepService.sweep(later(5 * MINUTE_MS))
      await sweepService.sweep(later(10 * MINUTE_MS))
      await sweepService.checkOwedPay(later(2 * DAY_MS))
      await sweepService.checkOwedPay(later(3 * DAY_MS))

      const kept = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(kept.waivedAt).toBeNull()
      expect(kept.waivedCause).toBeNull()
      expect(kept.billId).toBeNull()
      expect(kept.amount).toBe(450)
      expect(await voidEventsOf(leg.id)).toHaveLength(1)
    })

    it('a never-billed split charge waived and put back before the leg ended (whose first try failed) is never taken by either job', async () => {
      const services = buildServices()
      const { prisma, chargeCorrectionService, sweepService } = services
      const admin = await addAdminUser()
      const { leg, charge } = await seedSplitLeg({ amount: 440 })

      await runAsAdmin(admin.id, () => chargeCorrectionService.waive(charge.id, 'Mistake', admin))
      await runAsAdmin(admin.id, () => chargeCorrectionService.putBack(charge.id, 'Put back on purpose', admin))

      await endWithFailedTakeBack(services, leg.id, 'FAILED')

      await sweepService.sweep(later(5 * MINUTE_MS))
      await sweepService.checkOwedPay(later(2 * DAY_MS))

      const kept = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(kept.waivedAt).toBeNull()
      expect(kept.amount).toBe(440)
      expect(await voidEventsOf(leg.id)).toHaveLength(0)
    })

    it('putting back ANOTHER charge on the same delivery does NOT protect the split charge', async () => {
      const services = buildServices()
      const { prisma, chargeCorrectionService, sweepService } = services
      const admin = await addAdminUser()
      const { leg, splitCharge, removalCharge } = await seedRow417Leg(services, admin.id, { amount: 420 })

      // Admin waives and puts back the REMOVAL charge on the same delivery (its event names removalCharge.id).
      await runAsAdmin(admin.id, () => chargeCorrectionService.waive(removalCharge.id, 'Waive removal', admin))
      await runAsAdmin(admin.id, () => chargeCorrectionService.putBack(removalCharge.id, 'Put back removal', admin))

      // Confirm the PARTNER_CHARGE_PUT_BACK event exists on this delivery, naming the other charge.
      const putBackEvents = await prisma.deliveryEvent.findMany({
        where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK },
      })
      expect(putBackEvents).toHaveLength(1)
      expect(putBackEvents[0]!.messageParams).toMatchObject({ chargeId: removalCharge.id })

      await endWithFailedTakeBack(services, leg.id, 'CANCELED')

      await sweepService.sweep(later(5 * MINUTE_MS))

      // The split charge MUST be taken back; the put-back removal charge stays counting.
      expect(await prisma.partnerCharge.findUnique({ where: { id: splitCharge.id } })).toBeNull()
      expect((await prisma.partnerCharge.findUniqueOrThrow({ where: { id: removalCharge.id } })).waivedAt).toBeNull()
      expect(await voidEventsOf(leg.id)).toHaveLength(1)
    })

    it('holds a row lock on the split charge across the put-back check and the take-back so a concurrent admin cannot slip in between and be overridden', async () => {
      const services = buildServices()
      const { prisma, partnerChargeRepository, partnerBillingRepository, chargeCorrectionService, sweepService } =
        services
      const admin = await addAdminUser()
      const { partner, leg, charge } = await seedSplitLeg({ amount: 470 })
      await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: charge.id,
        adminId: admin.id,
        reference: 'UNDONE-LOCK',
      })

      await endWithFailedTakeBack(services, leg.id, 'CANCELED')

      // Pause the sweep inside its transaction right AFTER lockSplitLegChargeAndCheckLeaveAlone and right BEFORE
      // deleteUnbilledSplitLegCharge, so we can test whether Postgres holds the row lock across both steps.
      const reachedTakeBack = deferred()
      const allowTakeBack = deferred()
      const realDelete = partnerChargeRepository.deleteUnbilledSplitLegCharge.bind(partnerChargeRepository)
      jest
        .spyOn(partnerChargeRepository, 'deleteUnbilledSplitLegCharge')
        .mockImplementationOnce(async (legDeliveryId, tx) => {
          reachedTakeBack.resolve()
          await allowTakeBack.promise
          return realDelete(legDeliveryId, tx)
        })

      const sweepPromise = sweepService.sweep(later(5 * MINUTE_MS))
      await reachedTakeBack.promise

      // While the sweep is paused inside its transaction, an admin tries to waive and immediately put back the charge.
      // With the row lock held by the sweep, the admin's waive must block in Postgres until the sweep commits.
      // Without the row lock, the admin's waive + putBack would commit immediately and then be overridden by the sweep.
      let adminFinished = false
      const adminPromise = runAsAdmin(admin.id, async () => {
        await chargeCorrectionService.waive(charge.id, 'Admin waive', admin)
        await chargeCorrectionService.putBack(charge.id, 'Admin put back', admin)
      }).finally(() => {
        adminFinished = true
      })

      try {
        await waitForLockWaiter(prisma, () => adminFinished)
      } finally {
        allowTakeBack.resolve()
        await sweepPromise
      }

      // After the sweep commits its LEG_ENDED waiver, the blocked admin waive unblocks and sees it is already waived.
      let adminError: unknown
      try {
        await adminPromise
      } catch (err) {
        adminError = err
      }
      expect(adminError).toBeInstanceOf(ConflictException)
      expect((adminError as ConflictException).getResponse()).toMatchObject({ code: 'CHARGE_ALREADY_WAIVED' })

      const finalCharge = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(finalCharge.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
      expect(await voidEventsOf(leg.id)).toHaveLength(1)
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK },
        })
      ).toBe(0)
    })
  })

  describe('Clause (d): charges left alone — row unchanged and no PARTNER_SPLIT_CHARGE_VOIDED event', () => {
    it('leaves a charge on an open bill alone (not listed by the query, row unchanged, no warning, no event)', async () => {
      const services = buildServices()
      const { prisma, partnerChargeRepository, partnerBillingRepository, deliveryEventService, sweepService } = services
      const admin = await addAdminUser()
      const { partner, leg, charge } = await seedSplitLeg({ amount: 420 })
      const openBill = await partnerBillingRepository.createBillIfAllUnbilled({
        partnerId: partner.id,
        month: '2026-12',
        reference: 'OPEN-BILL-422',
        chargeIds: [charge.id],
        billedByUserId: admin.id,
        billedByLabel: 'Eleni',
      })
      expect(openBill).not.toBeNull()

      await runAsAdmin(admin.id, () => deliveryEventService.processDeliveryEvent(endEvent(leg.id, 'CANCELED')))
      warnLogSpy.mockClear()

      const retrySpy = jest.spyOn(deliveryEventService, 'retrySplitChargeTakeBack')
      const since = new Date(Date.now() - DAY_MS)
      const before = later(5 * MINUTE_MS)
      expect(await partnerChargeRepository.findEndedSplitLegsStillCharged(since, before)).toEqual([])

      await sweepService.sweep(later(5 * MINUTE_MS))
      await sweepService.checkOwedPay(later(2 * DAY_MS))

      expect(retrySpy).not.toHaveBeenCalled()
      expect(warnLogSpy).not.toHaveBeenCalled()
      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored).toMatchObject({ id: charge.id, billId: openBill!.id, waivedAt: null, waivedCause: null })
      expect(await voidEventsOf(leg.id)).toHaveLength(0)
    })

    it('leaves charges already waived alone (both never-billed and undone-bill admin waivers stay unchanged, not listed, no event)', async () => {
      const services = buildServices()
      const {
        prisma,
        partnerChargeRepository,
        partnerBillingRepository,
        chargeCorrectionService,
        deliveryEventService,
        sweepService,
      } = services
      const admin = await addAdminUser('nikos@coop.gr', 'Nikos')

      // 1. Never-billed split charge already waived by an admin before the leg ended (must NOT be deleted by sweep).
      const { leg: neverBilledLeg, charge: neverBilledCharge } = await seedSplitLeg({ amount: 410 })
      await runAsAdmin(admin.id, () => chargeCorrectionService.waive(neverBilledCharge.id, 'Goodwill', admin))
      // End the leg directly as DB state so the waived row is present when the sweeps run.
      await prisma.delivery.update({
        where: { id: neverBilledLeg.id },
        data: { status: EnumDeliveryStatus.CANCELED },
      })
      await addEvent(prisma, {
        deliveryId: neverBilledLeg.id,
        type: EnumDeliveryEventType.CANCELED,
        transitionSuccessful: true,
      })

      // 2. Undone-bill split charge already waived by an admin.
      const { partner, leg: undoneBillLeg, charge: undoneBillCharge } = await seedSplitLeg({ amount: 460 })
      await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: undoneBillCharge.id,
        adminId: admin.id,
        reference: 'UNDONE-WAIVED',
      })
      await runAsAdmin(admin.id, () => chargeCorrectionService.waive(undoneBillCharge.id, 'Goodwill 2', admin))
      await runAsAdmin(admin.id, () =>
        deliveryEventService.processDeliveryEvent(endEvent(undoneBillLeg.id, 'FAILED'))
      )

      const beforeNeverBilled = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: neverBilledCharge.id } })
      const beforeUndoneBill = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: undoneBillCharge.id } })

      const retrySpy = jest.spyOn(deliveryEventService, 'retrySplitChargeTakeBack')
      expect(
        await partnerChargeRepository.findEndedSplitLegsStillCharged(new Date(Date.now() - DAY_MS), later(5 * MINUTE_MS))
      ).toEqual([])

      await sweepService.sweep(later(5 * MINUTE_MS))
      await sweepService.checkOwedPay(later(2 * DAY_MS))

      expect(retrySpy).not.toHaveBeenCalled()
      expect(await prisma.partnerCharge.findUniqueOrThrow({ where: { id: neverBilledCharge.id } })).toEqual(
        beforeNeverBilled
      )
      expect(await prisma.partnerCharge.findUniqueOrThrow({ where: { id: undoneBillCharge.id } })).toEqual(
        beforeUndoneBill
      )
      expect(await voidEventsOf(neverBilledLeg.id)).toHaveLength(0)
      expect(await voidEventsOf(undoneBillLeg.id)).toHaveLength(0)
    })

    it.each(['CANCELED', 'FAILED'] as const)(
      'leaves a charge that covers a paid rider (accepted, then %s) alone with no event',
      async (endingStatus) => {
        const services = buildServices()
        const { prisma, deliveryEventService, sweepService } = services
        const rider = await addRider(prisma)
        const { leg, charge } = await seedSplitLeg({
          amount: 420,
          status: EnumDeliveryStatus.ACCEPTED,
        })
        await prisma.delivery.update({ where: { id: leg.id }, data: { courierId: rider.id } })
        await addEvent(prisma, {
          deliveryId: leg.id,
          type: EnumDeliveryEventType.ACCEPTED,
          courierId: rider.id,
          transitionSuccessful: true,
        })

        await deliveryEventService.processDeliveryEvent(endEvent(leg.id, endingStatus))
        const before = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })

        await sweepService.sweep(later(5 * MINUTE_MS))
        await sweepService.checkOwedPay(later(2 * DAY_MS))

        expect(await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })).toEqual(before)
        expect(await voidEventsOf(leg.id)).toHaveLength(0)
      }
    )

    it('leaves charges on legs still under way alone (both normal active legs and a leg with status not CANCELED/FAILED despite an event)', async () => {
      const services = buildServices()
      const { prisma, partnerChargeRepository, sweepService } = services
      const { leg: waitingLeg, charge: waitingCharge } = await seedSplitLeg({
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
      })
      const { leg: pickedUpLeg, charge: pickedUpCharge } = await seedSplitLeg({
        status: EnumDeliveryStatus.PICKED_UP,
      })
      // Also pin the delivery.status condition itself: an active status row that carries a CANCELED event must still be excluded.
      const { leg: activeWithEventLeg, charge: activeWithEventCharge } = await seedSplitLeg({
        status: EnumDeliveryStatus.ASSIGNING_COURIER,
      })
      await addEvent(prisma, {
        deliveryId: activeWithEventLeg.id,
        type: EnumDeliveryEventType.CANCELED,
        transitionSuccessful: true,
      })

      expect(
        await partnerChargeRepository.findEndedSplitLegsStillCharged(new Date(Date.now() - DAY_MS), later(5 * MINUTE_MS))
      ).toEqual([])

      await sweepService.sweep(later(5 * MINUTE_MS))
      await sweepService.checkOwedPay(later(2 * DAY_MS))

      for (const { leg, charge } of [
        { leg: waitingLeg, charge: waitingCharge },
        { leg: pickedUpLeg, charge: pickedUpCharge },
        { leg: activeWithEventLeg, charge: activeWithEventCharge },
      ]) {
        const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
        expect(stored.waivedAt).toBeNull()
        expect(await voidEventsOf(leg.id)).toHaveLength(0)
      }
    })
  })

  describe('Clause (e): several runs at once record exactly one PARTNER_SPLIT_CHARGE_VOIDED event', () => {
    it.each(['deleted', 'undone-bill'] as const)(
      'five concurrent sweep runs on the %s path record exactly one event and no error',
      async (path) => {
        const services = buildServices()
        const { prisma, partnerBillingRepository, sweepService } = services
        const admin = await addAdminUser()
        const { partner, leg, charge } = await seedSplitLeg({ amount: 450 })
        let undoneBillId: string | null = null
        if (path === 'undone-bill') {
          const bill = await billAndUndo(partnerBillingRepository, {
            partnerId: partner.id,
            chargeId: charge.id,
            adminId: admin.id,
            reference: 'UNDONE-CONCURRENT',
          })
          undoneBillId = bill.id
        }

        await endWithFailedTakeBack(services, leg.id, 'CANCELED')

        const runAt = later(5 * MINUTE_MS)
        await Promise.all([
          sweepService.sweep(runAt),
          sweepService.sweep(runAt),
          sweepService.sweep(runAt),
          sweepService.sweep(runAt),
          sweepService.sweep(runAt),
        ])

        if (path === 'deleted') {
          expect(await prisma.partnerCharge.findUnique({ where: { id: charge.id } })).toBeNull()
        } else {
          const waived = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
          expect(waived.waivedAt).not.toBeNull()
          expect(waived.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
          expect(
            await prisma.partnerBillLine.count({ where: { billId: undoneBillId!, chargeId: charge.id } })
          ).toBe(1)
        }
        expect(await voidEventsOf(leg.id)).toHaveLength(1)
        expect(errorLogSpy).not.toHaveBeenCalled()
      }
    )
  })

  describe('Clause (f): timing boundaries for the minute job (1 min to 1 day) and hourly job (1 day to 30 days)', () => {
    const FIXED_NOW = new Date('2026-12-26T12:00:00.000Z')

    it('minute job takes back legs ended between 1 day ago and 1 minute ago, and leaves legs seconds ago or older than 1 day alone', async () => {
      const services = buildServices()
      const { prisma, sweepService } = services

      const secondsAgo = await seedSplitLeg({ amount: 401 })
      const justUnderMinute = await seedSplitLeg({ amount: 402 })
      const justOverMinute = await seedSplitLeg({ amount: 403 })
      const justUnderDay = await seedSplitLeg({ amount: 404 })
      const justOverDay = await seedSplitLeg({ amount: 405 })

      await endWithFailedTakeBack(services, secondsAgo.leg.id, 'CANCELED', {
        endedAt: new Date(FIXED_NOW.getTime() - 15 * SECOND_MS),
      })
      await endWithFailedTakeBack(services, justUnderMinute.leg.id, 'CANCELED', {
        endedAt: new Date(FIXED_NOW.getTime() - 59 * SECOND_MS),
      })
      await endWithFailedTakeBack(services, justOverMinute.leg.id, 'CANCELED', {
        endedAt: new Date(FIXED_NOW.getTime() - 61 * SECOND_MS),
      })
      await endWithFailedTakeBack(services, justUnderDay.leg.id, 'FAILED', {
        endedAt: new Date(FIXED_NOW.getTime() - (DAY_MS - MINUTE_MS)),
      })
      await endWithFailedTakeBack(services, justOverDay.leg.id, 'CANCELED', {
        endedAt: new Date(FIXED_NOW.getTime() - (DAY_MS + MINUTE_MS)),
      })

      await sweepService.sweep(FIXED_NOW)

      // Outside upper limit (< 1 minute ago): left to the first try.
      expect(await prisma.partnerCharge.findUnique({ where: { id: secondsAgo.charge.id } })).not.toBeNull()
      expect(await voidEventsOf(secondsAgo.leg.id)).toHaveLength(0)
      expect(await prisma.partnerCharge.findUnique({ where: { id: justUnderMinute.charge.id } })).not.toBeNull()
      expect(await voidEventsOf(justUnderMinute.leg.id)).toHaveLength(0)

      // Inside [1 day ago, 1 minute ago]: taken back.
      expect(await prisma.partnerCharge.findUnique({ where: { id: justOverMinute.charge.id } })).toBeNull()
      expect(await voidEventsOf(justOverMinute.leg.id)).toHaveLength(1)
      expect(await prisma.partnerCharge.findUnique({ where: { id: justUnderDay.charge.id } })).toBeNull()
      expect(await voidEventsOf(justUnderDay.leg.id)).toHaveLength(1)

      // Outside lower limit (> 1 day ago): left to the hourly job.
      expect(await prisma.partnerCharge.findUnique({ where: { id: justOverDay.charge.id } })).not.toBeNull()
      expect(await voidEventsOf(justOverDay.leg.id)).toHaveLength(0)
    })

    it('hourly job takes back legs ended between 30 days ago and 1 day ago, and leaves legs under 1 day or older than 30 days alone', async () => {
      const services = buildServices()
      const { prisma, sweepService } = services

      const secondsAgo = await seedSplitLeg({ amount: 501 })
      const justUnderDay = await seedSplitLeg({ amount: 502 })
      const justOverDay = await seedSplitLeg({ amount: 503 })
      const justUnder30Days = await seedSplitLeg({ amount: 504 })
      const justOver30Days = await seedSplitLeg({ amount: 505 })

      await endWithFailedTakeBack(services, secondsAgo.leg.id, 'CANCELED', {
        endedAt: new Date(FIXED_NOW.getTime() - 15 * SECOND_MS),
      })
      await endWithFailedTakeBack(services, justUnderDay.leg.id, 'CANCELED', {
        endedAt: new Date(FIXED_NOW.getTime() - (DAY_MS - MINUTE_MS)),
      })
      await endWithFailedTakeBack(services, justOverDay.leg.id, 'CANCELED', {
        endedAt: new Date(FIXED_NOW.getTime() - (DAY_MS + MINUTE_MS)),
      })
      await endWithFailedTakeBack(services, justUnder30Days.leg.id, 'FAILED', {
        endedAt: new Date(FIXED_NOW.getTime() - (30 * DAY_MS - MINUTE_MS)),
      })
      await endWithFailedTakeBack(services, justOver30Days.leg.id, 'CANCELED', {
        endedAt: new Date(FIXED_NOW.getTime() - (30 * DAY_MS + MINUTE_MS)),
      })

      await sweepService.checkOwedPay(FIXED_NOW)

      // Outside upper limit (< 1 day ago): left to the minute job / first try.
      expect(await prisma.partnerCharge.findUnique({ where: { id: secondsAgo.charge.id } })).not.toBeNull()
      expect(await voidEventsOf(secondsAgo.leg.id)).toHaveLength(0)
      expect(await prisma.partnerCharge.findUnique({ where: { id: justUnderDay.charge.id } })).not.toBeNull()
      expect(await voidEventsOf(justUnderDay.leg.id)).toHaveLength(0)

      // Inside [30 days ago, 1 day ago]: taken back.
      expect(await prisma.partnerCharge.findUnique({ where: { id: justOverDay.charge.id } })).toBeNull()
      expect(await voidEventsOf(justOverDay.leg.id)).toHaveLength(1)
      expect(await prisma.partnerCharge.findUnique({ where: { id: justUnder30Days.charge.id } })).toBeNull()
      expect(await voidEventsOf(justUnder30Days.leg.id)).toHaveLength(1)

      // Outside lower limit (> 30 days ago): left for an admin to waive by hand.
      expect(await prisma.partnerCharge.findUnique({ where: { id: justOver30Days.charge.id } })).not.toBeNull()
      expect(await voidEventsOf(justOver30Days.leg.id)).toHaveLength(0)
    })
  })

  describe('Clause (g): PARTNER_SPLIT_CHARGE_VOIDED names the admin who ended the leg, or null', () => {
    it.each(['CANCELED', 'FAILED'] as const)(
      'when an admin ended the leg (%s), the retried void event records that adminUserId',
      async (endingStatus) => {
        const services = buildServices()
        const { sweepService } = services
        const admin = await addAdminUser('maria@coop.gr', 'Maria')
        const { leg } = await seedSplitLeg({ amount: 420 })

        await endWithFailedTakeBack(services, leg.id, endingStatus, { adminUserId: admin.id })

        // Sweep runs outside any runAsAdmin wrapper, just like the background job does.
        await sweepService.sweep(later(5 * MINUTE_MS))

        const events = await voidEventsOf(leg.id)
        expect(events).toHaveLength(1)
        expect(events[0]!.adminUserId).toBe(admin.id)
      }
    )

    it('when an admin ended the leg and the hourly check retries it, the void event records that adminUserId', async () => {
      const services = buildServices()
      const { sweepService } = services
      const admin = await addAdminUser('kostas@coop.gr', 'Kostas')
      const { leg } = await seedSplitLeg({ amount: 420 })

      await endWithFailedTakeBack(services, leg.id, 'CANCELED', { adminUserId: admin.id })

      await sweepService.checkOwedPay(later(2 * DAY_MS))

      const events = await voidEventsOf(leg.id)
      expect(events).toHaveLength(1)
      expect(events[0]!.adminUserId).toBe(admin.id)
    })

    it('when no admin ended the leg (partner cancel or system failure), the retried void event has adminUserId null', async () => {
      const services = buildServices()
      const { sweepService } = services
      const { leg: partnerLeg } = await seedSplitLeg({ amount: 420 })
      const { leg: systemLeg } = await seedSplitLeg({ amount: 430 })

      await endWithFailedTakeBack(services, partnerLeg.id, 'CANCELED', { actor: EnumEventActor.PARTNER })
      await endWithFailedTakeBack(services, systemLeg.id, 'FAILED', { actor: EnumEventActor.SYSTEM })

      await sweepService.sweep(later(5 * MINUTE_MS))

      const partnerEvents = await voidEventsOf(partnerLeg.id)
      expect(partnerEvents).toHaveLength(1)
      expect(partnerEvents[0]!.adminUserId).toBeNull()

      const systemEvents = await voidEventsOf(systemLeg.id)
      expect(systemEvents).toHaveLength(1)
      expect(systemEvents[0]!.adminUserId).toBeNull()
    })
  })

  describe('Clause (h): a bill undone after the leg ended causes the job to waive the charge as LEG_ENDED', () => {
    it.each(['CANCELED', 'FAILED'] as const)(
      'charge stays while its bill is open (%s); once the bill is undone, the minute sweep waives it as LEG_ENDED with 1 event',
      async (endingStatus) => {
        const services = buildServices()
        const { prisma, partnerBillingRepository, deliveryEventService, sweepService } = services
        const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
        const { partner, leg, charge } = await seedSplitLeg({ amount: 490 })

        // Put the charge on an open bill before the leg ends.
        const bill = await partnerBillingRepository.createBillIfAllUnbilled({
          partnerId: partner.id,
          month: '2026-12',
          reference: 'BILL-BEFORE-END',
          chargeIds: [charge.id],
          billedByUserId: admin.id,
          billedByLabel: 'Eleni',
        })
        expect(bill).not.toBeNull()

        // Leg ends while the bill is open: first try keeps the charge on the bill with no void event.
        await runAsAdmin(admin.id, () => deliveryEventService.processDeliveryEvent(endEvent(leg.id, endingStatus)))
        expect((await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })).billId).toBe(bill!.id)
        expect(await voidEventsOf(leg.id)).toHaveLength(0)

        // While the bill stays open, the sweep leaves the charge alone.
        await sweepService.sweep(later(5 * MINUTE_MS))
        expect((await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })).billId).toBe(bill!.id)
        expect(await voidEventsOf(leg.id)).toHaveLength(0)

        // Admin undoes the bill after the leg ended.
        const undone = await partnerBillingRepository.undoBill({
          billId: bill!.id,
          undoneByUserId: admin.id,
          undoneByLabel: 'Eleni',
          undoReason: 'Billed by mistake',
        })
        expect(undone).toBe('UNDONE')

        // The next sweep waives the charge as LEG_ENDED and writes one void event naming the admin who ended the leg.
        await sweepService.sweep(later(6 * MINUTE_MS))

        const waived = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
        expect(waived.billId).toBeNull()
        expect(waived.waivedAt).not.toBeNull()
        expect(waived.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
        expect(waived.waivedByUserId).toBeNull()
        expect(waived.waivedByLabel).toBeNull()
        expect(waived.waiveReason).toBeNull()
        expect(await prisma.partnerBillLine.count({ where: { billId: bill!.id, chargeId: charge.id } })).toBe(1)

        const events = await voidEventsOf(leg.id)
        expect(events).toHaveLength(1)
        expect(events[0]).toMatchObject({
          deliveryId: leg.id,
          type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED,
          oldStatus: endingStatus,
          newStatus: endingStatus,
          adminUserId: admin.id,
          messageParams: { amount: 490, currency: 'EUR' },
        })

        // Running again adds no second event.
        await sweepService.sweep(later(7 * MINUTE_MS))
        expect(await voidEventsOf(leg.id)).toHaveLength(1)
      }
    )

    it('when a bill is undone more than a day after the leg ended, the hourly check waives it as LEG_ENDED', async () => {
      const services = buildServices()
      const { prisma, partnerBillingRepository, deliveryEventService, sweepService } = services
      const admin = await addAdminUser()
      const { partner, leg, charge } = await seedSplitLeg({ amount: 520 })

      const bill = await partnerBillingRepository.createBillIfAllUnbilled({
        partnerId: partner.id,
        month: '2026-12',
        reference: 'BILL-LATE-UNDO',
        chargeIds: [charge.id],
        billedByUserId: admin.id,
        billedByLabel: 'Eleni',
      })
      expect(bill).not.toBeNull()

      await runAsAdmin(admin.id, () => deliveryEventService.processDeliveryEvent(endEvent(leg.id, 'CANCELED')))
      await partnerBillingRepository.undoBill({
        billId: bill!.id,
        undoneByUserId: admin.id,
        undoneByLabel: 'Eleni',
        undoReason: 'Late undo',
      })

      await sweepService.checkOwedPay(later(3 * DAY_MS))

      const waived = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(waived.waivedAt).not.toBeNull()
      expect(waived.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
      expect(await voidEventsOf(leg.id)).toHaveLength(1)
    })
  })

  describe('Review fixes & concurrency races (commit 5536f067)', () => {
    it('(1) bill race via createBillIfAllUnbilled: sweep holds FOR UPDATE on a never-billed charge while admin bills it — no deadlock, charge deleted with 1 event, bill answers null and leaves no rows', async () => {
      const services = buildServices()
      const { prisma, partnerChargeRepository, partnerBillingRepository, sweepService } = services
      const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
      const { partner, leg, charge } = await seedSplitLeg({ amount: 420 })

      await endWithFailedTakeBack(services, leg.id, 'CANCELED')

      // Pause the sweep after lockSplitLegChargeAndCheckLeaveAlone holds FOR UPDATE and before deleting the row.
      const reachedDelete = deferred()
      const allowDelete = deferred()
      const realDelete = partnerChargeRepository.deleteUnbilledSplitLegCharge.bind(partnerChargeRepository)
      jest
        .spyOn(partnerChargeRepository, 'deleteUnbilledSplitLegCharge')
        .mockImplementationOnce(async (legDeliveryId, tx) => {
          reachedDelete.resolve()
          await allowDelete.promise
          return realDelete(legDeliveryId, tx)
        })

      const sweepPromise = sweepService.sweep(later(5 * MINUTE_MS))
      await reachedDelete.promise

      // Admin tries to bill the same never-billed charge at the same moment.
      let billFinished = false
      const billPromise = partnerBillingRepository
        .createBillIfAllUnbilled({
          partnerId: partner.id,
          month: athensMonthOf(charge.createdAt),
          reference: 'RACE-BILL-REPO',
          chargeIds: [charge.id],
          billedByUserId: admin.id,
          billedByLabel: 'Eleni',
        })
        .finally(() => {
          billFinished = true
        })

      try {
        await waitForLockWaiter(prisma, () => billFinished)
      } finally {
        allowDelete.resolve()
        await sweepPromise
      }

      const billResult = await billPromise
      expect(billResult).toBeNull()
      expect(errorLogSpy).not.toHaveBeenCalled()
      expect(await prisma.partnerCharge.findUnique({ where: { id: charge.id } })).toBeNull()
      expect(await voidEventsOf(leg.id)).toHaveLength(1)
      expect(await prisma.partnerBill.count()).toBe(0)
      expect(await prisma.partnerBillLine.count()).toBe(0)
    })

    it('(1) bill race via PartnerBillingService.createBill: admin gets 409 Conflict (never 500), charge deleted with 1 event, no bill or line left', async () => {
      const services = buildServices()
      const { prisma, partnerChargeRepository, partnerBillingService, sweepService } = services
      const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
      const { partner, leg, charge } = await seedSplitLeg({ amount: 420 })

      await endWithFailedTakeBack(services, leg.id, 'CANCELED')

      const reachedDelete = deferred()
      const allowDelete = deferred()
      const realDelete = partnerChargeRepository.deleteUnbilledSplitLegCharge.bind(partnerChargeRepository)
      jest
        .spyOn(partnerChargeRepository, 'deleteUnbilledSplitLegCharge')
        .mockImplementationOnce(async (legDeliveryId, tx) => {
          reachedDelete.resolve()
          await allowDelete.promise
          return realDelete(legDeliveryId, tx)
        })

      const sweepPromise = sweepService.sweep(later(5 * MINUTE_MS))
      await reachedDelete.promise

      // PartnerBillingService.createBill reads the charge before the sweep deletes it, then blocks in createBillIfAllUnbilled.
      let billFinished = false
      const billPromise = partnerBillingService
        .createBill(
          {
            partnerId: partner.id,
            month: athensMonthOf(charge.createdAt),
            chargeIds: [charge.id],
            reference: 'RACE-BILL-SVC',
          },
          admin
        )
        .finally(() => {
          billFinished = true
        })

      try {
        await waitForLockWaiter(prisma, () => billFinished)
      } finally {
        allowDelete.resolve()
        await sweepPromise
      }

      let billError: unknown
      try {
        await billPromise
      } catch (err) {
        billError = err
      }

      expect(billError).toBeInstanceOf(PartnerChargesAlreadyBilledException)
      expect(billError).toBeInstanceOf(ConflictException)
      expect((billError as ConflictException).getStatus()).toBe(409)
      expect(errorLogSpy).not.toHaveBeenCalled()
      expect(await prisma.partnerCharge.findUnique({ where: { id: charge.id } })).toBeNull()
      expect(await voidEventsOf(leg.id)).toHaveLength(1)
      expect(await prisma.partnerBill.count()).toBe(0)
      expect(await prisma.partnerBillLine.count()).toBe(0)
    })

    it('(1) bill race in the other direction: bill has written its line but not committed when the job arrives — bill wins, charge stays, no event', async () => {
      const services = buildServices()
      const { prisma, partnerBillingRepository, sweepService } = services
      const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
      const { partner, leg, charge } = await seedSplitLeg({ amount: 420 })

      await endWithFailedTakeBack(services, leg.id, 'CANCELED')

      // Pause createBillIfAllUnbilled right after PartnerBill + PartnerBillLine are inserted (before updateMany/commit).
      const lineWritten = deferred()
      const allowBillToCommit = deferred()
      const realTransaction = prisma.$transaction.bind(prisma)
      jest.spyOn(prisma, '$transaction').mockImplementationOnce(((
        fn: (tx: Prisma.TransactionClient) => Promise<unknown>,
        options?: unknown
      ) =>
        realTransaction(async (tx) => {
          const realCreate = tx.partnerBill.create.bind(tx.partnerBill)
          const wrappedTx = new Proxy(tx, {
            get(target, prop, receiver) {
              if (prop === 'partnerBill') {
                return new Proxy(target.partnerBill, {
                  get(billTarget, billProp, billReceiver) {
                    if (billProp === 'create') {
                      return async (...args: Parameters<typeof realCreate>) => {
                        const created = await realCreate(...args)
                        lineWritten.resolve()
                        await allowBillToCommit.promise
                        return created
                      }
                    }
                    return Reflect.get(billTarget, billProp, billReceiver)
                  },
                })
              }
              return Reflect.get(target, prop, receiver)
            },
          })
          return fn(wrappedTx)
        }, options as never)) as typeof prisma.$transaction)

      const billPromise = partnerBillingRepository.createBillIfAllUnbilled({
        partnerId: partner.id,
        month: athensMonthOf(charge.createdAt),
        reference: 'BILL-FIRST-01',
        chargeIds: [charge.id],
        billedByUserId: admin.id,
        billedByLabel: 'Eleni',
      })
      await lineWritten.promise

      // While the bill has written its line and has not committed yet, the sweep arrives and wants the FOR UPDATE lock.
      let sweepFinished = false
      const sweepPromise = sweepService.sweep(later(5 * MINUTE_MS)).finally(() => {
        sweepFinished = true
      })

      try {
        await waitForLockWaiter(prisma, () => sweepFinished)
      } finally {
        allowBillToCommit.resolve()
      }

      const bill = await billPromise
      await sweepPromise

      expect(bill).not.toBeNull()
      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.billId).toBe(bill!.id)
      expect(stored.waivedAt).toBeNull()
      expect(await voidEventsOf(leg.id)).toHaveLength(0)
      expect(errorLogSpy).not.toHaveBeenCalled()
    })

    it('(2) waive race: admin waives a never-billed charge after the job read its list and before it takes the lock — charge stays with admin details, no void event, can still be put back', async () => {
      const services = buildServices()
      const { prisma, partnerChargeRepository, chargeCorrectionService, sweepService } = services
      const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
      const { leg, charge } = await seedSplitLeg({ amount: 440 })

      await endWithFailedTakeBack(services, leg.id, 'CANCELED')

      // Interleave admin waive right after findEndedSplitLegsStillCharged reads the list and before retry takes the lock.
      const realList = partnerChargeRepository.findEndedSplitLegsStillCharged.bind(partnerChargeRepository)
      jest
        .spyOn(partnerChargeRepository, 'findEndedSplitLegsStillCharged')
        .mockImplementationOnce(async (since, before) => {
          const legs = await realList(since, before)
          expect(legs).toEqual([{ deliveryId: leg.id, status: EnumDeliveryStatus.CANCELED }])
          await runAsAdmin(admin.id, () => chargeCorrectionService.waive(charge.id, 'Goodwill waiver', admin))
          return legs
        })

      await sweepService.sweep(later(5 * MINUTE_MS))

      const kept = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(kept.waivedAt).not.toBeNull()
      expect(kept.waivedCause).toBe(EnumChargeWaivedCause.ADMIN)
      expect(kept.waivedByUserId).toBe(admin.id)
      expect(kept.waivedByLabel).toBe('Eleni (eleni@coop.gr)')
      expect(kept.waiveReason).toBe('Goodwill waiver')
      expect(await voidEventsOf(leg.id)).toHaveLength(0)
      expect(errorLogSpy).not.toHaveBeenCalled()

      // Because the waived row was kept instead of deleted, the admin can still put it back.
      await runAsAdmin(admin.id, () => chargeCorrectionService.putBack(charge.id, 'Put back after waive', admin))
      const afterPutBack = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(afterPutBack.waivedAt).toBeNull()
      expect(afterPutBack.waivedCause).toBeNull()
    })

    it('(3) put back in flight: admin put-back has written but not committed when the job wants the lock — job waits, then honours it (charge counts, no new event)', async () => {
      const services = buildServices()
      const {
        prisma,
        partnerChargeRepository,
        deliveryEventService,
        chargeCorrectionService,
        sweepService,
      } = services
      const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
      const { leg, charge } = await seedSplitLeg({ amount: 450 })

      await endWithFailedTakeBack(services, leg.id, 'CANCELED')

      const putBackWritten = deferred()
      const allowPutBackCommit = deferred()
      let putBackPromise: Promise<unknown> | undefined

      // After the sweep reads its list (while the charge still counts), admin waives and begins putting it back,
      // pausing inside the put-back transaction after both its update and its PARTNER_CHARGE_PUT_BACK insert.
      const realList = partnerChargeRepository.findEndedSplitLegsStillCharged.bind(partnerChargeRepository)
      jest
        .spyOn(partnerChargeRepository, 'findEndedSplitLegsStillCharged')
        .mockImplementationOnce(async (since, before) => {
          const legs = await realList(since, before)
          expect(legs).toEqual([{ deliveryId: leg.id, status: EnumDeliveryStatus.CANCELED }])

          await runAsAdmin(admin.id, () => chargeCorrectionService.waive(charge.id, 'Waive by mistake', admin))

          const realSave = deliveryEventService.saveStatuslessRecordInTransaction.bind(deliveryEventService)
          jest
            .spyOn(deliveryEventService, 'saveStatuslessRecordInTransaction')
            .mockImplementationOnce(async (event, tx) => {
              await realSave(event, tx)
              putBackWritten.resolve()
              await allowPutBackCommit.promise
            })

          putBackPromise = runAsAdmin(admin.id, () =>
            chargeCorrectionService.putBack(charge.id, 'Put back on purpose', admin)
          )
          await putBackWritten.promise
          return legs
        })

      let sweepFinished = false
      const sweepPromise = sweepService.sweep(later(5 * MINUTE_MS)).finally(() => {
        sweepFinished = true
      })

      // Wait until putBack has written, then confirm the sweep blocks on the open row lock before allowing commit.
      await putBackWritten.promise
      try {
        await waitForLockWaiter(prisma, () => sweepFinished)
      } finally {
        allowPutBackCommit.resolve()
      }

      await putBackPromise
      await sweepPromise

      const kept = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(kept.waivedAt).toBeNull()
      expect(kept.waivedCause).toBeNull()
      expect(kept.amount).toBe(450)
      expect(await voidEventsOf(leg.id)).toHaveLength(0)
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK },
        })
      ).toBe(1)
      expect(errorLogSpy).not.toHaveBeenCalled()
    })

    it.each(['deleted', 'undone-bill'] as const)(
      '(4) first try beside the later try on the same leg (%s path, first try holds row lock): records exactly one event',
      async (path) => {
        const services = buildServices()
        const { prisma, partnerBillingRepository, deliveryEventService, sweepService } = services
        const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
        const { partner, leg, charge } = await seedSplitLeg({ amount: 460 })
        let undoneBillId: string | null = null
        if (path === 'undone-bill') {
          const bill = await billAndUndo(partnerBillingRepository, {
            partnerId: partner.id,
            chargeId: charge.id,
            adminId: admin.id,
            reference: 'UNDONE-FIRST-VS-LATER-1',
          })
          undoneBillId = bill.id
        }

        // Pause the first try inside its transaction AFTER deleting/waiving the row (lock held) and BEFORE committing.
        const firstTryWrote = deferred()
        const allowFirstTryCommit = deferred()
        const realSave = deliveryEventService.saveRecordInTransaction.bind(deliveryEventService)
        jest
          .spyOn(deliveryEventService, 'saveRecordInTransaction')
          .mockImplementationOnce(async (event, status, tx) => {
            await realSave(event, status, tx)
            firstTryWrote.resolve()
            await allowFirstTryCommit.promise
          })

        const firstTryPromise = runAsAdmin(admin.id, () =>
          deliveryEventService.processDeliveryEvent(endEvent(leg.id, 'CANCELED'))
        )
        await firstTryWrote.promise

        // Later try runs while the first try is still uncommitted: it waits on the row lock, then sees the work done.
        let laterTryFinished = false
        const laterTryPromise = sweepService.sweep(later(5 * MINUTE_MS)).finally(() => {
          laterTryFinished = true
        })

        try {
          await waitForLockWaiter(prisma, () => laterTryFinished)
        } finally {
          allowFirstTryCommit.resolve()
        }

        await firstTryPromise
        await laterTryPromise

        if (path === 'deleted') {
          expect(await prisma.partnerCharge.findUnique({ where: { id: charge.id } })).toBeNull()
        } else {
          const waived = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
          expect(waived.waivedAt).not.toBeNull()
          expect(waived.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
          expect(
            await prisma.partnerBillLine.count({ where: { billId: undoneBillId!, chargeId: charge.id } })
          ).toBe(1)
        }
        expect(await voidEventsOf(leg.id)).toHaveLength(1)
        expect(errorLogSpy).not.toHaveBeenCalled()
      }
    )

    it.each(['deleted', 'undone-bill'] as const)(
      '(4) first try beside the later try on the same leg (%s path, later try commits while first try is inside its transaction): records exactly one event',
      async (path) => {
        const services = buildServices()
        const { prisma, partnerChargeRepository, partnerBillingRepository, deliveryEventService, sweepService } =
          services
        const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
        const { partner, leg, charge } = await seedSplitLeg({ amount: 470 })
        let undoneBillId: string | null = null
        if (path === 'undone-bill') {
          const bill = await billAndUndo(partnerBillingRepository, {
            partnerId: partner.id,
            chargeId: charge.id,
            adminId: admin.id,
            reference: 'UNDONE-FIRST-VS-LATER-2',
          })
          undoneBillId = bill.id
        }

        // Pause the first try right BEFORE it runs deleteUnbilledSplitLegCharge, let the later try complete first,
        // then let the first try continue.
        const firstTryEntered = deferred()
        const allowFirstTryContinue = deferred()
        const realDelete = partnerChargeRepository.deleteUnbilledSplitLegCharge.bind(partnerChargeRepository)
        jest
          .spyOn(partnerChargeRepository, 'deleteUnbilledSplitLegCharge')
          .mockImplementationOnce(async (legDeliveryId, tx) => {
            firstTryEntered.resolve()
            await allowFirstTryContinue.promise
            return realDelete(legDeliveryId, tx)
          })

        const firstTryPromise = runAsAdmin(admin.id, () =>
          deliveryEventService.processDeliveryEvent(endEvent(leg.id, 'CANCELED'))
        )
        await firstTryEntered.promise

        await sweepService.sweep(later(5 * MINUTE_MS))
        allowFirstTryContinue.resolve()
        await firstTryPromise

        if (path === 'deleted') {
          expect(await prisma.partnerCharge.findUnique({ where: { id: charge.id } })).toBeNull()
        } else {
          const waived = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
          expect(waived.waivedAt).not.toBeNull()
          expect(waived.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
          expect(
            await prisma.partnerBillLine.count({ where: { billId: undoneBillId!, chargeId: charge.id } })
          ).toBe(1)
        }
        expect(await voidEventsOf(leg.id)).toHaveLength(1)
        expect(errorLogSpy).not.toHaveBeenCalled()
      }
    )

    it('(5) the list ignores non-split charges (CANCELLATION and REMOVAL on ended orders that no split made): rows unchanged, no event', async () => {
      const services = buildServices()
      const { prisma, partnerChargeRepository, sweepService } = services
      const partner = await addRestaurant(prisma, { name: 'Non-Split Bistro' })
      const rider = await addRider(prisma)

      // 1. Ordinary ended order with a CANCELLATION charge (splitLegOf is null).
      const canceledOrder = await addDelivery(prisma, {
        partnerId: partner.id,
        status: EnumDeliveryStatus.CANCELED,
      })
      await addEvent(prisma, {
        deliveryId: canceledOrder.id,
        type: EnumDeliveryEventType.CANCELED,
        transitionSuccessful: true,
      })
      const cancellationCharge = await prisma.partnerCharge.create({
        data: {
          partnerId: partner.id,
          deliveryId: canceledOrder.id,
          cancellationOf: canceledOrder.id,
          amount: 350,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.CANCELLATION,
        },
      })

      // 2. Ordinary ended order with a REMOVAL charge (splitLegOf is null).
      const failedOrder = await addDelivery(prisma, {
        partnerId: partner.id,
        status: EnumDeliveryStatus.FAILED,
      })
      await addEvent(prisma, {
        deliveryId: failedOrder.id,
        type: EnumDeliveryEventType.FAILED,
        transitionSuccessful: true,
      })
      const reason = await prisma.removalReason.create({
        data: {
          label: 'Long kitchen wait',
          paidToRider: true,
          chargedToRestaurant: true,
          needsNote: false,
          position: 98,
        },
      })
      const removalReq = await addRemovalRequest(prisma, {
        deliveryId: failedOrder.id,
        courierId: rider.id,
        reasonId: reason.id,
        label: reason.label,
        paidToRider: true,
        chargedToRestaurant: true,
      })
      const removalCharge = await prisma.partnerCharge.create({
        data: {
          partnerId: partner.id,
          deliveryId: failedOrder.id,
          removalOf: removalReq.id,
          amount: 380,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.REMOVAL,
        },
      })

      const beforeCancel = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: cancellationCharge.id } })
      const beforeRemoval = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: removalCharge.id } })

      expect(
        await partnerChargeRepository.findEndedSplitLegsStillCharged(new Date(Date.now() - DAY_MS), later(5 * MINUTE_MS))
      ).toEqual([])

      await sweepService.sweep(later(5 * MINUTE_MS))
      await sweepService.checkOwedPay(later(2 * DAY_MS))

      expect(await prisma.partnerCharge.findUniqueOrThrow({ where: { id: cancellationCharge.id } })).toEqual(
        beforeCancel
      )
      expect(await prisma.partnerCharge.findUniqueOrThrow({ where: { id: removalCharge.id } })).toEqual(beforeRemoval)
      expect(await voidEventsOf(canceledOrder.id)).toHaveLength(0)
      expect(await voidEventsOf(failedOrder.id)).toHaveLength(0)
    })

    it('(5) the list ignores a leg whose only CANCELED or FAILED event inside the window has transitionSuccessful false', async () => {
      const services = buildServices()
      const { prisma, partnerChargeRepository, sweepService } = services
      const FIXED_NOW = new Date('2026-12-26T12:00:00.000Z')

      // Two split legs that ended 40 days ago (outside both the 1-day and 30-day windows), each carrying
      // unsuccessful CANCELED/FAILED events inside both windows.
      const { leg: canceledLeg, charge: canceledCharge } = await seedSplitLeg({
        amount: 410,
        status: EnumDeliveryStatus.CANCELED,
      })
      const { leg: failedLeg, charge: failedCharge } = await seedSplitLeg({
        amount: 420,
        status: EnumDeliveryStatus.FAILED,
      })

      await addEvent(prisma, {
        deliveryId: canceledLeg.id,
        type: EnumDeliveryEventType.CANCELED,
        transitionSuccessful: true,
        createdAt: new Date(FIXED_NOW.getTime() - 40 * DAY_MS),
      })
      await addEvent(prisma, {
        deliveryId: failedLeg.id,
        type: EnumDeliveryEventType.FAILED,
        transitionSuccessful: true,
        createdAt: new Date(FIXED_NOW.getTime() - 40 * DAY_MS),
      })

      // Unsuccessful events inside the minute window (5 min ago) and inside the hourly window (2 days ago).
      for (const offsetMs of [5 * MINUTE_MS, 2 * DAY_MS]) {
        await addEvent(prisma, {
          deliveryId: canceledLeg.id,
          type: EnumDeliveryEventType.CANCELED,
          transitionSuccessful: false,
          createdAt: new Date(FIXED_NOW.getTime() - offsetMs),
        })
        await addEvent(prisma, {
          deliveryId: failedLeg.id,
          type: EnumDeliveryEventType.FAILED,
          transitionSuccessful: false,
          createdAt: new Date(FIXED_NOW.getTime() - offsetMs),
        })
      }

      const beforeCanceled = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: canceledCharge.id } })
      const beforeFailed = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: failedCharge.id } })

      expect(
        await partnerChargeRepository.findEndedSplitLegsStillCharged(
          new Date(FIXED_NOW.getTime() - DAY_MS),
          new Date(FIXED_NOW.getTime() - MINUTE_MS)
        )
      ).toEqual([])
      expect(
        await partnerChargeRepository.findEndedSplitLegsStillCharged(
          new Date(FIXED_NOW.getTime() - 30 * DAY_MS),
          new Date(FIXED_NOW.getTime() - DAY_MS)
        )
      ).toEqual([])

      await sweepService.sweep(FIXED_NOW)
      await sweepService.checkOwedPay(FIXED_NOW)

      expect(await prisma.partnerCharge.findUniqueOrThrow({ where: { id: canceledCharge.id } })).toEqual(beforeCanceled)
      expect(await prisma.partnerCharge.findUniqueOrThrow({ where: { id: failedCharge.id } })).toEqual(beforeFailed)
      expect(await voidEventsOf(canceledLeg.id)).toHaveLength(0)
      expect(await voidEventsOf(failedLeg.id)).toHaveLength(0)
    })

    it('(6) paid rider who no longer holds the leg (accepted, removed with no charge to restaurant so courierId is null, then cancelled while waiting): split charge stays, no event', async () => {
      const services = buildServices()
      const { prisma, removalRequestService, deliveryEventService, sweepService } = services
      const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
      await seedRemovalSettings(prisma)
      const rider = await addRider(prisma)

      const { leg, charge } = await seedSplitLeg({
        amount: 430,
        status: EnumDeliveryStatus.DISPATCHED,
      })
      await prisma.delivery.update({ where: { id: leg.id }, data: { courierId: rider.id } })
      await addEvent(prisma, {
        deliveryId: leg.id,
        type: EnumDeliveryEventType.ACCEPTED,
        courierId: rider.id,
        transitionSuccessful: true,
        occurredAt: minutesAgo(10),
        createdAt: minutesAgo(10),
      })

      // Rider is taken off before pickup for a co-op/rider reason: rider is paid, restaurant is NOT charged.
      const reason = await prisma.removalReason.create({
        data: {
          label: 'Moped breakdown',
          paidToRider: true,
          chargedToRestaurant: false,
          needsNote: false,
          position: 97,
        },
      })
      const removalReq = await addRemovalRequest(prisma, {
        deliveryId: leg.id,
        courierId: rider.id,
        reasonId: reason.id,
        label: reason.label,
        paidToRider: true,
        chargedToRestaurant: false,
      })
      await removalRequestService.approve(removalReq.id, admin.id, false)

      const waitingLeg = await prisma.delivery.findUniqueOrThrow({ where: { id: leg.id } })
      expect(waitingLeg.status).toBe(EnumDeliveryStatus.ASSIGNING_COURIER)
      expect(waitingLeg.courierId).toBeNull()

      // Leg is now cancelled while waiting with courierId null.
      await runAsAdmin(admin.id, () => deliveryEventService.processDeliveryEvent(endEvent(leg.id, 'CANCELED')))
      const beforeSweeps = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })

      await sweepService.sweep(later(5 * MINUTE_MS))
      await sweepService.checkOwedPay(later(2 * DAY_MS))

      expect(await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })).toEqual(beforeSweeps)
      expect(await voidEventsOf(leg.id)).toHaveLength(0)
    })

    it('(7) a bill that breaks a DIFFERENT foreign key (unknown partnerId) still throws instead of returning null', async () => {
      const services = buildServices()
      const { prisma, partnerBillingRepository } = services
      const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
      const { charge } = await seedSplitLeg({ amount: 420 })

      await expect(
        partnerBillingRepository.createBillIfAllUnbilled({
          partnerId: 'non-existent-partner-id',
          month: athensMonthOf(charge.createdAt),
          reference: 'BAD-PARTNER-FK',
          chargeIds: [charge.id],
          billedByUserId: admin.id,
          billedByLabel: 'Eleni',
        })
      ).rejects.toMatchObject({
        code: 'P2003',
        meta: { field_name: expect.stringContaining('PartnerBill_partnerId_fkey') },
      })

      expect(await prisma.partnerBill.count()).toBe(0)
      expect(await prisma.partnerBillLine.count()).toBe(0)
      expect((await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })).billId).toBeNull()
    })
  })
})
