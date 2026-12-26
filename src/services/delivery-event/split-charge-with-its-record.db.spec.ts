import { Logger } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import {
  EnumCancelledBy,
  EnumChargeWaivedCause,
  EnumDeliveryEventSource,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumEventActor,
  EnumPartnerChargeReason,
  PrismaClient,
} from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
import { ConfigRepository } from 'src/persistence/repositories/config.repository'
import { CourierCompensationRepository } from 'src/persistence/repositories/courier-compensation.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { DeliveryRepository } from 'src/persistence/repositories/delivery.repository'
import { DispatchStopRepository } from 'src/persistence/repositories/dispatch-stop.repository'
import { PartnerBillingRepository } from 'src/persistence/repositories/partner-billing.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { RemovalRequestRepository } from 'src/persistence/repositories/removal-request.repository'
import { SettingChangeRepository } from 'src/persistence/repositories/setting-change.repository'
import { freshDatabase } from 'src/persistence/test-database.spec'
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
import { PartnerBillingService } from 'src/services/partner-billing/partner-billing.service'
import { RemovalRequestService } from 'src/services/removal-request/removal-request.service'
import { ConfigKey } from 'src/shared-types'
import { DeliveryEventService } from './delivery-event.service'

// Stand-in for outward-only side effects (sockets, pushes, webhooks, queues, Redis).
// Every method resolves to undefined so only the real Postgres writes run.
function silent<T>(): T {
  const made: Record<string | symbol, jest.Mock | undefined> = {}
  return new Proxy(made, {
    get: (target, name) => (name === 'then' ? undefined : (target[name] ??= jest.fn().mockResolvedValue(undefined))),
  }) as unknown as T
}

// Scope row 421 on a real Postgres:
// Taking back a split leg's charge (deleting a never-billed one, or waiving an undone-bill one as LEG_ENDED)
// and saving its PARTNER_SPLIT_CHARGE_VOIDED event happen in ONE database transaction, so both land or neither does.
// Failure is simulated at the database level with a Postgres trigger that refuses ONLY PARTNER_SPLIT_CHARGE_VOIDED rows.
describe('Row 421 on real Postgres: a split charge and its PARTNER_SPLIT_CHARGE_VOIDED record are taken back together', () => {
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
      undefined,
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

    return {
      prisma,
      partnerBillingRepository,
      deliveryEventService,
      chargeCorrectionService,
      removalRequestService,
    }
  }

  // Installs a Postgres BEFORE INSERT trigger on DeliveryEvent that refuses only PARTNER_SPLIT_CHARGE_VOIDED,
  // so CANCELED/FAILED events save normally while the voided event fails inside Postgres and tests real rollback.
  async function withRefusedVoidEventTrigger<T>(prisma: PrismaClient, work: () => Promise<T>): Promise<T> {
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION refuse_split_charge_voided_event() RETURNS trigger AS $$
      BEGIN
        IF NEW."type" = 'PARTNER_SPLIT_CHARGE_VOIDED' THEN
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

  async function seedUnacceptedSplitLeg(options?: {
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

  const endEvent = (deliveryId: string, endingStatus: 'CANCELED' | 'FAILED') =>
    endingStatus === 'CANCELED'
      ? ({
          deliveryId,
          type: EnumDeliveryEventType.CANCELED,
          actor: EnumEventActor.ADMIN,
          source: EnumDeliveryEventSource.OPENCOURIER,
          cancelledBy: EnumCancelledBy.COOP,
        } as const)
      : ({
          deliveryId,
          type: EnumDeliveryEventType.FAILED,
          actor: EnumEventActor.ADMIN,
          source: EnumDeliveryEventSource.OPENCOURIER,
        } as const)

  describe('Clauses (a), (b), (c), (e): never-billed SPLIT_LEG charge (delete path)', () => {
    it.each(['CANCELED', 'FAILED'] as const)(
      'when %s and Postgres refuses PARTNER_SPLIT_CHARGE_VOIDED: delete rolls back so charge stays counting, failure is logged, leg still ends; once trigger is dropped, another leg deletes with 1 event',
      async (endingStatus) => {
        const { prisma, deliveryEventService } = buildServices()
        const { leg: blockedLeg, charge: blockedCharge } = await seedUnacceptedSplitLeg({
          amount: 420,
          currencyCode: 'EUR',
        })
        const { leg: normalLeg, charge: normalCharge } = await seedUnacceptedSplitLeg({
          amount: 510,
          currencyCode: 'EUR',
        })

        // 1. Refuse only PARTNER_SPLIT_CHARGE_VOIDED in Postgres: the delete must roll back.
        await withRefusedVoidEventTrigger(prisma, async () => {
          await deliveryEventService.processDeliveryEvent(endEvent(blockedLeg.id, endingStatus))
        })

        // The leg itself still ended: status and CANCELED/FAILED event are saved.
        const endedLeg = await prisma.delivery.findUniqueOrThrow({ where: { id: blockedLeg.id } })
        expect(endedLeg.status).toBe(endingStatus)
        const endingEvents = await prisma.deliveryEvent.findMany({
          where: {
            deliveryId: blockedLeg.id,
            type: endingStatus === 'CANCELED' ? EnumDeliveryEventType.CANCELED : EnumDeliveryEventType.FAILED,
            transitionSuccessful: true,
          },
        })
        expect(endingEvents).toHaveLength(1)

        // The charge row is still there and still counting (exact same id, amount, currency, null waiver fields).
        const keptCharge = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: blockedCharge.id } })
        expect(keptCharge).toMatchObject({
          id: blockedCharge.id,
          partnerId: blockedCharge.partnerId,
          deliveryId: blockedLeg.id,
          splitLegOf: blockedLeg.id,
          amount: 420,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.SPLIT_LEG,
          billId: null,
          waivedAt: null,
          waivedCause: null,
          waivedByUserId: null,
          waivedByLabel: null,
          waiveReason: null,
        })

        // No PARTNER_SPLIT_CHARGE_VOIDED event exists.
        expect(
          await prisma.deliveryEvent.count({
            where: { deliveryId: blockedLeg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
          })
        ).toBe(0)

        // Failure was logged by DeliveryEventService.
        const errorLines = errorLogSpy.mock.calls.map((call) => String(call[0]))
        expect(
          errorLines.some((line) => line.includes(`Could not take back the split charge of delivery ${blockedLeg.id}`))
        ).toBe(true)

        // 2. Opposite direction: with the trigger dropped, an ordinary ending deletes the charge with 1 event.
        errorLogSpy.mockClear()
        await deliveryEventService.processDeliveryEvent(endEvent(normalLeg.id, endingStatus))

        expect(await prisma.partnerCharge.findUnique({ where: { id: normalCharge.id } })).toBeNull()
        const voidEvents = await prisma.deliveryEvent.findMany({
          where: { deliveryId: normalLeg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
        })
        expect(voidEvents).toHaveLength(1)
        expect(voidEvents[0]).toMatchObject({
          deliveryId: normalLeg.id,
          type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED,
          actor: EnumEventActor.SYSTEM,
          eventSource: EnumDeliveryEventSource.OPENCOURIER,
          oldStatus: endingStatus,
          newStatus: endingStatus,
          transitionSuccessful: true,
          messageCode: 'SPLIT_LEG_CHARGE_VOIDED',
          messageParams: { amount: 510, currency: 'EUR' },
        })
        expect(errorLogSpy).not.toHaveBeenCalled()
      }
    )
  })

  describe('Clauses (a), (b), (c), (e): SPLIT_LEG charge named by an undone bill (waive LEG_ENDED path)', () => {
    it.each(['CANCELED', 'FAILED'] as const)(
      'when %s and Postgres refuses PARTNER_SPLIT_CHARGE_VOIDED: LEG_ENDED waive rolls back so charge stays counting and undone bill line stays, failure is logged, leg still ends; once trigger is dropped, another leg waives as LEG_ENDED with 1 event',
      async (endingStatus) => {
        const { prisma, partnerBillingRepository, deliveryEventService } = buildServices()
        const admin = await addAdminUser()

        const {
          partner: partnerA,
          leg: blockedLeg,
          charge: blockedCharge,
        } = await seedUnacceptedSplitLeg({
          amount: 460,
          currencyCode: 'EUR',
        })
        const undoneBillA = await billAndUndo(partnerBillingRepository, {
          partnerId: partnerA.id,
          chargeId: blockedCharge.id,
          adminId: admin.id,
          reference: 'UNDONE-A',
        })

        const {
          partner: partnerB,
          leg: normalLeg,
          charge: normalCharge,
        } = await seedUnacceptedSplitLeg({
          amount: 490,
          currencyCode: 'EUR',
        })
        const undoneBillB = await billAndUndo(partnerBillingRepository, {
          partnerId: partnerB.id,
          chargeId: normalCharge.id,
          adminId: admin.id,
          reference: 'UNDONE-B',
        })

        // 1. Refuse only PARTNER_SPLIT_CHARGE_VOIDED in Postgres: the LEG_ENDED waiver must roll back.
        await withRefusedVoidEventTrigger(prisma, async () => {
          await deliveryEventService.processDeliveryEvent(endEvent(blockedLeg.id, endingStatus))
        })

        // The leg itself still ended: status and CANCELED/FAILED event are saved.
        const endedLeg = await prisma.delivery.findUniqueOrThrow({ where: { id: blockedLeg.id } })
        expect(endedLeg.status).toBe(endingStatus)
        expect(
          await prisma.deliveryEvent.count({
            where: {
              deliveryId: blockedLeg.id,
              type: endingStatus === 'CANCELED' ? EnumDeliveryEventType.CANCELED : EnumDeliveryEventType.FAILED,
              transitionSuccessful: true,
            },
          })
        ).toBe(1)

        // The charge row stays counting (waivedAt and waivedCause null), same id/amount, and the undone bill line stays.
        const keptCharge = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: blockedCharge.id } })
        expect(keptCharge).toMatchObject({
          id: blockedCharge.id,
          partnerId: partnerA.id,
          deliveryId: blockedLeg.id,
          splitLegOf: blockedLeg.id,
          amount: 460,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.SPLIT_LEG,
          billId: null,
          waivedAt: null,
          waivedCause: null,
          waivedByUserId: null,
          waivedByLabel: null,
          waiveReason: null,
        })
        expect(
          await prisma.partnerBillLine.count({ where: { billId: undoneBillA.id, chargeId: blockedCharge.id } })
        ).toBe(1)

        // No PARTNER_SPLIT_CHARGE_VOIDED event exists.
        expect(
          await prisma.deliveryEvent.count({
            where: { deliveryId: blockedLeg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
          })
        ).toBe(0)

        // Failure was logged.
        const errorLines = errorLogSpy.mock.calls.map((call) => String(call[0]))
        expect(
          errorLines.some((line) => line.includes(`Could not take back the split charge of delivery ${blockedLeg.id}`))
        ).toBe(true)

        // 2. Opposite direction: with the trigger dropped, another undone-bill leg waives as LEG_ENDED with 1 event.
        errorLogSpy.mockClear()
        await deliveryEventService.processDeliveryEvent(endEvent(normalLeg.id, endingStatus))

        const waivedCharge = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: normalCharge.id } })
        expect(waivedCharge.waivedAt).not.toBeNull()
        expect(waivedCharge.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
        expect(waivedCharge.waivedByUserId).toBeNull()
        expect(waivedCharge.waivedByLabel).toBeNull()
        expect(waivedCharge.waiveReason).toBeNull()
        expect(
          await prisma.partnerBillLine.count({ where: { billId: undoneBillB.id, chargeId: normalCharge.id } })
        ).toBe(1)

        const voidEvents = await prisma.deliveryEvent.findMany({
          where: { deliveryId: normalLeg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
        })
        expect(voidEvents).toHaveLength(1)
        expect(voidEvents[0]).toMatchObject({
          deliveryId: normalLeg.id,
          type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED,
          actor: EnumEventActor.SYSTEM,
          eventSource: EnumDeliveryEventSource.OPENCOURIER,
          oldStatus: endingStatus,
          newStatus: endingStatus,
          transitionSuccessful: true,
          messageCode: 'SPLIT_LEG_CHARGE_VOIDED',
          messageParams: { amount: 490, currency: 'EUR' },
        })
        expect(errorLogSpy).not.toHaveBeenCalled()
      }
    )
  })

  describe('Clauses (a), (b), (c), (e): Row 417 path (accepted, removed before pickup for a charged reason, then cancelled while waiting)', () => {
    it('when Postgres refuses PARTNER_SPLIT_CHARGE_VOIDED on the Row 417 path: rolls back the split charge take-back while keeping the leg cancelled and the removal charge intact', async () => {
      const { prisma, deliveryEventService, removalRequestService } = buildServices()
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
      const admin = await addAdminUser()
      const rider = await addRider(prisma)
      const { leg, charge: splitCharge } = await seedUnacceptedSplitLeg({
        amount: 420,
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
      const req = await addRemovalRequest(prisma, {
        deliveryId: leg.id,
        courierId: rider.id,
        reasonId: reason.id,
        label: reason.label,
        paidToRider: true,
        chargedToRestaurant: true,
      })
      await removalRequestService.approve(req.id, admin.id, false)

      await withRefusedVoidEventTrigger(prisma, async () => {
        await deliveryEventService.processDeliveryEvent(endEvent(leg.id, 'CANCELED'))
      })

      // Leg ended, split charge stayed counting (rollback), removal charge stayed intact, no void event, error logged.
      expect((await prisma.delivery.findUniqueOrThrow({ where: { id: leg.id } })).status).toBe(
        EnumDeliveryStatus.CANCELED
      )
      const storedSplitCharge = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: splitCharge.id } })
      expect(storedSplitCharge.waivedAt).toBeNull()
      expect(storedSplitCharge.waivedCause).toBeNull()
      expect(storedSplitCharge.amount).toBe(420)
      expect(await prisma.partnerCharge.findUnique({ where: { removalOf: req.id } })).not.toBeNull()
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
        })
      ).toBe(0)
      expect(
        errorLogSpy.mock.calls
          .map((call) => String(call[0]))
          .some((line) => line.includes(`Could not take back the split charge of delivery ${leg.id}`))
      ).toBe(true)
    })
  })

  describe('Clauses (d), (e): charge on an open bill, and charge already waived, stay as today with no PARTNER_SPLIT_CHARGE_VOIDED event', () => {
    it.each(['CANCELED', 'FAILED'] as const)(
      'open bill (%s): charge stays on the open bill, logs warning, writes no PARTNER_SPLIT_CHARGE_VOIDED event, and logs no error',
      async (endingStatus) => {
        const { prisma, partnerBillingRepository, deliveryEventService } = buildServices()
        const admin = await addAdminUser()
        const { partner, leg, charge } = await seedUnacceptedSplitLeg({ amount: 420 })
        const openBill = await partnerBillingRepository.createBillIfAllUnbilled({
          partnerId: partner.id,
          month: '2026-12',
          reference: 'OPEN-BILL-421',
          chargeIds: [charge.id],
          billedByUserId: admin.id,
          billedByLabel: 'Eleni',
        })
        expect(openBill).not.toBeNull()

        await deliveryEventService.processDeliveryEvent(endEvent(leg.id, endingStatus))

        const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
        expect(stored.billId).toBe(openBill!.id)
        expect(stored.waivedAt).toBeNull()
        expect(stored.waivedCause).toBeNull()
        expect(
          await prisma.deliveryEvent.count({
            where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
          })
        ).toBe(0)
        expect(errorLogSpy).not.toHaveBeenCalled()
        expect(warnLogSpy).toHaveBeenCalledWith(
          expect.stringContaining(`charge ${charge.id} is already billed and stays`)
        )
      }
    )

    it('already waived by an admin (never on a bill): charge is deleted, 0 PARTNER_SPLIT_CHARGE_VOIDED events, no error logged', async () => {
      const { prisma, chargeCorrectionService, deliveryEventService } = buildServices()
      const admin = await addAdminUser()
      const { leg, charge } = await seedUnacceptedSplitLeg({ amount: 420 })

      await runAsAdmin(admin.id, () => chargeCorrectionService.waive(charge.id, 'Already waived by admin', admin))

      await deliveryEventService.processDeliveryEvent(endEvent(leg.id, 'CANCELED'))

      expect(await prisma.partnerCharge.findUnique({ where: { id: charge.id } })).toBeNull()
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
        })
      ).toBe(0)
      expect(errorLogSpy).not.toHaveBeenCalled()
    })

    it('already waived by an admin (named by an undone bill): keeps the admin waiver and undone bill line untouched, 0 PARTNER_SPLIT_CHARGE_VOIDED events, no error logged', async () => {
      const { prisma, partnerBillingRepository, chargeCorrectionService, deliveryEventService } = buildServices()
      const admin = await addAdminUser('nikos@coop.gr', 'Nikos')
      const { partner, leg, charge } = await seedUnacceptedSplitLeg({ amount: 420 })
      const undoneBill = await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: charge.id,
        adminId: admin.id,
      })

      await runAsAdmin(admin.id, () => chargeCorrectionService.waive(charge.id, 'Goodwill waiver', admin))
      const beforeEnd = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })

      await deliveryEventService.processDeliveryEvent(endEvent(leg.id, 'FAILED'))

      const afterEnd = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(afterEnd).toMatchObject({
        id: charge.id,
        waivedAt: beforeEnd.waivedAt,
        waivedCause: EnumChargeWaivedCause.ADMIN,
        waivedByUserId: admin.id,
        waivedByLabel: 'Nikos (nikos@coop.gr)',
        waiveReason: 'Goodwill waiver',
      })
      expect(await prisma.partnerBillLine.count({ where: { billId: undoneBill.id, chargeId: charge.id } })).toBe(1)
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
        })
      ).toBe(0)
      expect(errorLogSpy).not.toHaveBeenCalled()
    })
  })
})
