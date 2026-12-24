import { EnumProductReportKind, EnumProductReportSource } from '@prisma/types'
import { ProductReportRepository } from './product-report.repository'
import { PrismaService } from '../../services/prisma/prisma.service'

describe('ProductReportRepository (Spec 0032, AC-6, AC-7)', () => {
  let repository: ProductReportRepository
  let mockPrisma: {
    productReport: {
      create: jest.Mock
      findUnique: jest.Mock
      findMany: jest.Mock
      updateMany: jest.Mock
      count: jest.Mock
    }
    user: {
      findMany: jest.Mock
    }
  }

  const mockReportRow = {
    id: 'rep-1',
    deliveryId: 'del-100',
    kind: EnumProductReportKind.WRONG_ITEM,
    source: EnumProductReportSource.COURIER,
    reporterUserId: 'user-courier-1',
    itemName: 'Burger',
    note: 'Wrong items',
    resolvedAt: null,
    resolvedByUserId: null,
    resolution: null,
    createdAt: new Date('2026-11-09T08:00:00.000Z'),
  }

  beforeEach(() => {
    mockPrisma = {
      productReport: {
        create: jest.fn().mockResolvedValue(mockReportRow),
        findUnique: jest.fn().mockResolvedValue(mockReportRow),
        findMany: jest.fn().mockResolvedValue([mockReportRow]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        count: jest.fn().mockResolvedValue(1),
      },
      user: {
        findMany: jest.fn().mockResolvedValue([{ id: 'user-courier-1', email: 'courier@example.com' }]),
      },
    }

    repository = new ProductReportRepository(mockPrisma as unknown as PrismaService)
  })

  describe('create', () => {
    test('calls prisma.productReport.create with the provided data', async () => {
      const data = {
        deliveryId: 'del-100',
        kind: EnumProductReportKind.WRONG_ITEM,
        source: EnumProductReportSource.COURIER,
        reporterUserId: 'user-courier-1',
        itemName: 'Burger',
        note: 'Wrong item',
      }

      const result = await repository.create(data)

      expect(mockPrisma.productReport.create).toHaveBeenCalledWith({ data })
      expect(result).toEqual(mockReportRow)
    })
  })

  describe('findById', () => {
    test('finds report by unique id', async () => {
      const result = await repository.findById('rep-1')

      expect(mockPrisma.productReport.findUnique).toHaveBeenCalledWith({ where: { id: 'rep-1' } })
      expect(result).toEqual(mockReportRow)
    })
  })

  describe('findForDelivery (AC-6)', () => {
    test('finds reports for delivery ordered by createdAt desc and includes reporterEmail', async () => {
      const result = await repository.findForDelivery('del-100')

      expect(mockPrisma.productReport.findMany).toHaveBeenCalledWith({
        where: { deliveryId: 'del-100' },
        orderBy: { createdAt: 'desc' },
      })
      expect(mockPrisma.user.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['user-courier-1'] } },
        // Row 268: with the display name, sent beside the email. Row 402: and the rider's or restaurant's own name.
        select: {
          id: true,
          email: true,
          displayName: true,
          courier: { select: { firstName: true, lastName: true } },
          partner: { select: { name: true } },
        },
      })
      expect(result).toEqual([
        {
          ...mockReportRow,
          reporterEmail: 'courier@example.com',
          reporterName: null,
        },
      ])
    })

    test('row 268: sends the reporting admin\'s display name beside the email', async () => {
      mockPrisma.user.findMany.mockResolvedValueOnce([
        { id: 'user-courier-1', email: 'admin@coop.gr', displayName: 'Maria' },
      ])

      const result = await repository.findForDelivery('del-100')

      expect(result[0]?.reporterEmail).toBe('admin@coop.gr')
      expect(result[0]?.reporterName).toBe('Maria')
    })

    // Row 402: whose name a report row carries.
    test.each<[string, Record<string, unknown>, string | null]>([
      ["a rider's first and last name", { courier: { firstName: 'Nikos', lastName: 'Pappas' }, partner: null }, 'Nikos Pappas'],
      ['a rider with only a first name, with no space left over', { courier: { firstName: 'Nikos', lastName: '' } }, 'Nikos'],
      ["a restaurant's name", { courier: null, partner: { name: ' Taverna Nosh ' } }, 'Taverna Nosh'],
      [
        "an admin's display name before anything else",
        { displayName: 'Maria', courier: { firstName: 'Nikos', lastName: 'Pappas' } },
        'Maria',
      ],
      ['a rider with an empty name', { courier: { firstName: '', lastName: '' }, partner: null }, null],
      ['a restaurant with a blank name', { partner: { name: '  ' } }, null],
      ['neither a rider nor a restaurant', { displayName: null, courier: null, partner: null }, null],
    ])('row 402: %s', async (_who, person, name) => {
      mockPrisma.user.findMany.mockResolvedValueOnce([{ id: 'user-courier-1', email: 'login@coop.gr', ...person }])

      const result = await repository.findForDelivery('del-100')

      expect(result[0]?.reporterName).toBe(name)
      expect(result[0]?.reporterEmail).toBe('login@coop.gr')
    })

    test('sets reporterEmail to null if user not found in User table', async () => {
      mockPrisma.user.findMany.mockResolvedValueOnce([])

      const result = await repository.findForDelivery('del-100')

      expect(result[0]?.reporterEmail).toBeNull()
      expect(result[0]?.reporterName).toBeNull()
    })
  })

  describe('findForDeliveryFromSource (Row 247)', () => {
    const partnerReportRow = {
      ...mockReportRow,
      id: 'rep-partner-1',
      source: EnumProductReportSource.PARTNER,
      reporterUserId: 'user-partner-1',
    }

    test('filters by deliveryId, source, and delivery.partnerId, ordered newest first, capped at 50', async () => {
      mockPrisma.productReport.findMany.mockResolvedValueOnce([partnerReportRow])

      const result = await repository.findForDeliveryFromSource(
        'del-100',
        EnumProductReportSource.PARTNER,
        'partner-nosh'
      )

      expect(mockPrisma.productReport.findMany).toHaveBeenCalledWith({
        where: {
          deliveryId: 'del-100',
          source: EnumProductReportSource.PARTNER,
          delivery: { partnerId: 'partner-nosh' },
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
      })
      // Unlike the admin read, the partner list must never query the User table for emails.
      expect(mockPrisma.user.findMany).not.toHaveBeenCalled()
      expect(result).toEqual([partnerReportRow])
    })

    test('forwards the requested source into where and returns an empty array when no reports match', async () => {
      mockPrisma.productReport.findMany.mockResolvedValueOnce([])

      const result = await repository.findForDeliveryFromSource(
        'del-200',
        EnumProductReportSource.ADMIN,
        'partner-other'
      )

      expect(mockPrisma.productReport.findMany).toHaveBeenCalledWith({
        where: {
          deliveryId: 'del-200',
          source: EnumProductReportSource.ADMIN,
          delivery: { partnerId: 'partner-other' },
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
      })
      expect(result).toEqual([])
    })
  })

  describe('findPage (AC-6)', () => {
    test('filters for open reports when state is open (resolvedAt is null)', async () => {
      const result = await repository.findPage('open', 1, 10)

      expect(mockPrisma.productReport.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { resolvedAt: null },
          orderBy: { createdAt: 'desc' },
        })
      )
      expect(result.data[0]?.reporterEmail).toBe('courier@example.com')
      expect(result.pagination).toBeDefined()
    })

    test('filters for resolved reports when state is resolved (resolvedAt is not null)', async () => {
      await repository.findPage('resolved', 1, 10)

      expect(mockPrisma.productReport.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { resolvedAt: { not: null } },
          orderBy: { createdAt: 'desc' },
        })
      )
    })

    test('applies no resolvedAt filter when state is all', async () => {
      await repository.findPage('all', 1, 10)

      expect(mockPrisma.productReport.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {},
          orderBy: { createdAt: 'desc' },
        })
      )
    })
  })

  describe('resolveIfOpen (AC-7)', () => {
    test('updates report with resolvedAt, resolvedByUserId and resolution only if resolvedAt is null', async () => {
      const success = await repository.resolveIfOpen('rep-1', 'admin-1', 'Refund processed')

      expect(mockPrisma.productReport.updateMany).toHaveBeenCalledWith({
        where: { id: 'rep-1', resolvedAt: null },
        data: {
          resolvedAt: expect.any(Date),
          resolvedByUserId: 'admin-1',
          resolution: 'Refund processed',
        },
      })
      expect(success).toBe(true)
    })

    test('returns false when report was already resolved (updateMany count === 0)', async () => {
      mockPrisma.productReport.updateMany.mockResolvedValueOnce({ count: 0 })

      const success = await repository.resolveIfOpen('rep-1', 'admin-1', 'Refund processed')

      expect(success).toBe(false)
    })
  })
})
