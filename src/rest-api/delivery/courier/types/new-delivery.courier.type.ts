import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { LocationEntity } from 'src/domains/location/entities/location.entity'

export type NewDeliveryCourier = DeliveryEntity & {
  pickupLocation: LocationEntity
  dropoffLocation: LocationEntity
  // Spec 0112: read with the order's quote.
  weatherFee?: number
}
