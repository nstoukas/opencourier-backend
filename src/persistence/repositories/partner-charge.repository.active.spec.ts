import { EnumPartnerChargeReason } from '@prisma/types'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { PartnerChargeRepository } from './partner-charge.repository'

// Row 243: reading a restaurant's own cancellation charges in one query for a list of deliveries.
// No test here runs SQL, so we check the exact Prisma query sent and how the returned rows are mapped.
describe('PartnerChargeRepository.findCancellationChargesForPartner (row 243)', () => {
  let prisma: { partnerCharge: { findMany: jest.Mock } }
  let repository: PartnerChargeRepository

  beforeEach(() => {
    prisma = {
      partnerCharge: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    }
    repository = new PartnerChargeRepository(prisma as unknown as PrismaService)
  })

  it('queries with partnerId, cancellationOf in deliveryIds and reason CANCELLATION, returning a Map keyed by deliveryId', async () => {
    prisma.partnerCharge.findMany.mockResolvedValue([
      {
        deliveryId: 'del-1',
        amount: 348,
        currencyCode: 'EUR',
        reason: EnumPartnerChargeReason.CANCELLATION,
        waivedAt: null,
      },
    ])

    const charges = await repository.findCancellationChargesForPartner('partner-volos', ['del-1'])

    expect(prisma.partnerCharge.findMany).toHaveBeenCalledTimes(1)
    expect(prisma.partnerCharge.findMany).toHaveBeenCalledWith({
      where: {
        partnerId: 'partner-volos',
        cancellationOf: { in: ['del-1'] },
        reason: EnumPartnerChargeReason.CANCELLATION,
      },
      select: { deliveryId: true, amount: true, currencyCode: true, reason: true, waivedAt: true },
    })
    expect(charges).toBeInstanceOf(Map)
    expect(charges.size).toBe(1)
    expect(charges.get('del-1')).toEqual({
      amount: 348,
      currencyCode: 'EUR',
      reason: EnumPartnerChargeReason.CANCELLATION,
      waivedAt: null,
    })
  })

  it('always filters by partnerId so another restaurant’s charge can never come back', async () => {
    await repository.findCancellationChargesForPartner('partner-volos', ['del-of-partner-nosh'])

    const query = prisma.partnerCharge.findMany.mock.calls[0][0]
    expect(query.where.partnerId).toBe('partner-volos')
  })

  it('always filters by reason CANCELLATION so WAITING, REMOVAL or SPLIT_LEG charges are never returned as cancel charges', async () => {
    await repository.findCancellationChargesForPartner('partner-volos', ['del-1'])

    const query = prisma.partnerCharge.findMany.mock.calls[0][0]
    expect(query.where.reason).toBe(EnumPartnerChargeReason.CANCELLATION)
    expect(query.where.cancellationOf).toEqual({ in: ['del-1'] })
  })

  it('maps only the charged order when two cancelled orders are asked about and only one has a charge', async () => {
    prisma.partnerCharge.findMany.mockResolvedValue([
      {
        deliveryId: 'del-charged',
        amount: 479,
        currencyCode: 'EUR',
        reason: EnumPartnerChargeReason.CANCELLATION,
        waivedAt: null,
      },
    ])

    const charges = await repository.findCancellationChargesForPartner('partner-volos', [
      'del-charged',
      'del-free-cancel',
    ])

    expect(prisma.partnerCharge.findMany).toHaveBeenCalledTimes(1)
    expect(charges.get('del-charged')).toEqual({
      amount: 479,
      currencyCode: 'EUR',
      reason: EnumPartnerChargeReason.CANCELLATION,
      waivedAt: null,
    })
    expect(charges.has('del-free-cancel')).toBe(false)
    expect(charges.get('del-free-cancel')).toBeUndefined()
  })

  it('maps multiple charged orders each under its own deliveryId without leaking extra fields', async () => {
    // Even if a mock or future select included extra fields, only amount, currencyCode, reason and waivedAt belong in the Map value.
    prisma.partnerCharge.findMany.mockResolvedValue([
      {
        id: 'charge-1',
        partnerId: 'partner-volos',
        billId: 'bill-9',
        deliveryId: 'del-a',
        amount: 300,
        currencyCode: 'EUR',
        reason: EnumPartnerChargeReason.CANCELLATION,
        waivedAt: null,
      },
      {
        id: 'charge-2',
        partnerId: 'partner-volos',
        billId: null,
        deliveryId: 'del-b',
        amount: 550,
        currencyCode: 'EUR',
        reason: EnumPartnerChargeReason.CANCELLATION,
        waivedAt: null,
      },
    ])

    const charges = await repository.findCancellationChargesForPartner('partner-volos', ['del-a', 'del-b'])

    expect(charges.size).toBe(2)
    expect(charges.get('del-a')).toEqual({
      amount: 300,
      currencyCode: 'EUR',
      reason: EnumPartnerChargeReason.CANCELLATION,
      waivedAt: null,
    })
    expect(charges.get('del-b')).toEqual({
      amount: 550,
      currencyCode: 'EUR',
      reason: EnumPartnerChargeReason.CANCELLATION,
      waivedAt: null,
    })
  })

  it('returns an empty Map without querying the database when given an empty deliveryIds list', async () => {
    const charges = await repository.findCancellationChargesForPartner('partner-volos', [])

    expect(charges).toBeInstanceOf(Map)
    expect(charges.size).toBe(0)
    expect(prisma.partnerCharge.findMany).not.toHaveBeenCalled()
  })

  it('rethrows database errors instead of silently answering as if there were no charges', async () => {
    prisma.partnerCharge.findMany.mockRejectedValue(new Error('database connection lost'))

    await expect(repository.findCancellationChargesForPartner('partner-volos', ['del-1'])).rejects.toThrow(
      'database connection lost'
    )
  })
})

// Row 417: checks whether a delivery's SPLIT_LEG charge still counts (exists and has not been waived).
describe('PartnerChargeRepository.splitLegChargeCounts (row 417)', () => {
  let prisma: { partnerCharge: { findUnique: jest.Mock } }
  let repository: PartnerChargeRepository

  beforeEach(() => {
    prisma = {
      partnerCharge: {
        findUnique: jest.fn().mockResolvedValue(null),
      },
    }
    repository = new PartnerChargeRepository(prisma as unknown as PrismaService)
  })

  it('queries findUnique by splitLegOf selecting only waivedAt, and returns true when the charge counts', async () => {
    prisma.partnerCharge.findUnique.mockResolvedValue({ waivedAt: null })

    const counts = await repository.splitLegChargeCounts('split-leg-2')

    expect(counts).toBe(true)
    expect(prisma.partnerCharge.findUnique).toHaveBeenCalledTimes(1)
    expect(prisma.partnerCharge.findUnique).toHaveBeenCalledWith({
      where: { splitLegOf: 'split-leg-2' },
      select: { waivedAt: true },
    })
  })

  it('returns false when no SPLIT_LEG charge exists (ordinary order or kept first leg of a split)', async () => {
    prisma.partnerCharge.findUnique.mockResolvedValue(null)

    const counts = await repository.splitLegChargeCounts('ordinary-delivery-1')

    expect(counts).toBe(false)
  })

  it('returns false when the SPLIT_LEG charge was waived by an admin', async () => {
    // Fixed date so the test never depends on today's clock.
    prisma.partnerCharge.findUnique.mockResolvedValue({ waivedAt: new Date('2026-12-17T10:00:00.000Z') })

    const counts = await repository.splitLegChargeCounts('split-leg-waived')

    expect(counts).toBe(false)
  })

  it('rethrows database errors instead of falsely answering false', async () => {
    prisma.partnerCharge.findUnique.mockRejectedValue(new Error('postgres timeout'))

    await expect(repository.splitLegChargeCounts('split-leg-err')).rejects.toThrow('postgres timeout')
  })
})
