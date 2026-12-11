import { GeoPosition } from 'src/shared-types/index'

export interface ICourierMatcherInput {
  deliveryId?: string
  pickupLocation: GeoPosition
  dropoffLocation: GeoPosition
  // Every rider this delivery must not be offered to: its skip list and, since spec 0069, every rider an admin withdrew it from.
  rejectedCourierIds: string[]
  // Spec 0069 (AC-1): only the riders an admin withdrew it from, for the STATIC test matcher, which ignores the skip list.
  withdrawnCourierIds?: string[]
  // Spec 0043 (AC-5): the delivery's box units; the matcher offers it only to a rider with room.
  boxUnits?: number
}
