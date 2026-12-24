import { EnumProductReportKind, EnumProductReportSource, EnumUserRole } from '@prisma/types'
import { ROLES_KEY } from 'src/decorators/roles.decorator'
import { NotFoundException } from 'src/errors'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { ProductReportAdminRestApiController } from './product-report.admin.rest-api.controller'
import { ProductReportAdminDto } from './product-report.admin.dto'

describe('ProductReportAdminRestApiController (Spec 0032, AC-6, AC-7)', () => {
  let controller: ProductReportAdminRestApiController
  let mockProductReportDomainService: {
    listPage: jest.Mock
    resolve: jest.Mock
  }

  const adminUser = new UserEntity({
    id: 'user-admin-1',
    email: 'admin@coop.gr',
    role: [EnumUserRole.ADMIN],
  } as any)

  const mockReport = {
    id: 'rep-1',
    deliveryId: 'del-100',
    kind: EnumProductReportKind.WRONG_ITEM,
    source: EnumProductReportSource.COURIER,
    reporterUserId: 'user-courier-1',
    reporterEmail: 'courier@coop.gr',
    // Row 268: the reporter's display name (an admin's; null for a rider).
    reporterName: null,
    itemName: 'Salad',
    note: 'Wrong dressing',
    resolvedAt: null,
    resolvedByUserId: null,
    resolution: null,
    createdAt: new Date('2026-11-09T08:00:00.000Z'),
  }

  beforeEach(() => {
    mockProductReportDomainService = {
      listPage: jest.fn().mockResolvedValue({
        data: [mockReport],
        pagination: { totalItems: 1, totalPages: 1, currentPage: 1, perPage: 20 },
      }),
      resolve: jest.fn().mockResolvedValue({
        ...mockReport,
        resolvedAt: new Date('2026-11-09T08:30:00.000Z'),
        resolvedByUserId: 'user-admin-1',
        resolution: 'Credit issued',
      }),
    }

    controller = new ProductReportAdminRestApiController(mockProductReportDomainService as any)
  })

  describe('GET admin/v1/product-reports (AC-6)', () => {
    test('is for admins and dispatchers (spec 0108, AC-1)', () => {
      const roles = Reflect.getMetadata(ROLES_KEY, controller.list)
      expect(roles).toEqual([EnumUserRole.ADMIN, EnumUserRole.DISPATCHER])
    })

    test('defaults state to "open" when state query arg is not provided', async () => {
      const result = await controller.list({}, adminUser)

      expect(mockProductReportDomainService.listPage).toHaveBeenCalledWith('open', undefined, undefined)
      expect(result.data).toHaveLength(1)
      expect(result.data[0]).toBeInstanceOf(ProductReportAdminDto)
      expect(result.data[0]?.id).toBe('rep-1')
      expect(result.data[0]?.reporterEmail).toBe('courier@coop.gr')
      expect(result.pagination?.totalItems).toBe(1)
    })

    test('row 268: sends a reporting admin\'s display name beside the email', async () => {
      mockProductReportDomainService.listPage.mockResolvedValueOnce({
        data: [{ ...mockReport, reporterEmail: 'maria@coop.gr', reporterName: 'Maria' }],
        pagination: { totalItems: 1, totalPages: 1, currentPage: 1, perPage: 20 },
      })

      const result = await controller.list({}, adminUser)

      expect(result.data[0]?.reporterName).toBe('Maria')
      expect(result.data[0]?.reporterEmail).toBe('maria@coop.gr')
    })

    // Spec 0108 (AC-6): a rider's report carries their login email, which a dispatcher does not get.
    test("leaves a rider's login email out for a dispatcher, in the list and after resolving", async () => {
      const dispatcher = new UserEntity({ id: 'user-disp-1', role: [EnumUserRole.DISPATCHER] } as any)

      const listed = await controller.list({}, dispatcher)
      const resolved = await controller.resolve('rep-1', {}, dispatcher)

      expect(listed.data[0]?.reporterEmail).toBeNull()
      expect(resolved?.reporterEmail).toBeNull()
    })

    test.each(['open', 'resolved', 'all'] as const)(
      'passes state="%s", page, and perPage to domain service',
      async (state) => {
        await controller.list({ state, page: 2, perPage: 15 }, adminUser)

        expect(mockProductReportDomainService.listPage).toHaveBeenCalledWith(state, 2, 15)
      }
    )
  })

  describe('POST admin/v1/product-reports/:id/resolve (AC-7)', () => {
    test('is for admins and dispatchers (spec 0108, AC-1)', () => {
      const roles = Reflect.getMetadata(ROLES_KEY, controller.resolve)
      expect(roles).toEqual([EnumUserRole.ADMIN, EnumUserRole.DISPATCHER])
    })

    test('resolves product report and returns ProductReportAdminDto', async () => {
      const result = await controller.resolve('rep-1', { resolution: 'Credit issued' }, adminUser)

      expect(mockProductReportDomainService.resolve).toHaveBeenCalledWith('rep-1', 'user-admin-1', 'Credit issued')
      expect(result).toBeInstanceOf(ProductReportAdminDto)
      expect(result?.resolvedAt).toBeInstanceOf(Date)
      expect(result?.resolution).toBe('Credit issued')
    })

    test('handles resolve with no resolution provided', async () => {
      await controller.resolve('rep-1', {}, adminUser)

      expect(mockProductReportDomainService.resolve).toHaveBeenCalledWith('rep-1', 'user-admin-1', undefined)
    })

    test('throws NotFoundException when report is not found', async () => {
      mockProductReportDomainService.resolve.mockRejectedValueOnce(
        new NotFoundException('Product report not found')
      )

      await expect(
        controller.resolve('unknown-rep', { resolution: 'Done' }, adminUser)
      ).rejects.toThrow(new NotFoundException('Product report not found'))
    })
  })
})
