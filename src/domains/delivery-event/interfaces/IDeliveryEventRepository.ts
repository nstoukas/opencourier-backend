import { IDeliveryEventCreateInput } from './IDeliveryEventCreateInput'
import { DeliveryEventEntity } from '../entities/delivery-event.entity'

export interface IDeliveryEventRepository {
  create(data: IDeliveryEventCreateInput): Promise<DeliveryEventEntity>
  // Spec 0063: whether the row with this id exists (a committed write's event).
  existsById(id: string): Promise<boolean>
  findManyByDeliveryId(deliveryId: string): Promise<DeliveryEventEntity[]>
  // When the latest successful job step of a delivery happened, or null (spec 0009, AC-7).
  findLatestJobStepOccurredAt(deliveryId: string): Promise<Date | null>
}
