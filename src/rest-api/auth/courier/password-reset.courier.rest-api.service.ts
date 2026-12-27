import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common'
import { SignedInPhone } from 'src/domains/courier-login/signed-in-phone'
import { AuthDomainService } from 'src/domains/auth/auth.domain.service'
import { PasswordService } from 'src/domains/auth/password.service'
import {
  PasswordResetService,
  RESET_BY_EMAIL_OFF_MESSAGE,
  RESET_CODE_REFUSED_MESSAGE,
} from 'src/domains/auth/password-reset.service'
import { CourierCutOffService } from 'src/services/courier-cut-off/courier-cut-off.service'
import { UserInfoCourierDto } from './dtos/user-info.courier.dto'
import { EnumCourierAccountChangeKind } from '@prisma/types'
import { CourierAccountRepository } from 'src/persistence/repositories/courier-account.repository'
import { describeError, describeErrorForLog, errorSummaryForLog } from 'src/utils/errorForLog'

// The two public reset routes' work (row 17, spec 0039). It lives in the REST module rather than in
// AuthDomainModule, which is global and imported by the courier domain: the cut off pulls in sockets
// and delivery events, and keeping it out of the auth domain avoids a module cycle.
@Injectable()
export class PasswordResetCourierRestApiService {
  private readonly logger = new Logger(PasswordResetCourierRestApiService.name)

  constructor(
    private readonly passwordResetService: PasswordResetService,
    private readonly passwordService: PasswordService,
    private readonly authDomainService: AuthDomainService,
    private readonly courierCutOffService: CourierCutOffService,
    private readonly courierAccountRepository: CourierAccountRepository
  ) {}

  // AC-7 and AC-12. Answers at once; the lookup, the limits, the code and the mail run afterwards in
  // a promise nobody waits for, so neither the answer nor how long it takes depends on the email.
  forgotPassword(email: string): void {
    if (!this.passwordResetService.isAvailable()) {
      throw new ServiceUnavailableException(RESET_BY_EMAIL_OFF_MESSAGE)
    }
    // `void` marks the promise as deliberately not awaited. Errors after the rider is known are
    // logged with the user id inside sendCodeIfRider; this catch is for the lookup itself.
    void this.passwordResetService.sendCodeIfRider(email).catch((error: unknown) => {
      this.logger.error(`Password reset request failed before a rider was found: ${describeError(error)}`)
    })
  }

  // AC-10, in the spec's order: claim the code (it works once), save the new password and the time
  // older tokens stop working in one update, cut the other phones off, then answer like login.
  async resetPassword(
    email: string,
    code: string,
    password: string,
    phone: SignedInPhone = {}
  ): Promise<UserInfoCourierDto> {
    const { user, courier } = await this.passwordResetService.claimCode(email, code)

    const hashedPassword = await this.passwordService.hash(password)
    // `new Date()` is Node's clock, the one that signs each token's `iat` (spec 0013).
    const saved = await this.courierAccountRepository.setPassword(courier.id, user.id, hashedPassword, new Date(), {
      onlyIfActive: true,
      onlyIfEmail: user.email ?? undefined,
    })
    // Row 323: the rider left, or got another email, after the code was claimed. The answer a rider who left gets for any code.
    if (!saved) throw new BadRequestException(RESET_CODE_REFUSED_MESSAGE)
    await this.courierCutOffService.cutOff(courier)
    this.logger.log(`Courier ${courier.id} reset their password by email`)
    // Spec 0051 (AC-5, cross check 10): the rider's own record shows the change. Logged, never thrown:
    // the new password is already saved.
    try {
      await this.courierAccountRepository.record([
        {
          courierId: courier.id,
          actorUserId: null,
          actorIsRider: true,
          kind: EnumCourierAccountChangeKind.PASSWORD_CHANGED,
        },
      ])
    } catch (error) {
      this.logger.error(
        `Could not record the password change of courier ${courier.id}: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }

    // Issued after credentialsChangedAt, so this session survives the cut off it just caused.
    // Spec 0117: with the hash just saved, because `user` was read before it.
    const result = await this.authDomainService.openRiderSession(user, hashedPassword, phone)
    return new UserInfoCourierDto(result)
  }
}
