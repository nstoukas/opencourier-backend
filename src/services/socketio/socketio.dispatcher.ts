import { Injectable, Logger } from '@nestjs/common'

import { WebsocketDispatcher } from '../../services/websocket/models/WebsocketDispatcher'
import { DeliveryCourierDto } from 'src/rest-api/delivery/courier/dtos/delivery.courier.dto'
import { SocketIOService } from './socketio.service'
import { AdminSocketGateway } from './admin-socket.gateway'
import {
  EnumDeliveryStatus,
  NotificationEventType,
  FoodOutcomeByDispatchMessage,
  DispatchStopNoticeMessage, CourierStatusChangedMessage, JobAcceptedByDispatchMessage, JobEditedMessage, JobFinishedByDispatchMessage, JobReadyUpdatedMessage, OfferEndedMessage, RemovalRequestDecidedMessage, SplitRequestDecidedMessage,
  ChatMessageToCourier, ChatMessageToDispatch, ChatReadByDispatchMessage, ChatThreadReadMessage,
  courierNotificationChannel,
} from 'src/shared-types/index'
import { describeErrorForLog, errorSummaryForLog } from 'src/utils/errorForLog'

@Injectable()
export class SocketIODispatcher extends WebsocketDispatcher {
  private readonly logger = new Logger(SocketIODispatcher.name)

  constructor(
    private readonly socketIOService: SocketIOService,
    private readonly adminSocketGateway: AdminSocketGateway
  ) {
    super()
  }

  // Riders' connections and admin pages alike (spec 0013): the chat's admins namespace carries every
  // rider's and restaurant's messages, so a cut off login must lose it at once too.
  disconnectUser(userId: string) {
    this.socketIOService.disconnectUser(userId)
    this.adminSocketGateway.disconnectUser(userId)
  }

  // Riders' connections only: an admin page of the same person is another login.
  disconnectOtherLogins(userId: string, keptLoginId: string) {
    this.socketIOService.disconnectOtherLogins(userId, keptLoginId)
  }

  async sendOfferToCourier(userId: string, delivery: DeliveryCourierDto) {
    const data = {
      delivery,
    }

    // Ids only: the delivery carries the customer's name and number (row 33 review).
    this.logger.log(`emitting offer of delivery ${delivery.id} to courier, channel: COURIER:${userId}`)

    await this.publishMessage(courierNotificationChannel(userId), NotificationEventType.NEW_DELIVERY_OFFER, data)
  }

  async dispatchDeliveryStatusUpdated(
    userId: string,
    oldStatus: EnumDeliveryStatus,
    newStatus: EnumDeliveryStatus,
    delivery: DeliveryCourierDto
  ) {
    const data = {
      delivery,
      oldStatus,
      newStatus,
    }

    // Ids and statuses only: the delivery carries the customer's name and number (row 33 review).
    this.logger.log(
      `emitting ${NotificationEventType.DELIVERY_STATUS_UPDATED} for delivery ${delivery.id} (${oldStatus} -> ${newStatus}), channel: COURIER:${userId}`
    )

    await this.publishMessage(courierNotificationChannel(userId), NotificationEventType.DELIVERY_STATUS_UPDATED, data)
  }

  async sendOfferEnded(userId: string, message: OfferEndedMessage) {
    this.logger.log(
      `emitting ${NotificationEventType.OFFER_ENDED} event to courier: ${JSON.stringify(message)}, channel: COURIER:${userId}`
    )

    await this.publishMessage(courierNotificationChannel(userId), NotificationEventType.OFFER_ENDED, message)
  }

  // Spec 0023. Logged by delivery id only (the message carries a business name and times).
  async sendJobReadyUpdated(userId: string, message: JobReadyUpdatedMessage) {
    this.logger.log(`emitting ${NotificationEventType.JOB_READY_UPDATED} for delivery ${message.deliveryId}`)
    await this.publishMessage(courierNotificationChannel(userId), NotificationEventType.JOB_READY_UPDATED, message)
  }

  // Row 164. Logged by delivery id only (the message carries a business name).
  async sendJobEdited(userId: string, message: JobEditedMessage) {
    this.logger.log(`emitting ${NotificationEventType.JOB_EDITED} for delivery ${message.deliveryId}`)
    await this.publishMessage(courierNotificationChannel(userId), NotificationEventType.JOB_EDITED, message)
  }

  // Row 368. Logged by delivery id only (the message carries a business name).
  async sendJobAcceptedByDispatch(userId: string, message: JobAcceptedByDispatchMessage) {
    this.logger.log(`emitting ${NotificationEventType.JOB_ACCEPTED_BY_DISPATCH} for delivery ${message.deliveryId}`)
    await this.publishMessage(
      courierNotificationChannel(userId),
      NotificationEventType.JOB_ACCEPTED_BY_DISPATCH,
      message
    )
  }

  // Spec 0055. Logged by delivery id only.
  async sendJobFinishedByDispatch(userId: string, message: JobFinishedByDispatchMessage) {
    this.logger.log(`emitting ${NotificationEventType.JOB_FINISHED_BY_DISPATCH} for delivery ${message.deliveryId}`)
    await this.publishMessage(
      courierNotificationChannel(userId),
      NotificationEventType.JOB_FINISHED_BY_DISPATCH,
      message
    )
  }

  // Spec 0081. Logged by delivery id only.
  async sendFoodOutcomeByDispatch(userId: string, message: FoodOutcomeByDispatchMessage) {
    this.logger.log(`emitting ${NotificationEventType.FOOD_OUTCOME_BY_DISPATCH} for delivery ${message.deliveryId}`)
    await this.publishMessage(
      courierNotificationChannel(userId),
      NotificationEventType.FOOD_OUTCOME_BY_DISPATCH,
      message
    )
  }

  // Spec 0047: logged by delivery id only; the admin's sentence is never logged.
  async sendSplitRequestDecided(userId: string, message: SplitRequestDecidedMessage) {
    this.logger.log(`emitting ${NotificationEventType.SPLIT_REQUEST_DECIDED} for delivery ${message.deliveryId}`)
    await this.publishMessage(courierNotificationChannel(userId), NotificationEventType.SPLIT_REQUEST_DECIDED, message)
  }

  // Spec 0035. Logged by delivery id only: the message carries dispatch's sentence.
  async sendRemovalRequestDecided(userId: string, message: RemovalRequestDecidedMessage) {
    this.logger.log(`emitting ${NotificationEventType.REMOVAL_REQUEST_DECIDED} for delivery ${message.deliveryId}`)
    await this.publishMessage(courierNotificationChannel(userId), NotificationEventType.REMOVAL_REQUEST_DECIDED, message)
  }

  // Row 207. Logged by stop id and kind only, never the rider.
  async sendDispatchStopNotice(userId: string, message: DispatchStopNoticeMessage) {
    this.logger.log(`emitting ${NotificationEventType.DISPATCH_STOP_CHANGED} (${message.kind}) for stop ${message.stopId}`)
    await this.publishMessage(courierNotificationChannel(userId), NotificationEventType.DISPATCH_STOP_CHANGED, message)
  }

  // Spec 0066 (row 209). This line logs the status only. SocketIOService logs the channel, so the rider's id, never more.
  async sendCourierStatusChanged(userId: string, message: CourierStatusChangedMessage) {
    this.logger.log(`emitting ${NotificationEventType.COURIER_STATUS_CHANGED} (${message.status})`)
    await this.publishMessage(courierNotificationChannel(userId), NotificationEventType.COURIER_STATUS_CHANGED, message)
  }

  // Spec 0034 (chat). Logged by message id only: the message carries what someone wrote.
  async sendChatMessageToCourier(userId: string, message: ChatMessageToCourier) {
    this.logger.log(`emitting ${NotificationEventType.CHAT_MESSAGE}, message ${message.message.id}`)
    await this.publishMessage(courierNotificationChannel(userId), NotificationEventType.CHAT_MESSAGE, message)
  }

  async sendChatReadByDispatch(userId: string, message: ChatReadByDispatchMessage) {
    this.logger.log(`emitting ${NotificationEventType.CHAT_READ_BY_DISPATCH}`)
    await this.publishMessage(courierNotificationChannel(userId), NotificationEventType.CHAT_READ_BY_DISPATCH, message)
  }

  sendChatMessageToDispatch(message: ChatMessageToDispatch) {
    this.logger.log(`emitting ${NotificationEventType.CHAT_MESSAGE} to dispatch, thread ${message.threadId}`)
    this.adminSocketGateway.emitToDispatch(NotificationEventType.CHAT_MESSAGE, message)
  }

  sendChatThreadRead(message: ChatThreadReadMessage) {
    this.adminSocketGateway.emitToDispatch(NotificationEventType.CHAT_THREAD_READ, message)
  }

  private async publishMessage(channelName: string, messageName: string, message: any) {
    try {
      await this.socketIOService.publishMessage(channelName, messageName, message)
    } catch (error) {
      this.logger.error(
        `There was a problem trying to publish a message to socketio channel ${channelName}: ${errorSummaryForLog(
          error
        )}`,
        describeErrorForLog(error).stack
      )
    }
  }
}
