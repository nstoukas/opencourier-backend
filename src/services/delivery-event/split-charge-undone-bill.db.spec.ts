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
} from '@prisma/types'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { InstanceConfigDomainService } from 'src/domains/config/instance-config.domain.service'
import { PartnerChargesWaivedException } from 'src/errors'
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
import { addDelivery, addEvent, addRestaurant, addRider, addUser, minutesAgo } from 'src/persistence/test-rows.spec'
import { runAsAdmin } from 'src/services/acting-admin/acting-admin'
import { ChargeCorrectionService } from 'src/services/charge-correction/charge-correction.service'
import { DeliveryCalculationService } from 'src/services/delivery-calculation/delivery-calculation.service'
import { PartnerBillingService } from 'src/services/partner-billing/partner-billing.service'
import { DeliveryEventService } from './delivery-event.service'

const DAY_MS = 24 * 60 * 60 * 1000
const THIRTY_DAYS_MS = 30 * DAY_MS

// Stand-in for outward-only side effects (sockets, pushes, webhooks, queues, Redis).
// Every method resolves to undefined so only the real Postgres writes run.
function silent<T>(): T {
  const made: Record<string | symbol, jest.Mock | undefined> = {}
  return new Proxy(made, {
    get: (target, name) => (name === 'then' ? undefined : (target[name] ??= jest.fn().mockResolvedValue(undefined))),
  }) as unknown as T
}

async function expectConflictCode(promise: Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await promise
    fail(`Expected ConflictException(${expectedCode}), but resolved`)
  } catch (err) {
    expect(err).toBeInstanceOf(ConflictException)
    const body = (err as ConflictException).getResponse() as { code?: string }
    expect(body.code).toBe(expectedCode)
  }
}

// Scope row 420 & Spec 0110 (AC-18) on a real Postgres:
// When a split leg ends with no rider to pay and an undone bill still names its SPLIT_LEG charge,
// the charge cannot be deleted because the undone bill's PartnerBillLine points to it. Instead it is
// waived in place with cause LEG_ENDED (no admin id, name or reason), keeping the undone bill's line intact.
describe('Row 420 on real Postgres: split charge from an undone bill is waived as LEG_ENDED', () => {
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

  // Wires real repositories and real services against this test's isolated Postgres database.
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

    return {
      prisma,
      partnerChargeRepository,
      partnerBillingRepository,
      deliveryEventService,
      partnerBillingService,
      chargeCorrectionService,
    }
  }

  async function addAdminUser(email = 'eleni@coop.gr', displayName = 'Eleni') {
    const user = await addUser(database.prisma, { role: ['ADMIN'], email, displayName })
    return { id: user.id, email: user.email, username: user.username, displayName: user.displayName }
  }

  // Creates a split leg waiting for a rider (no ACCEPTED event) together with its SPLIT_LEG charge.
  async function seedUnacceptedSplitLeg(options?: {
    partnerId?: string
    amount?: number
    currencyCode?: string
    createdAt?: Date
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
        ...(options?.createdAt ? { createdAt: options.createdAt } : {}),
      },
    })
    return { partner, leg, charge }
  }

  // Bills a charge and undoes that bill through the real PartnerBillingRepository so Postgres holds the PartnerBillLine.
  async function billAndUndo(
    partnerBillingRepository: PartnerBillingRepository,
    input: { partnerId: string; chargeId: string; adminId: string; month?: string; reference?: string }
  ) {
    const bill = await partnerBillingRepository.createBillIfAllUnbilled({
      partnerId: input.partnerId,
      month: input.month ?? '2026-12',
      reference: input.reference ?? 'BILL-01',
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

  function cancelEvent(deliveryId: string) {
    return {
      deliveryId,
      type: EnumDeliveryEventType.CANCELED,
      actor: EnumEventActor.ADMIN,
      source: EnumDeliveryEventSource.OPENCOURIER,
      cancelledBy: EnumCancelledBy.COOP,
    } as const
  }

  function failEvent(deliveryId: string) {
    return {
      deliveryId,
      type: EnumDeliveryEventType.FAILED,
      actor: EnumEventActor.ADMIN,
      source: EnumDeliveryEventSource.OPENCOURIER,
    } as const
  }

  describe('Clauses 1 & 2: split leg on an undone bill stops counting when the leg ends, while keeping the undone bill line', () => {
    it('when cancelled with no rider ever taking it: waives as LEG_ENDED with no admin fields, writes 1 voided event with the amount, keeps the undone bill line, and a later FAILED emits no second event', async () => {
      const { prisma, partnerBillingRepository, partnerBillingService, deliveryEventService } = buildServices()
      const admin = await addAdminUser()
      const { partner, leg, charge } = await seedUnacceptedSplitLeg({ amount: 420, currencyCode: 'EUR' })
      const undoneBill = await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: charge.id,
        adminId: admin.id,
      })

      const beforeEnd = new Date()
      await deliveryEventService.processDeliveryEvent(cancelEvent(leg.id))
      const afterEnd = new Date()

      // Charge row stays in place, waived by the app as LEG_ENDED with no admin identity or written reason.
      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.billId).toBeNull()
      expect(stored.amount).toBe(420)
      expect(stored.currencyCode).toBe('EUR')
      expect(stored.waivedAt).not.toBeNull()
      expect(stored.waivedAt!.getTime()).toBeGreaterThanOrEqual(beforeEnd.getTime() - 1000)
      expect(stored.waivedAt!.getTime()).toBeLessThanOrEqual(afterEnd.getTime() + 1000)
      expect(stored.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
      expect(stored.waivedByUserId).toBeNull()
      expect(stored.waivedByLabel).toBeNull()
      expect(stored.waiveReason).toBeNull()

      // Exactly one PARTNER_SPLIT_CHARGE_VOIDED event with the charge's amount and currency.
      const voidEvents = await prisma.deliveryEvent.findMany({
        where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
      })
      expect(voidEvents).toHaveLength(1)
      expect(voidEvents[0]).toMatchObject({
        type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED,
        actor: EnumEventActor.SYSTEM,
        eventSource: EnumDeliveryEventSource.OPENCOURIER,
        oldStatus: EnumDeliveryStatus.CANCELED,
        newStatus: EnumDeliveryStatus.CANCELED,
        transitionSuccessful: true,
        messageCode: 'SPLIT_LEG_CHARGE_VOIDED',
        messageParams: { amount: 420, currency: 'EUR' },
      })

      // Clause 2: the undone bill still holds its PartnerBillLine naming that charge and renders it on its statement.
      const billLines = await prisma.partnerBillLine.findMany({ where: { billId: undoneBill.id } })
      expect(billLines).toHaveLength(1)
      expect(billLines[0]!.chargeId).toBe(charge.id)
      const statement = await partnerBillingService.getStatement(undoneBill.id)
      expect(statement.bill.undoneAt).not.toBeNull()
      expect(statement.bill.chargeIds).toEqual([charge.id])
      expect(statement.lines).toHaveLength(1)
      expect(statement.lines[0]).toMatchObject({ id: charge.id, amount: 420, currencyCode: 'EUR' })

      // Transitioning CANCELED -> FAILED afterward leaves the LEG_ENDED waiver untouched and emits no second void event.
      await deliveryEventService.processDeliveryEvent(failEvent(leg.id))
      const storedAfterFail = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(storedAfterFail.waivedAt).toEqual(stored.waivedAt)
      expect(storedAfterFail.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
        })
      ).toBe(1)
    })

    it('when failed with no rider ever taking it: waives as LEG_ENDED with no admin fields, writes 1 voided event with the amount, and keeps the undone bill line', async () => {
      const { prisma, partnerBillingRepository, deliveryEventService } = buildServices()
      const admin = await addAdminUser()
      const { partner, leg, charge } = await seedUnacceptedSplitLeg({ amount: 515, currencyCode: 'EUR' })
      const undoneBill = await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: charge.id,
        adminId: admin.id,
      })

      await deliveryEventService.processDeliveryEvent(failEvent(leg.id))

      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.billId).toBeNull()
      expect(stored.waivedAt).not.toBeNull()
      expect(stored.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
      expect(stored.waivedByUserId).toBeNull()
      expect(stored.waivedByLabel).toBeNull()
      expect(stored.waiveReason).toBeNull()

      const voidEvents = await prisma.deliveryEvent.findMany({
        where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
      })
      expect(voidEvents).toHaveLength(1)
      expect(voidEvents[0]).toMatchObject({
        actor: EnumEventActor.SYSTEM,
        oldStatus: EnumDeliveryStatus.FAILED,
        newStatus: EnumDeliveryStatus.FAILED,
        messageCode: 'SPLIT_LEG_CHARGE_VOIDED',
        messageParams: { amount: 515, currency: 'EUR' },
      })

      // Clause 2: the undone bill still holds its line pointing to the charge.
      const billLines = await prisma.partnerBillLine.findMany({ where: { billId: undoneBill.id } })
      expect(billLines).toEqual([expect.objectContaining({ billId: undoneBill.id, chargeId: charge.id })])
    })

    it('negative case: a split leg that a rider DID accept keeps its undone-bill charge counting when cancelled (not waived, no voided event)', async () => {
      const { prisma, partnerBillingRepository, deliveryEventService } = buildServices()
      const admin = await addAdminUser()
      const rider = await addRider(prisma)
      const { partner, leg, charge } = await seedUnacceptedSplitLeg({
        amount: 420,
        status: EnumDeliveryStatus.ACCEPTED,
      })
      await prisma.delivery.update({ where: { id: leg.id }, data: { courierId: rider.id } })
      await addEvent(prisma, {
        deliveryId: leg.id,
        type: EnumDeliveryEventType.ACCEPTED,
        courierId: rider.id,
        occurredAt: minutesAgo(10),
        createdAt: minutesAgo(10),
      })
      await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: charge.id,
        adminId: admin.id,
      })

      await deliveryEventService.processDeliveryEvent(cancelEvent(leg.id))

      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.waivedAt).toBeNull()
      expect(stored.waivedCause).toBeNull()
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
        })
      ).toBe(0)
    })
  })

  describe('Clause 3: a charge on an open bill stays untouched with no event', () => {
    it('stays untouched on a fresh open bill with no PARTNER_SPLIT_CHARGE_VOIDED event', async () => {
      const { prisma, partnerBillingRepository, deliveryEventService } = buildServices()
      const admin = await addAdminUser()
      const { partner, leg, charge } = await seedUnacceptedSplitLeg({ amount: 420 })
      const openBill = await partnerBillingRepository.createBillIfAllUnbilled({
        partnerId: partner.id,
        month: '2026-12',
        reference: 'OPEN-1',
        chargeIds: [charge.id],
        billedByUserId: admin.id,
        billedByLabel: 'Eleni',
      })
      expect(openBill).not.toBeNull()

      await deliveryEventService.processDeliveryEvent(cancelEvent(leg.id))

      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.billId).toBe(openBill!.id)
      expect(stored.waivedAt).toBeNull()
      expect(stored.waivedCause).toBeNull()
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
        })
      ).toBe(0)
      // Handled cleanly as "kept" (warning logged), not via a swallowed DB constraint error.
      expect(errorLogSpy).not.toHaveBeenCalled()
      expect(warnLogSpy).toHaveBeenCalledWith(
        expect.stringContaining(`charge ${charge.id} is already billed and stays`)
      )
    })

    it('stays untouched when it was on an undone bill before and then billed again on a new open bill', async () => {
      const { prisma, partnerBillingRepository, deliveryEventService } = buildServices()
      const admin = await addAdminUser()
      const { partner, leg, charge } = await seedUnacceptedSplitLeg({ amount: 460 })
      const undoneBill = await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: charge.id,
        adminId: admin.id,
        reference: 'UNDONE-1',
      })
      const newOpenBill = await partnerBillingRepository.createBillIfAllUnbilled({
        partnerId: partner.id,
        month: '2026-12',
        reference: 'OPEN-2',
        chargeIds: [charge.id],
        billedByUserId: admin.id,
        billedByLabel: 'Eleni',
      })
      expect(newOpenBill).not.toBeNull()

      await deliveryEventService.processDeliveryEvent(failEvent(leg.id))

      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.billId).toBe(newOpenBill!.id)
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
      // Both the undone bill and the new open bill keep their lines naming this charge.
      const lines = await prisma.partnerBillLine.findMany({ where: { chargeId: charge.id } })
      expect(lines.map((line) => line.billId).sort()).toEqual([undoneBill.id, newOpenBill!.id].sort())
    })
  })

  describe('Clause 4: a charge never billed is deleted, with one event, as before', () => {
    it('deletes the charge row and records 1 PARTNER_SPLIT_CHARGE_VOIDED event when cancelled (and when failed)', async () => {
      const { prisma, deliveryEventService } = buildServices()
      const { leg: cancelledLeg, charge: cancelledCharge } = await seedUnacceptedSplitLeg({
        amount: 390,
        currencyCode: 'EUR',
      })
      const { leg: failedLeg, charge: failedCharge } = await seedUnacceptedSplitLeg({
        amount: 410,
        currencyCode: 'EUR',
      })

      await deliveryEventService.processDeliveryEvent(cancelEvent(cancelledLeg.id))
      await deliveryEventService.processDeliveryEvent(failEvent(failedLeg.id))

      expect(await prisma.partnerCharge.findUnique({ where: { id: cancelledCharge.id } })).toBeNull()
      expect(await prisma.partnerCharge.findUnique({ where: { id: failedCharge.id } })).toBeNull()

      const cancelEvents = await prisma.deliveryEvent.findMany({
        where: { deliveryId: cancelledLeg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
      })
      expect(cancelEvents).toHaveLength(1)
      expect(cancelEvents[0]!.messageParams).toEqual({ amount: 390, currency: 'EUR' })

      const failEvents = await prisma.deliveryEvent.findMany({
        where: { deliveryId: failedLeg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
      })
      expect(failEvents).toHaveLength(1)
      expect(failEvents[0]!.messageParams).toEqual({ amount: 410, currency: 'EUR' })
    })
  })

  describe('Clause 5: a charge already waived by an admin', () => {
    it('when named by an undone bill: keeps the admin cause, id, name, reason and time, keeps the bill line, and emits no voided event', async () => {
      const { prisma, partnerBillingRepository, chargeCorrectionService, deliveryEventService } = buildServices()
      const admin = await addAdminUser('nikos@coop.gr', 'Nikos')
      const { partner, leg, charge } = await seedUnacceptedSplitLeg({ amount: 440 })
      const undoneBill = await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: charge.id,
        adminId: admin.id,
      })

      await runAsAdmin(admin.id, () => chargeCorrectionService.waive(charge.id, 'Goodwill waiver by Nikos', admin))
      const beforeCancel = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(beforeCancel.waivedCause).toBe(EnumChargeWaivedCause.ADMIN)
      expect(beforeCancel.waivedByUserId).toBe(admin.id)
      expect(beforeCancel.waivedByLabel).toBe('Nikos (nikos@coop.gr)')
      expect(beforeCancel.waiveReason).toBe('Goodwill waiver by Nikos')
      expect(beforeCancel.waivedAt).not.toBeNull()

      await deliveryEventService.processDeliveryEvent(cancelEvent(leg.id))

      const afterCancel = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(afterCancel.waivedCause).toBe(EnumChargeWaivedCause.ADMIN)
      expect(afterCancel.waivedByUserId).toBe(admin.id)
      expect(afterCancel.waivedByLabel).toBe('Nikos (nikos@coop.gr)')
      expect(afterCancel.waiveReason).toBe('Goodwill waiver by Nikos')
      expect(afterCancel.waivedAt).toEqual(beforeCancel.waivedAt)

      // No PARTNER_SPLIT_CHARGE_VOIDED event (the trail already has PARTNER_CHARGE_WAIVED).
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
        })
      ).toBe(0)
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_CHARGE_WAIVED },
        })
      ).toBe(1)

      // Undone bill line stays intact.
      expect(await prisma.partnerBillLine.count({ where: { billId: undoneBill.id, chargeId: charge.id } })).toBe(1)
    })

    it('when no bill names it: is still deleted with no PARTNER_SPLIT_CHARGE_VOIDED event', async () => {
      const { prisma, chargeCorrectionService, deliveryEventService } = buildServices()
      const admin = await addAdminUser()
      const { leg, charge } = await seedUnacceptedSplitLeg({ amount: 440 })

      await runAsAdmin(admin.id, () => chargeCorrectionService.waive(charge.id, 'Already taken back', admin))

      await deliveryEventService.processDeliveryEvent(cancelEvent(leg.id))

      expect(await prisma.partnerCharge.findUnique({ where: { id: charge.id } })).toBeNull()
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
        })
      ).toBe(0)
    })
  })

  describe('Clause 6: an admin may put a LEG_ENDED charge back within 30 days, and not after 30 days', () => {
    it('allows ChargeCorrectionService.putBack within 30 days, clears all waiver fields, writes 1 event, and lets it be billed again', async () => {
      const { prisma, partnerBillingRepository, partnerBillingService, chargeCorrectionService, deliveryEventService } =
        buildServices()
      const admin = await addAdminUser('eleni@coop.gr', 'Eleni')
      const { partner, leg, charge } = await seedUnacceptedSplitLeg({
        amount: 450,
        currencyCode: 'EUR',
        createdAt: new Date('2026-12-10T10:00:00.000Z'),
      })
      await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: charge.id,
        adminId: admin.id,
        month: '2026-12',
      })
      await deliveryEventService.processDeliveryEvent(cancelEvent(leg.id))

      // Confirm it is waived as LEG_ENDED and eligible for put back (even near the 30-day edge: 29 days 23 hours ago).
      const almostThirtyDaysAgo = new Date(Date.now() - (THIRTY_DAYS_MS - 60 * 60 * 1000))
      await prisma.partnerCharge.update({ where: { id: charge.id }, data: { waivedAt: almostThirtyDaysAgo } })
      const lineBefore = await partnerBillingService.getChargeLine(charge.id)
      expect(lineBefore.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
      expect(lineBefore.putBackRefusal).toBeNull()

      const restoredLine = await runAsAdmin(admin.id, () =>
        chargeCorrectionService.putBack(charge.id, 'Restored after reviewing the split', admin)
      )

      expect(restoredLine.waivedAt).toBeNull()
      expect(restoredLine.waivedCause).toBeNull()
      expect(restoredLine.waivedByLabel).toBeNull()
      expect(restoredLine.waiveReason).toBeNull()
      expect(restoredLine.putBackRefusal).toBe('CHARGE_NOT_WAIVED')

      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.waivedAt).toBeNull()
      expect(stored.waivedCause).toBeNull()
      expect(stored.waivedByUserId).toBeNull()
      expect(stored.waivedByLabel).toBeNull()
      expect(stored.waiveReason).toBeNull()

      // Exactly one PARTNER_CHARGE_PUT_BACK event recorded with the admin's id and reason.
      const putBackEvents = await prisma.deliveryEvent.findMany({
        where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK },
      })
      expect(putBackEvents).toHaveLength(1)
      expect(putBackEvents[0]).toMatchObject({
        actor: EnumEventActor.ADMIN,
        adminUserId: admin.id,
        oldStatus: null,
        newStatus: null,
        messageCode: 'PARTNER_CHARGE_PUT_BACK',
        messageParams: {
          chargeReason: EnumPartnerChargeReason.SPLIT_LEG,
          amount: 450,
          currency: 'EUR',
          chargeId: charge.id,
          note: 'Restored after reviewing the split',
        },
      })

      // Once put back, the charge can be billed again.
      const rebilled = await partnerBillingService.createBill(
        { partnerId: partner.id, month: '2026-12', chargeIds: [charge.id], reference: 'REBILL-1' },
        admin
      )
      expect(rebilled.chargeIds).toEqual([charge.id])
    })

    it('refuses ChargeCorrectionService.putBack after 30 days with 409 CHARGE_PUT_BACK_TOO_LATE and leaves the charge waived', async () => {
      const { prisma, partnerBillingRepository, partnerBillingService, chargeCorrectionService, deliveryEventService } =
        buildServices()
      const admin = await addAdminUser()
      const { partner, leg, charge } = await seedUnacceptedSplitLeg({ amount: 450 })
      await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: charge.id,
        adminId: admin.id,
      })
      await deliveryEventService.processDeliveryEvent(cancelEvent(leg.id))

      // Backdate waivedAt to 30 days + 1 second ago so the 30-day window has just passed.
      const expiredWaivedAt = new Date(Date.now() - THIRTY_DAYS_MS - 1000)
      await prisma.partnerCharge.update({ where: { id: charge.id }, data: { waivedAt: expiredWaivedAt } })

      const lineBefore = await partnerBillingService.getChargeLine(charge.id)
      expect(lineBefore.putBackRefusal).toBe('CHARGE_PUT_BACK_TOO_LATE')

      await expectConflictCode(
        runAsAdmin(admin.id, () => chargeCorrectionService.putBack(charge.id, 'Too late to put back', admin)),
        'CHARGE_PUT_BACK_TOO_LATE'
      )

      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.waivedAt).toEqual(expiredWaivedAt)
      expect(stored.waivedCause).toBe(EnumChargeWaivedCause.LEG_ENDED)
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK },
        })
      ).toBe(0)
    })
  })

  describe('Clause 7: restaurant month totals and unbilled lines leave a LEG_ENDED charge out', () => {
    it('leaves a LEG_ENDED charge out of charged/billed/unbilled totals, earlier unbilled months, and refuses billing it', async () => {
      const { prisma, partnerBillingRepository, partnerBillingService, deliveryEventService } = buildServices()
      const admin = await addAdminUser()
      const partner = await addRestaurant(prisma, { name: 'Meze House' })
      const novDate = new Date('2026-11-15T10:00:00.000Z')

      // 1) A split leg charge written in November, billed, undone, then waived as LEG_ENDED when the leg fails.
      const { leg, charge: legEndedCharge } = await seedUnacceptedSplitLeg({
        partnerId: partner.id,
        amount: 420,
        currencyCode: 'EUR',
        createdAt: novDate,
      })
      await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: legEndedCharge.id,
        adminId: admin.id,
        month: '2026-11',
      })
      await deliveryEventService.processDeliveryEvent(failEvent(leg.id))

      // Before adding any counting charge: earlierUnbilled and findUnbilledWrittenBefore must both be empty.
      const decStart = new Date('2026-12-01T00:00:00.000Z')
      expect(await partnerBillingRepository.findUnbilledWrittenBefore(decStart, partner.id)).toEqual([])
      const decOverviewBefore = await partnerBillingService.getMonthOverview('2026-12', partner.id)
      expect(decOverviewBefore.earlierUnbilled).toEqual([])

      // 2) Add one counting unbilled charge (300 cents) in the same month so we verify totals split counting vs waived.
      const otherDelivery = await addDelivery(prisma, { partnerId: partner.id })
      await prisma.partnerCharge.create({
        data: {
          partnerId: partner.id,
          deliveryId: otherDelivery.id,
          amount: 300,
          currencyCode: 'EUR',
          reason: EnumPartnerChargeReason.WAITING,
          createdAt: new Date('2026-11-16T10:00:00.000Z'),
        },
      })

      // Restaurant's own month view: LEG_ENDED counts only in `waived`, never in charged/billed/unbilled.
      const partnerMonth = await partnerBillingService.getPartnerMonth('2026-11', partner.id)
      expect(partnerMonth.totals).toEqual([
        { currencyCode: 'EUR', charged: 300, billed: 0, unbilled: 300, waived: 420 },
      ])
      const legEndedLine = partnerMonth.charges.find((c) => c.id === legEndedCharge.id)
      expect(legEndedLine).toMatchObject({
        id: legEndedCharge.id,
        billId: null,
        waivedCause: EnumChargeWaivedCause.LEG_ENDED,
        waivedByLabel: null,
        waiveReason: null,
      })
      expect(legEndedLine!.waivedAt).not.toBeNull()

      // Month overview: count excludes LEG_ENDED, waivedCount includes it, totals leave it out of unbilled.
      const novOverview = await partnerBillingService.getMonthOverview('2026-11', partner.id)
      expect(novOverview.restaurants).toEqual([
        {
          partnerId: partner.id,
          partnerName: 'Meze House',
          count: 1,
          waivedCount: 1,
          totals: [{ currencyCode: 'EUR', charged: 300, billed: 0, unbilled: 300, waived: 420 }],
        },
      ])

      // Earlier unbilled count for December sees only the 1 counting charge, not the LEG_ENDED one.
      const decOverviewAfter = await partnerBillingService.getMonthOverview('2026-12', partner.id)
      expect(decOverviewAfter.earlierUnbilled).toEqual([{ month: '2026-11', count: 1 }])

      // Trying to include the LEG_ENDED charge in a new bill is refused as waived (409).
      await expect(
        partnerBillingService.createBill(
          { partnerId: partner.id, month: '2026-11', chargeIds: [legEndedCharge.id] },
          admin
        )
      ).rejects.toThrow(PartnerChargesWaivedException)
    })
  })

  // Runs `interleave` right after the next `partnerBillLine.count` query returns, placing a competing
  // database write cleanly between the read and the conditional update/delete in deleteUnbilledSplitLegCharge.
  function afterNextBillLineCount(interleave: () => Promise<void>) {
    const { prisma } = database
    const realCount = prisma.partnerBillLine.count.bind(prisma.partnerBillLine)
    // Prisma's `count` is typed as PrismaPromise; casting the wrapped async call keeps the real query intact.
    jest.spyOn(prisma.partnerBillLine, 'count').mockImplementationOnce(((args?: Parameters<typeof realCount>[0]) =>
      (async () => {
        const count = await realCount(args)
        await interleave()
        return count
      })()) as unknown as typeof prisma.partnerBillLine.count)
  }

  describe('Clause 8: a change between the read and the write is never overwritten', () => {
    it('waived by an admin between read and write (undone bill): keeps the admin waiver intact and writes no PARTNER_SPLIT_CHARGE_VOIDED event', async () => {
      const { prisma, partnerBillingRepository, chargeCorrectionService, deliveryEventService } = buildServices()
      const admin = await addAdminUser('maria@coop.gr', 'Maria')
      const { partner, leg, charge } = await seedUnacceptedSplitLeg({ amount: 420 })
      await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: charge.id,
        adminId: admin.id,
      })

      let adminWaivedAt: Date | null = null
      afterNextBillLineCount(async () => {
        const waivedLine = await runAsAdmin(admin.id, () =>
          chargeCorrectionService.waive(charge.id, 'Maria waived mid-flight', admin)
        )
        adminWaivedAt = waivedLine.waivedAt
      })

      await deliveryEventService.processDeliveryEvent(cancelEvent(leg.id))

      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.waivedCause).toBe(EnumChargeWaivedCause.ADMIN)
      expect(stored.waivedByUserId).toBe(admin.id)
      expect(stored.waivedByLabel).toBe('Maria (maria@coop.gr)')
      expect(stored.waiveReason).toBe('Maria waived mid-flight')
      expect(stored.waivedAt).toEqual(adminWaivedAt)
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
        })
      ).toBe(0)
    })

    it('billed by an admin between read and write (undone bill): keeps the charge on the new bill and writes no PARTNER_SPLIT_CHARGE_VOIDED event', async () => {
      const { prisma, partnerBillingRepository, deliveryEventService } = buildServices()
      const admin = await addAdminUser()
      const { partner, leg, charge } = await seedUnacceptedSplitLeg({ amount: 420 })
      await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: charge.id,
        adminId: admin.id,
      })

      let newBillId = ''
      afterNextBillLineCount(async () => {
        const newBill = await partnerBillingRepository.createBillIfAllUnbilled({
          partnerId: partner.id,
          month: '2026-12',
          reference: 'RACE-BILL',
          chargeIds: [charge.id],
          billedByUserId: admin.id,
          billedByLabel: 'Eleni',
        })
        expect(newBill).not.toBeNull()
        newBillId = newBill!.id
      })

      await deliveryEventService.processDeliveryEvent(cancelEvent(leg.id))

      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.billId).toBe(newBillId)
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
    })

    it('put back by an admin between read and write (never-billed waived charge): retries so the now-counting charge is deleted WITH its PARTNER_SPLIT_CHARGE_VOIDED event', async () => {
      const { prisma, chargeCorrectionService, deliveryEventService } = buildServices()
      const admin = await addAdminUser()
      const { leg, charge } = await seedUnacceptedSplitLeg({ amount: 430, currencyCode: 'EUR' })
      await runAsAdmin(admin.id, () => chargeCorrectionService.waive(charge.id, 'Waived first', admin))

      afterNextBillLineCount(async () => {
        await runAsAdmin(admin.id, () => chargeCorrectionService.putBack(charge.id, 'Put back mid-flight', admin))
      })

      await deliveryEventService.processDeliveryEvent(cancelEvent(leg.id))

      // Deleted on retry, and because it was counting again when deleted, PARTNER_SPLIT_CHARGE_VOIDED was emitted.
      expect(await prisma.partnerCharge.findUnique({ where: { id: charge.id } })).toBeNull()
      const voidEvents = await prisma.deliveryEvent.findMany({
        where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
      })
      expect(voidEvents).toHaveLength(1)
      expect(voidEvents[0]!.messageParams).toEqual({ amount: 430, currency: 'EUR' })
    })

    it('put back and billed by an admin between read and write (never-billed waived charge): does not delete the newly billed charge and emits no voided event', async () => {
      const { prisma, partnerBillingRepository, chargeCorrectionService, deliveryEventService } = buildServices()
      const admin = await addAdminUser()
      const { partner, leg, charge } = await seedUnacceptedSplitLeg({ amount: 430 })
      await runAsAdmin(admin.id, () => chargeCorrectionService.waive(charge.id, 'Waived first', admin))

      let newBillId = ''
      afterNextBillLineCount(async () => {
        await runAsAdmin(admin.id, () => chargeCorrectionService.putBack(charge.id, 'Put back mid-flight', admin))
        const newBill = await partnerBillingRepository.createBillIfAllUnbilled({
          partnerId: partner.id,
          month: '2026-12',
          reference: 'PUTBACK-BILL',
          chargeIds: [charge.id],
          billedByUserId: admin.id,
          billedByLabel: 'Eleni',
        })
        expect(newBill).not.toBeNull()
        newBillId = newBill!.id
      })

      await deliveryEventService.processDeliveryEvent(cancelEvent(leg.id))

      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.billId).toBe(newBillId)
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
    })

    it('put back by an admin between read and bill-line check (undone-bill waived charge): does not overwrite the put-back', async () => {
      const { prisma, partnerBillingRepository, chargeCorrectionService, deliveryEventService } = buildServices()
      const admin = await addAdminUser()
      const { partner, leg, charge } = await seedUnacceptedSplitLeg({ amount: 430 })
      await billAndUndo(partnerBillingRepository, {
        partnerId: partner.id,
        chargeId: charge.id,
        adminId: admin.id,
      })
      await runAsAdmin(admin.id, () => chargeCorrectionService.waive(charge.id, 'Waived first', admin))

      afterNextBillLineCount(async () => {
        await runAsAdmin(admin.id, () => chargeCorrectionService.putBack(charge.id, 'Put back mid-flight', admin))
      })

      await deliveryEventService.processDeliveryEvent(cancelEvent(leg.id))

      // The admin's put-back is preserved (not overwritten with LEG_ENDED).
      const stored = await prisma.partnerCharge.findUniqueOrThrow({ where: { id: charge.id } })
      expect(stored.waivedAt).toBeNull()
      expect(stored.waivedCause).toBeNull()
      expect(
        await prisma.deliveryEvent.count({
          where: { deliveryId: leg.id, type: EnumDeliveryEventType.PARTNER_SPLIT_CHARGE_VOIDED },
        })
      ).toBe(0)
    })
  })
})
