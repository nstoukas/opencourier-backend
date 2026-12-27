import { ConflictException, Injectable, Logger } from '@nestjs/common'
import { CourierLogin } from '@prisma/types'
import { SIGN_OUT_DURING_SOS_MESSAGE } from 'src/domains/auth/credentials-change'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { SignedOutException } from 'src/errors'
import { CourierLoginRepository } from 'src/persistence/repositories/courier-login.repository'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { describeErrorForLog, errorSummaryForLog } from 'src/utils/errorForLog'

// AC-2: the most phones one answer names. The total beside them counts them all.
export const SIGNED_IN_PHONES_SHOWN = 50

// Spec 0117: a rider sees the phones signed in to their own account and signs out the others. The rider and the phone in
// their hand always come from their token, never from the request. No admin route uses this. Logs ids and counts, never a
// phone's model.
@Injectable()
export class CourierLoginService {
  private readonly logger = new Logger(CourierLoginService.name)

  constructor(
    private readonly logins: CourierLoginRepository,
    private readonly websocketDispatcher: WebsocketDispatcher
  ) {}

  async list(courier: CourierEntity, thisLoginId: string): Promise<{ total: number; logins: CourierLogin[] }> {
    return this.logins.list(courier.id, thisLoginId, new Date(), SIGNED_IN_PHONES_SHOWN)
  }

  // AC-5 to AC-8, AC-19. Answers how many phones were signed out.
  async signOutOthers(courier: CourierEntity, thisLoginId: string): Promise<number> {
    const result = await this.logins.signOutOthers(courier.id, thisLoginId)
    if (result.outcome === 'SIGNED_OUT') throw new SignedOutException()
    if (result.outcome === 'IN_SOS') throw new ConflictException(SIGN_OUT_DURING_SOS_MESSAGE)
    // Logged, never thrown: the sign ins are gone, so those phones are refused at their next request anyway.
    try {
      await this.websocketDispatcher.disconnectOtherLogins(courier.userId, thisLoginId)
    } catch (error) {
      this.logger.error(
        `Could not close the other connections of courier ${courier.id}: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }
    this.logger.log(`Courier ${courier.id} signed out ${result.signedOut} other phone(s)`)
    return result.signedOut
  }

  // AC-11.
  async logOut(courier: CourierEntity, thisLoginId: string): Promise<void> {
    await this.logins.close(courier.id, thisLoginId)
  }
}
