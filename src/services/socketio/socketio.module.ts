import { Global, Module } from '@nestjs/common'
import { SocketGateway } from './socketio.gateway'
import { SocketIOService } from './socketio.service'
import { AdminSocketGateway } from './admin-socket.gateway'
import { SocketIODispatcher } from './socketio.dispatcher'
import { WebsocketDispatcher } from '../websocket/models/WebsocketDispatcher'
import { useProvideClass } from 'src/core/utils/provider'

// @Global() makes this module's exports (the WebsocketDispatcher) injectable everywhere,
// so DeliveryEventService gets it without importing this module.
@Global()
@Module({
  providers: [useProvideClass(WebsocketDispatcher, SocketIODispatcher), SocketGateway, AdminSocketGateway, SocketIOService],
  exports: [SocketIOService, WebsocketDispatcher],
})
export class SocketIOModule {}
