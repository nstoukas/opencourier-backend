import {
  EnumChargeWaivedCause,
  EnumDeliveryEventType,
  EnumDeliveryStatus,
  EnumPartnerChargeReason,
} from '@prisma/types'
import { freshDatabase, waitForLockWaiter } from '../test-database.spec'
import { addDelivery, addEvent, addRestaurant, addUser } from '../test-rows.spec'
import { PartnerChargeRepository } from './partner-charge.repository'

// Small helper for pausing one transaction while a second transaction runs against the same row.
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

// Row 422 (spec 0080): real-Postgres tests for the raw `SELECT ... FOR UPDATE` in
// `PartnerChargeRepository.lockSplitLegChargeAndCheckLeaveAlone`.
describe('PartnerChargeRepository.lockSplitLegChargeAndCheckLeaveAlone on real Postgres (row 422)', () => {
  const database = freshDatabase()
  const repository = () => new PartnerChargeRepository(database.prisma)

  async function seedSplitLegCharge(overrides?: { waivedAt?: Date | null; waivedCause?: EnumChargeWaivedCause | null }) {
    const { prisma } = database
    const partner = await addRestaurant(prisma, { name: 'Volos Grill' })
    const leg = await addDelivery(prisma, {
      partnerId: partner.id,
      status: EnumDeliveryStatus.CANCELED,
      legNumber: 2,
      legCount: 2,
    })
    const charge = await prisma.partnerCharge.create({
      data: {
        partnerId: partner.id,
        deliveryId: leg.id,
        splitLegOf: leg.id,
        amount: 420,
        currencyCode: 'EUR',
        reason: EnumPartnerChargeReason.SPLIT_LEG,
        waivedAt: overrides?.waivedAt ?? null,
        waivedCause: overrides?.waivedCause ?? null,
      },
    })
    return { partner, leg, charge }
  }

  it('returns true when the split leg charge is gone (no row for splitLegOf)', async () => {
    const { prisma } = database
    const partner = await addRestaurant(prisma)
    const legWithoutCharge = await addDelivery(prisma, {
      partnerId: partner.id,
      status: EnumDeliveryStatus.CANCELED,
    })

    const leaveAlone = await prisma.$transaction((tx) =>
      repository().lockSplitLegChargeAndCheckLeaveAlone(legWithoutCharge.id, tx)
    )

    expect(leaveAlone).toBe(true)
  })

  it('returns true when the split leg charge is already waived', async () => {
    const { prisma } = database
    const { leg } = await seedSplitLegCharge({
      waivedAt: new Date('2026-12-26T10:00:00.000Z'),
      waivedCause: EnumChargeWaivedCause.ADMIN,
    })

    const leaveAlone = await prisma.$transaction((tx) =>
      repository().lockSplitLegChargeAndCheckLeaveAlone(leg.id, tx)
    )

    expect(leaveAlone).toBe(true)
  })

  it('returns true when an admin put this split leg charge back (PARTNER_CHARGE_PUT_BACK names charge.id)', async () => {
    const { prisma } = database
    const { leg, charge } = await seedSplitLegCharge()

    await addEvent(prisma, {
      deliveryId: leg.id,
      type: EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK,
      messageParams: { chargeId: charge.id, amount: 420, currency: 'EUR' },
    })

    const leaveAlone = await prisma.$transaction((tx) =>
      repository().lockSplitLegChargeAndCheckLeaveAlone(leg.id, tx)
    )

    expect(leaveAlone).toBe(true)
  })

  it('returns false when a PARTNER_CHARGE_PUT_BACK event on the same delivery names a different charge', async () => {
    const { prisma } = database
    const { partner, leg } = await seedSplitLegCharge()

    // Another charge on the same delivery (e.g. a cancellation charge) was put back, not the split charge.
    const otherCharge = await prisma.partnerCharge.create({
      data: {
        partnerId: partner.id,
        deliveryId: leg.id,
        cancellationOf: leg.id,
        amount: 300,
        currencyCode: 'EUR',
        reason: EnumPartnerChargeReason.CANCELLATION,
      },
    })
    await addEvent(prisma, {
      deliveryId: leg.id,
      type: EnumDeliveryEventType.PARTNER_CHARGE_PUT_BACK,
      messageParams: { chargeId: otherCharge.id, amount: 300, currency: 'EUR' },
    })

    const leaveAlone = await prisma.$transaction((tx) =>
      repository().lockSplitLegChargeAndCheckLeaveAlone(leg.id, tx)
    )

    expect(leaveAlone).toBe(false)
  })

  it('returns false for a plain counting split leg charge with no waiver and no put-back', async () => {
    const { prisma } = database
    const { leg } = await seedSplitLegCharge()

    const leaveAlone = await prisma.$transaction((tx) =>
      repository().lockSplitLegChargeAndCheckLeaveAlone(leg.id, tx)
    )

    expect(leaveAlone).toBe(false)
  })

  it('holds a FOR UPDATE lock on the charge row so a concurrent PartnerBillLine insert waits until the transaction ends', async () => {
    const { prisma } = database
    const admin = await addUser(prisma, { role: ['ADMIN'], email: 'eleni@coop.gr', displayName: 'Eleni' })
    const { partner, leg, charge } = await seedSplitLegCharge()

    // Create the bill header first so the second transaction only inserts the PartnerBillLine
    // (which takes a FOR KEY SHARE FK lock on PartnerCharge: blocked by FOR UPDATE, NOT blocked by FOR NO KEY UPDATE).
    const bill = await prisma.partnerBill.create({
      data: {
        partnerId: partner.id,
        month: '2026-12',
        reference: 'LOCK-TEST-01',
        billedByUserId: admin.id,
        billedByLabel: 'Eleni',
      },
    })

    const lockHeld = deferred()
    const releaseLock = deferred()

    const lockTx = prisma.$transaction(async (tx) => {
      const leaveAlone = await repository().lockSplitLegChargeAndCheckLeaveAlone(leg.id, tx)
      lockHeld.resolve()
      await releaseLock.promise
      return leaveAlone
    })

    await lockHeld.promise

    let billLineFinished = false
    const billLineInsert = prisma.partnerBillLine
      .create({ data: { billId: bill.id, chargeId: charge.id } })
      .finally(() => {
        billLineFinished = true
      })

    try {
      await waitForLockWaiter(prisma, () => billLineFinished)
    } finally {
      releaseLock.resolve()
    }

    expect(await lockTx).toBe(false)
    const insertedLine = await billLineInsert
    expect(insertedLine.chargeId).toBe(charge.id)
  })
})
