import { DeliveryPartnerRestApiController } from './delivery.partner.rest-api.controller'
import { DeliveryPartnerRestApiService } from './delivery.partner.rest-api.service'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { EnumDeliveryStatus } from '@prisma/types'

describe('DeliveryPartnerRestApiController (Spec 0017, AC-2 & AC-3)', () => {
  let controller: DeliveryPartnerRestApiController
  let mockDeliveryPartnerRestApiService: jest.Mocked<DeliveryPartnerRestApiService>

  const mockPartner = new PartnerEntity({ id: 'partner-nosh' } as any)

  beforeEach(() => {
    mockDeliveryPartnerRestApiService = {
      getManyByPartnerId: jest.fn(),
      getByIdWithRelations: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      cancel: jest.fn(),
    } as any

    controller = new DeliveryPartnerRestApiController(mockDeliveryPartnerRestApiService)
  })

  describe('listDeliveries (Spec 0017, AC-2)', () => {
    it('returns DeliveryPartnerPaginatedDto carrying historyDays from getManyByPartnerId', async () => {
      const mockResult = {
        data: [
          new DeliveryEntity({
            id: 'del-1',
            status: EnumDeliveryStatus.ACCEPTED,
            pickupLocationId: 'loc-1',
            dropoffLocationId: 'loc-2',
            pickupLocation: { id: 'loc-1' } as any,
            dropoffLocation: { id: 'loc-2' } as any,
            createdAt: new Date(),
            updatedAt: new Date(),
          } as any),
        ],
        historyDays: 30,
        pagination: undefined,
      }
      mockDeliveryPartnerRestApiService.getManyByPartnerId.mockResolvedValue(mockResult as any)

      const dto = await controller.listDeliveries({ page: 1, perPage: 10 }, mockPartner)

      expect(mockDeliveryPartnerRestApiService.getManyByPartnerId).toHaveBeenCalledWith(
        'partner-nosh',
        1,
        10
      )
      expect(dto.historyDays).toBe(30)
      expect(dto.data).toHaveLength(1)
      expect(dto.data[0]?.id).toBe('del-1')
    })
  })
})
