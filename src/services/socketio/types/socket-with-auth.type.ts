import { EnumUserRole } from '@prisma/types'
import { Socket } from 'socket.io'
import { UserEntity } from 'src/domains/user/entities/user.entity'

export type AuthPayload = {
  userId: string
  email: string
  role: EnumUserRole[]
  user: UserEntity
  channelNames: string[]
  // Spec 0117: the rider's sign in this connection was opened with.
  loginId?: string
}

export type SocketWithAuth = Socket & AuthPayload
