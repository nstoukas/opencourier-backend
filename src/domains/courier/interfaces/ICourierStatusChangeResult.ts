import { EnumCourierStatus } from '@prisma/types'

// What CourierRepository.changeStatus did (spec 0040): whether the status moved, and from what.
export interface ICourierStatusChangeResult {
  changed: boolean
  fromStatus: EnumCourierStatus
  // Spec 0066 (row 209): when the change was recorded (the CourierStatusChange row's time); absent when nothing changed.
  changedAt?: Date
}
