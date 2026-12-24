import { EnumEventActor, EnumDeliveryEventSource, EnumDeliveryStatus, EnumDeliveryEventType } from '@prisma/types'
import { EventMessageParams } from 'src/shared-types/event-messages'

export interface IDeliveryEventCreateInput {
  actor: EnumEventActor
  eventSource: EnumDeliveryEventSource
  message: string | null
  // Spec 0054 (AC-4): the code and values the message was rendered from. Left out on a row with no message.
  messageCode?: string
  messageParams?: EventMessageParams
  newStatus: EnumDeliveryStatus | null
  oldStatus: EnumDeliveryStatus | null
  deliveryId: string
  transitionSuccessful: boolean
  type: EnumDeliveryEventType
  // Only for OFFERED and OFFER_EXPIRED (spec 0002); left out, the column stays null.
  courierId?: string | null
  // Spec 0107: the admin whose act wrote it. Left out by callers: the repository adds it (`withActingAdmin`).
  adminUserId?: string | null
  // When the event happened (spec 0009); left out, the column's default (now) applies.
  occurredAt?: Date
  // Spec 0063: an id chosen before the write (a cuid, the format Prisma makes), so the row can be looked up after an
  // error. Only writeWithEvent sets it; left out, Prisma makes one as before.
  id?: string
}
