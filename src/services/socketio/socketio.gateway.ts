import { WebSocketGateway, OnGatewayConnection, WebSocketServer, OnGatewayDisconnect } from '@nestjs/websockets'
import { SocketIOService } from './socketio.service'
import { Logger } from '@nestjs/common'
import { CourierLoginRepository } from 'src/persistence/repositories/courier-login.repository'
import { errorSummaryForLog } from 'src/utils/errorForLog'
import { SocketWithAuth } from './types/socket-with-auth.type'

export const SOCKET_GATEWAY_NAMESPACE = 'couriers'

@WebSocketGateway({
  namespace: SOCKET_GATEWAY_NAMESPACE,
})
export class SocketGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  private server: SocketWithAuth

  private readonly logger = new Logger(SocketGateway.name)

  constructor(
    private readonly socketService: SocketIOService,
    private readonly courierLoginRepository: CourierLoginRepository
  ) {}

  // Spec 0117 (AC-6): a sign out closes the connections on the server's list. One that lands after the adapter's check but
  // before this phone is on the list would miss it, so the sign in is asked for once more, now that it is listed.
  async handleConnection(client: SocketWithAuth): Promise<void> {
    this.socketService.handleConnection(client)
    try {
      if (client.loginId && (await this.courierLoginRepository.exists(client.loginId, client.userId))) return
    } catch (error) {
      // Left open: the adapter let it in a moment ago, its requests are still checked, and the app does not reconnect by
      // itself after the server closes it, so a brief database fault would cost a rider their offers.
      this.logger.error(`Could not check the sign in of connection ${client.id}: ${errorSummaryForLog(error)}`)
      return
    }
    client.disconnect(true)
  }

  handleDisconnect(client: SocketWithAuth): void {
    this.socketService.handleDisconnect(client)
  }

  // @SubscribeMessage('events')
  // handleEvent(@MessageBody() data: string): void {
  // 	console.log(data);
  // }
}
