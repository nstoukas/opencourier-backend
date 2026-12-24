import { Injectable, Logger } from '@nestjs/common'
import { AdminHistoryFilter, AdminHistoryRow, DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { DeliveryEventEntity } from './entities/delivery-event.entity'

@Injectable()
export class DeliveryEventDomainService {
  private readonly logger = new Logger(DeliveryEventDomainService.name)
  constructor(private deliveryEventRepository: DeliveryEventRepository) {}

  async getEventHistoryForDelivery(deliveryId: string): Promise<DeliveryEventEntity[]> {
    return this.deliveryEventRepository.findManyByDeliveryId(deliveryId)
  }

  // Spec 0107 (AC-10): one page of what admins did, and whether older lines exist. One more row than the page is read
  // to know that, so nothing is counted (AC-11).
  async adminHistory(filter: AdminHistoryFilter, perPage: number): Promise<{ rows: AdminHistoryRow[]; hasMore: boolean }> {
    const found = await this.deliveryEventRepository.findAdminHistory(filter, perPage + 1)
    return { rows: found.slice(0, perPage), hasMore: found.length > perPage }
  }
}
