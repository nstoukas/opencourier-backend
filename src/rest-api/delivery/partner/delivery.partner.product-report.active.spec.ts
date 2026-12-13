import { ConflictException, ExecutionContext, ForbiddenException, RequestMethod } from '@nestjs/common'
import { METHOD_METADATA, PATH_METADATA, ROUTE_ARGS_METADATA } from '@nestjs/common/constants'
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum'
import {
  EnumDeliveryStatus,
  EnumProductReportKind,
  EnumProductReportSource,
  EnumUserRole,
} from '@prisma/types'
import { PARTNER_API_V1_PREFIX } from 'src/constants'
import { IS_API_KEY_AUTH } from 'src/decorators/api-key-auth.decorator'
import { ROLES_KEY } from 'src/decorators/roles.decorator'
import { DeliveryNotFoundException } from 'src/errors'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { DeliveryPartnerRestApiController } from './delivery.partner.rest-api.controller'
import { DeliveryPartnerRestApiService } from './delivery.partner.rest-api.service'
import { ProductReportPartnerDto } from './dtos/product-report.partner.dto'

describe('Partner Product Report (Spec 0032, AC-3, AC-8)', () => {
  let controller: DeliveryPartnerRestApiController
  let service: DeliveryPartnerRestApiService
  let mockDeliveryDomainService: {
    getById: jest.Mock
  }
  let mockProductReportDomainService: {
    refuseUnlessPartnerMayReport: jest.Mock
    report: jest.Mock
    listForDeliveryFromPartner: jest.Mock
  }
  let mockConfigDomainService: {
    instanceConfig: {
      getRestaurantHistoryDays: jest.Mock
    }
  }
  let mockDeliveryPartnerRestApiService: {
    reportProduct: jest.Mock
    listProductReports: jest.Mock
  }

  const partnerId = 'partner-nosh'
  const mockPartner = new PartnerEntity({
    id: partnerId,
    userId: 'user-partner-1',
  } as any)

  const mockDeliveryDelivered = new DeliveryEntity({
    id: 'del-100',
    partnerId,
    status: EnumDeliveryStatus.DROPPED_OFF,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as any)

  const mockReportInput = {
    kind: EnumProductReportKind.MISSING_ITEM,
    itemName: 'Sprite',
    note: 'Drink was missing',
  }

  const mockCreatedReport = {
    id: 'rep-partner-1',
    deliveryId: 'del-100',
    kind: EnumProductReportKind.MISSING_ITEM,
    source: EnumProductReportSource.PARTNER,
    reporterUserId: 'user-partner-1',
    itemName: 'Sprite',
    note: 'Drink was missing',
    resolvedAt: null,
    resolvedByUserId: null,
    resolution: null,
    createdAt: new Date(),
  }

  beforeEach(() => {
    mockDeliveryDomainService = {
      getById: jest.fn().mockResolvedValue(mockDeliveryDelivered),
    }

    mockProductReportDomainService = {
      refuseUnlessPartnerMayReport: jest.fn(),
      report: jest.fn().mockResolvedValue(mockCreatedReport),
      listForDeliveryFromPartner: jest.fn().mockResolvedValue([mockCreatedReport]),
    }

    mockConfigDomainService = {
      instanceConfig: {
        getRestaurantHistoryDays: jest.fn().mockResolvedValue(30),
      },
    }

    service = new DeliveryPartnerRestApiService(
      {} as any,
      mockDeliveryDomainService as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      mockConfigDomainService as any,
      {} as any,
      mockProductReportDomainService as any
    )

    mockDeliveryPartnerRestApiService = {
      reportProduct: jest.fn().mockResolvedValue(mockCreatedReport),
      listProductReports: jest.fn().mockResolvedValue([mockCreatedReport]),
    }

    controller = new DeliveryPartnerRestApiController(
      mockDeliveryPartnerRestApiService as any,
      {} as any
    )
  })

  describe('controller endpoint', () => {
    test('is protected with PARTNER role', () => {
      const roles = Reflect.getMetadata(ROLES_KEY, controller.reportProduct)
      expect(roles).toEqual([EnumUserRole.PARTNER])
    })

    test('calls service.reportProduct and returns { id }', async () => {
      const result = await controller.reportProduct('del-100', mockReportInput, mockPartner)

      expect(mockDeliveryPartnerRestApiService.reportProduct).toHaveBeenCalledWith(
        'del-100',
        mockPartner,
        mockReportInput
      )
      expect(result).toEqual({ id: 'rep-partner-1' })
    })
  })

  describe('service reportProduct (AC-3)', () => {
    test('succeeds for own delivered order (DROPPED_OFF)', async () => {
      const result = await service.reportProduct('del-100', mockPartner, mockReportInput)

      expect(mockDeliveryDomainService.getById).toHaveBeenCalledWith('del-100')
      expect(mockProductReportDomainService.refuseUnlessPartnerMayReport).toHaveBeenCalledWith(
        EnumDeliveryStatus.DROPPED_OFF
      )
      expect(mockProductReportDomainService.report).toHaveBeenCalledWith(
        mockDeliveryDelivered,
        EnumProductReportSource.PARTNER,
        'user-partner-1',
        mockReportInput
      )
      expect(result).toEqual(mockCreatedReport)
    })

    test('AC-3: throws 404 when delivery belongs to another restaurant', async () => {
      const otherPartnerDelivery = new DeliveryEntity({
        id: 'del-100',
        partnerId: 'other-partner-id',
        status: EnumDeliveryStatus.DROPPED_OFF,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any)
      mockDeliveryDomainService.getById.mockResolvedValueOnce(otherPartnerDelivery)

      await expect(service.reportProduct('del-100', mockPartner, mockReportInput)).rejects.toThrow(
        new DeliveryNotFoundException('Delivery not found')
      )

      expect(mockProductReportDomainService.report).not.toHaveBeenCalled()
    })

    test('AC-3: throws 404 when delivery is outside the history window', async () => {
      const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000) // 40 days ago
      const oldDelivery = new DeliveryEntity({
        id: 'del-100',
        partnerId,
        status: EnumDeliveryStatus.DROPPED_OFF,
        createdAt: oldDate,
        updatedAt: oldDate,
      } as any)
      mockDeliveryDomainService.getById.mockResolvedValueOnce(oldDelivery)

      await expect(service.reportProduct('del-100', mockPartner, mockReportInput)).rejects.toThrow(
        new DeliveryNotFoundException('This order is older than 30 days. The co-op can look it up for you.')
      )

      expect(mockProductReportDomainService.report).not.toHaveBeenCalled()
    })

    test('AC-3: throws 409 Conflict when delivery is not yet delivered (e.g. COURIER_ARRIVED_AT_DROPOFF_LOCATION or ACCEPTED)', async () => {
      const activeDelivery = new DeliveryEntity({
        id: 'del-100',
        partnerId,
        status: EnumDeliveryStatus.COURIER_ARRIVED_AT_DROPOFF_LOCATION,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any)
      mockDeliveryDomainService.getById.mockResolvedValueOnce(activeDelivery)
      mockProductReportDomainService.refuseUnlessPartnerMayReport.mockImplementationOnce(() => {
        throw new ConflictException('You can report this once the order is delivered.')
      })

      await expect(service.reportProduct('del-100', mockPartner, mockReportInput)).rejects.toThrow(
        new ConflictException('You can report this once the order is delivered.')
      )

      expect(mockProductReportDomainService.report).not.toHaveBeenCalled()
    })

    test('throws 403 ForbiddenException when partner has no userId', async () => {
      const partnerWithoutUser = new PartnerEntity({
        id: partnerId,
        userId: null,
      } as any)

      await expect(service.reportProduct('del-100', partnerWithoutUser, mockReportInput)).rejects.toThrow(
        new ForbiddenException('This restaurant has no sign in.')
      )

      expect(mockProductReportDomainService.report).not.toHaveBeenCalled()
    })

    test('AC-8: does not write any charge, pay, or status change', async () => {
      await service.reportProduct('del-100', mockPartner, mockReportInput)

      expect(mockProductReportDomainService.report).toHaveBeenCalledWith(
        expect.objectContaining({ status: EnumDeliveryStatus.DROPPED_OFF }),
        EnumProductReportSource.PARTNER,
        'user-partner-1',
        mockReportInput
      )
    })
  })

  describe('GET :deliveryId/product-reports controller endpoint (Row 247)', () => {
    const allowedDtoKeys = ['createdAt', 'id', 'itemName', 'kind', 'note', 'resolved', 'resolvedAt']

    test('is GET api/partner/v1/deliveries/:deliveryId/product-reports with PARTNER role and ApiKeyAuth', () => {
      // NestJS stores decorator settings as Reflect metadata on the controller class and handler method.
      const controllerPath = Reflect.getMetadata(PATH_METADATA, DeliveryPartnerRestApiController)
      const handlerPath = Reflect.getMetadata(PATH_METADATA, controller.listProductReports)
      const method = Reflect.getMetadata(METHOD_METADATA, controller.listProductReports)
      const roles = Reflect.getMetadata(ROLES_KEY, controller.listProductReports)
      const isApiKeyAuth = Reflect.getMetadata(IS_API_KEY_AUTH, controller.listProductReports)

      expect(controllerPath).toBe(`${PARTNER_API_V1_PREFIX}/deliveries`)
      expect(handlerPath).toBe(':deliveryId/product-reports')
      expect(method).toBe(RequestMethod.GET)
      expect(roles).toEqual([EnumUserRole.PARTNER])
      expect(isApiKeyAuth).toBe(true)
    })

    test('reads deliveryId from route param and partner from @CurrentUserPartner (never the request body or query)', () => {
      // ROUTE_ARGS_METADATA describes which NestJS parameter decorator populates each handler argument.
      const routeArgs = Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        DeliveryPartnerRestApiController,
        'listProductReports'
      ) as Record<
        string,
        { index: number; data?: string; factory?: (data: unknown, ctx: ExecutionContext) => unknown }
      >

      const deliveryIdParam = Object.entries(routeArgs).find(
        ([key, arg]) => key.startsWith(`${RouteParamtypes.PARAM}:`) && arg.index === 0
      )
      expect(deliveryIdParam).toBeDefined()
      expect(deliveryIdParam![1].data).toBe('deliveryId')

      const partnerArg = Object.entries(routeArgs).find(
        ([key, arg]) => key.includes('__customRouteArgs__') && arg.index === 1
      )
      expect(partnerArg).toBeDefined()

      // Running the custom decorator factory proves it reads req.currentPartner, ignoring forged ids.
      const ctx = {
        getType: () => 'http',
        switchToHttp: () => ({
          getRequest: () => ({
            currentPartner: mockPartner,
            params: { partnerId: 'forged-partner' },
            query: { partnerId: 'forged-partner' },
            body: { partnerId: 'forged-partner' },
          }),
        }),
      } as unknown as ExecutionContext
      expect(partnerArg![1].factory!(undefined, ctx)).toBe(mockPartner)
    })

    test('passes partner.id from @CurrentUserPartner and maps rows to ProductReportPartnerDto without resolution or internal ids', async () => {
      const newerResolvedAt = new Date('2026-12-12T12:00:00.000Z')
      const newerReport = {
        ...mockCreatedReport,
        id: 'rep-newer',
        kind: EnumProductReportKind.WRONG_ITEM,
        itemName: 'Moussaka',
        note: 'Sent pastitsio instead',
        createdAt: new Date('2026-12-12T11:00:00.000Z'),
        resolvedAt: newerResolvedAt,
        resolvedByUserId: 'admin-secret-9',
        resolution: 'Admin private note: rider Yannis called customer',
      }
      const olderOpenReport = {
        ...mockCreatedReport,
        id: 'rep-older',
        kind: EnumProductReportKind.MISSING_ITEM,
        itemName: 'Sprite',
        note: null,
        createdAt: new Date('2026-12-12T10:00:00.000Z'),
        resolvedAt: null,
        resolvedByUserId: null,
        resolution: null,
      }
      mockDeliveryPartnerRestApiService.listProductReports.mockResolvedValueOnce([
        newerReport,
        olderOpenReport,
      ])

      const result = await controller.listProductReports('del-100', mockPartner)

      expect(mockDeliveryPartnerRestApiService.listProductReports).toHaveBeenCalledWith(
        'del-100',
        partnerId
      )
      expect(result).toHaveLength(2)
      expect(result[0]).toBeInstanceOf(ProductReportPartnerDto)
      expect(result[1]).toBeInstanceOf(ProductReportPartnerDto)

      expect(Object.keys(result[0]!).sort()).toEqual(allowedDtoKeys)
      expect(Object.keys(result[1]!).sort()).toEqual(allowedDtoKeys)

      expect(result[0]).toEqual(
        expect.objectContaining({
          id: 'rep-newer',
          kind: EnumProductReportKind.WRONG_ITEM,
          itemName: 'Moussaka',
          note: 'Sent pastitsio instead',
          resolved: true,
          resolvedAt: newerResolvedAt,
        })
      )
      expect(result[1]).toEqual(
        expect.objectContaining({
          id: 'rep-older',
          kind: EnumProductReportKind.MISSING_ITEM,
          itemName: 'Sprite',
          note: null,
          resolved: false,
          resolvedAt: null,
        })
      )

      const serialized = JSON.stringify(result)
      expect(serialized).not.toContain('Admin private note')
      expect(serialized).not.toContain('Yannis')
      expect(serialized).not.toContain('admin-secret-9')
      expect(serialized).not.toContain('user-partner-1')
    })

    test('returns an empty array when the order has no partner reports', async () => {
      mockDeliveryPartnerRestApiService.listProductReports.mockResolvedValueOnce([])

      const result = await controller.listProductReports('del-100', mockPartner)

      expect(result).toEqual([])
    })

    test('propagates 404 when the service refuses visibility', async () => {
      mockDeliveryPartnerRestApiService.listProductReports.mockRejectedValueOnce(
        new DeliveryNotFoundException('Delivery not found')
      )

      await expect(controller.listProductReports('del-other', mockPartner)).rejects.toThrow(
        new DeliveryNotFoundException('Delivery not found')
      )
    })
  })

  describe('service listProductReports (Row 247)', () => {
    test('returns the restaurant own partner reports for its own order within the history period', async () => {
      const result = await service.listProductReports('del-100', partnerId)

      expect(mockDeliveryDomainService.getById).toHaveBeenCalledWith('del-100')
      expect(mockConfigDomainService.instanceConfig.getRestaurantHistoryDays).toHaveBeenCalled()
      expect(mockProductReportDomainService.listForDeliveryFromPartner).toHaveBeenCalledWith(
        'del-100',
        partnerId
      )
      expect(result).toEqual([mockCreatedReport])
    })

    test('allows listing reports on an own open order even if it is older than restaurantHistoryDays', async () => {
      const oldDate = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000)
      const oldOpenDelivery = new DeliveryEntity({
        id: 'del-open-old',
        partnerId,
        status: EnumDeliveryStatus.ACCEPTED,
        createdAt: oldDate,
        updatedAt: oldDate,
      } as any)
      mockDeliveryDomainService.getById.mockResolvedValueOnce(oldOpenDelivery)
      mockProductReportDomainService.listForDeliveryFromPartner.mockResolvedValueOnce([])

      const result = await service.listProductReports('del-open-old', partnerId)

      expect(mockProductReportDomainService.listForDeliveryFromPartner).toHaveBeenCalledWith(
        'del-open-old',
        partnerId
      )
      expect(result).toEqual([])
    })

    test('throws 404 and never reads reports when delivery belongs to another restaurant', async () => {
      const foreignDelivery = new DeliveryEntity({
        id: 'del-100',
        partnerId: 'other-partner-id',
        status: EnumDeliveryStatus.DROPPED_OFF,
        createdAt: new Date(),
        updatedAt: new Date(),
      } as any)
      mockDeliveryDomainService.getById.mockResolvedValueOnce(foreignDelivery)

      await expect(service.listProductReports('del-100', partnerId)).rejects.toThrow(
        new DeliveryNotFoundException('Delivery not found')
      )

      expect(mockProductReportDomainService.listForDeliveryFromPartner).not.toHaveBeenCalled()
    })

    test('throws 404 and never reads reports when delivery id does not exist', async () => {
      mockDeliveryDomainService.getById.mockResolvedValueOnce(null)

      await expect(service.listProductReports('del-missing', partnerId)).rejects.toThrow(
        new DeliveryNotFoundException('Delivery not found')
      )

      expect(mockProductReportDomainService.listForDeliveryFromPartner).not.toHaveBeenCalled()
    })

    test.each([
      EnumDeliveryStatus.DROPPED_OFF,
      EnumDeliveryStatus.CANCELED,
      EnumDeliveryStatus.FAILED,
    ])(
      'throws 404 with history period sentence and never reads reports for own ended (%s) order past restaurantHistoryDays',
      async (endedStatus) => {
        // 31 days old against a 30-day history window
        const pastWindowDate = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000)
        const oldEndedDelivery = new DeliveryEntity({
          id: 'del-old',
          partnerId,
          status: endedStatus,
          createdAt: pastWindowDate,
          updatedAt: pastWindowDate,
        } as any)
        mockDeliveryDomainService.getById.mockResolvedValueOnce(oldEndedDelivery)

        await expect(service.listProductReports('del-old', partnerId)).rejects.toThrow(
          new DeliveryNotFoundException('This order is older than 30 days. The co-op can look it up for you.')
        )

        expect(mockProductReportDomainService.listForDeliveryFromPartner).not.toHaveBeenCalled()
      }
    )

    test('enforces a custom configured restaurantHistoryDays period (e.g. 7 days)', async () => {
      mockConfigDomainService.instanceConfig.getRestaurantHistoryDays.mockResolvedValueOnce(7)
      const tenDaysAgo = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000)
      const oldEndedDelivery = new DeliveryEntity({
        id: 'del-10d',
        partnerId,
        status: EnumDeliveryStatus.DROPPED_OFF,
        createdAt: tenDaysAgo,
        updatedAt: tenDaysAgo,
      } as any)
      mockDeliveryDomainService.getById.mockResolvedValueOnce(oldEndedDelivery)

      await expect(service.listProductReports('del-10d', partnerId)).rejects.toThrow(
        new DeliveryNotFoundException('This order is older than 7 days. The co-op can look it up for you.')
      )

      expect(mockProductReportDomainService.listForDeliveryFromPartner).not.toHaveBeenCalled()
    })
  })
})
