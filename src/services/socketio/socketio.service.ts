import { Injectable, Logger } from '@nestjs/common'
import { SocketWithAuth } from './types/socket-with-auth.type'

@Injectable()
export class SocketIOService {
  private readonly logger = new Logger(SocketIOService.name)

  private readonly connectedClients: Map<string, SocketWithAuth> = new Map()

  handleConnection(socket: SocketWithAuth): void {
    const clientId = socket.id
    this.connectedClients.set(clientId, socket)

    this.logger.log(`Client connected: ${clientId}, userId: ${socket.userId}`)
  }

  handleDisconnect(socket: SocketWithAuth): void {
    const clientId = socket.id
    this.connectedClients.delete(clientId)

    this.logger.log(`Client disconnected: ${clientId}, userId: ${socket.userId}`)
  }

  publishMessage(channelName: string, messageName: string, message: any): void {
    const channel = this.getClientFromChannel(channelName)

    if (!channel) {
      // Normal, not an error: the rider is simply not connected right now (an app in the background,
      // a phone with no signal). Push or the next fetch brings the news (row 115). Debug lines are not
      // printed while the logger's level is 'info' (src/services/logger/index.ts), so this is hidden
      // unless that level is lowered (decision 115.2).
      this.logger.debug(`Channel ${channelName} not found`)
      return
      // throw new Error(`Channel ${channelName} not found`);
    }

    channel.emit(messageName, message)
    // Ids only: a delivery message carries the customer's phone, floor and doorbell (spec 0016, AC-12).
    this.logger.log(`Publishing message to channel ${channelName}: ${messageName}, delivery ${deliveryIdOf(message) ?? '-'}`)
  }

  // Spec 0013: closes every open connection of one user (an admin set a new password). The socket
  // handshake then refuses their old token, so the old phone cannot connect again.
  disconnectUser(userId: string): number {
    return this.disconnectWhere(userId, () => true)
  }

  // Spec 0117: every open connection of one rider except those opened with this sign in.
  disconnectOtherLogins(userId: string, keptLoginId: string): number {
    return this.disconnectWhere(userId, (client) => client.loginId !== keptLoginId)
  }

  private disconnectWhere(userId: string, closes: (client: SocketWithAuth) => boolean): number {
    let closed = 0
    this.connectedClients.forEach((client) => {
      if (client.userId === userId && closes(client)) {
        client.disconnect(true)
        closed += 1
      }
    })
    this.logger.log(`Disconnected ${closed} connection(s) of user ${userId}`)
    return closed
  }

  private getClientFromChannel(channelName: string): SocketWithAuth | null {
    let foundClient: SocketWithAuth | null = null

    this.connectedClients.forEach((client, clientId) => {
      if (client.channelNames.includes(channelName)) {
        foundClient = client
      }
    })

    return foundClient
  }
}

// The delivery a socket message is about, for the log line: `{ delivery: { id } }` or `{ deliveryId }`.
function deliveryIdOf(message: unknown): string | undefined {
  if (!message || typeof message !== 'object') return undefined
  const value = message as { delivery?: { id?: unknown }; deliveryId?: unknown }
  const id = value.delivery?.id ?? value.deliveryId
  return typeof id === 'string' ? id : undefined
}
