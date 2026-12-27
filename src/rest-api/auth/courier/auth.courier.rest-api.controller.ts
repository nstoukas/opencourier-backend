import * as common from '@nestjs/common'
import { Body, Get, Post } from '@nestjs/common'
import { CountByAccount } from 'src/decorators/count-by-account.decorator'
import * as swagger from '@nestjs/swagger'
import { EnumUserRole } from '@prisma/types'
import { Public } from 'src/decorators/public.decorator'
import { COURIER_API_V1_PREFIX } from '../../../constants'
import { CurrentUser } from '../../../decorators/currentUser.decorator'
import { AuthDomainService } from '../../../domains/auth/auth.domain.service'
import { UserEntity } from '../../../domains/user/entities/user.entity'
import * as errors from '../../../errors'
import { UserInfoCourierDto } from './dtos/user-info.courier.dto'
import { EmailLoginCourierInput } from './queries/email-login.courier.input'
import { PrivateWithRefreshToken } from 'src/decorators/private-with-refresh-token.decorator'
import { Roles } from 'src/decorators/roles.decorator'
import { Request } from 'express'
import { UserWithCourierCourierDto } from './dtos/user-with-courier.courier.dto'
import { AblyTokenDto } from 'src/rest-api/common/dtos/ably-token.dto'
import { ForgotPasswordCourierInput } from './queries/forgot-password.courier.input'
import { ResetPasswordCourierInput } from './queries/reset-password.courier.input'
import { PasswordResetCourierRestApiService } from './password-reset.courier.rest-api.service'
import { CurrentUserCourier } from 'src/decorators/currentUserCourier.decorator'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { CurrentLoginId } from 'src/decorators/currentLoginId.decorator'
import { CourierLoginService } from 'src/services/courier-login/courier-login.service'
import { CourierAccountService } from 'src/services/courier-account/courier-account.service'
import { ChangePasswordCourierInput } from 'src/rest-api/courier-account/courier-account.dto'

@swagger.ApiBearerAuth()
@swagger.ApiTags('auth')
@common.Controller(`${COURIER_API_V1_PREFIX}/auth`)
export class AuthCourierRestApiController {
  constructor(
    private readonly authDomainService: AuthDomainService,
    private readonly passwordResetCourierRestApiService: PasswordResetCourierRestApiService,
    // Spec 0051. Optional only so tests that build the controller by hand keep compiling; Nest injects it.
    private readonly courierAccountService?: CourierAccountService,
    // Spec 0117. Optional for the same reason; Nest injects it.
    private readonly courierLoginService?: CourierLoginService
  ) {}

  @Public()
  @Post('login')
  @swagger.ApiBody({ type: EmailLoginCourierInput })
  @swagger.ApiOkResponse({ type: UserInfoCourierDto })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @CountByAccount()
  async login(@Body() body: EmailLoginCourierInput): Promise<UserInfoCourierDto> {
    // Refuses a login that is no rider's too.
    return new UserInfoCourierDto(await this.authDomainService.loginRider(body, body))
  }

  // Row 212: AuthMiddleware accepts a refresh token only at this method and path (`REFRESH_TOKENS_PATH`); a rename
  // here must change it there too, or every rider's refresh is refused.
  @Post('refresh-tokens')
  @PrivateWithRefreshToken()
  @swagger.ApiBody({ type: EmailLoginCourierInput })
  @swagger.ApiOkResponse({ type: UserInfoCourierDto })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @Roles(EnumUserRole.COURIER)
  async refreshTokens(@CurrentUser() user: UserEntity, @common.Req() req: Request): Promise<UserInfoCourierDto> {
    const result = await this.authDomainService.refreshTokens(user.id, req.headers['x-refresh-token']?.toString() || '')
    // The same answer as login: the new session and the user's id, email and roles, never the
    // whole user row (it carried the password hash and the API key; decision 66.12).
    return new UserInfoCourierDto(result)
  }

  // No public sign up: the co-op issues every rider's login from admin (spec 0013, AC-7).

  // Row 17 (spec 0039, AC-7): asks for a reset code by email. Always 202 with an empty body, so the
  // answer never says whether the email has an account; 400 for a malformed email and 503 when mail
  // is off both come before any lookup. `@HttpCode` replaces Nest's default 201 for a POST.
  @Public()
  @Post('forgot-password')
  @common.HttpCode(202)
  @swagger.ApiBody({ type: ForgotPasswordCourierInput })
  @swagger.ApiAcceptedResponse({ description: 'Always, whether or not the email belongs to a rider' })
  @swagger.ApiServiceUnavailableResponse({ description: 'Mail is not set up on this instance' })
  @CountByAccount()
  forgotPassword(@Body() body: ForgotPasswordCourierInput): void {
    this.passwordResetCourierRestApiService.forgotPassword(body.email)
  }

  // Row 17 (spec 0039, AC-10 and AC-11): sets a new password with the emailed code and logs the rider
  // in, signing out every other phone. Answers like login.
  @Public()
  @Post('reset-password')
  @common.HttpCode(200)
  @swagger.ApiBody({ type: ResetPasswordCourierInput })
  @swagger.ApiOkResponse({ type: UserInfoCourierDto })
  @swagger.ApiBadRequestResponse({ type: errors.BadRequestException })
  @CountByAccount()
  async resetPassword(@Body() body: ResetPasswordCourierInput): Promise<UserInfoCourierDto> {
    return this.passwordResetCourierRestApiService.resetPassword(body.email, body.code, body.password, body)
  }

  // Spec 0051 (AC-8, cross check 13): the rider's own password change. 400 for a wrong current password
  // (5 an hour at most) or the same password; on success, fresh tokens for this phone, like login.
  @Post('change-password')
  @common.HttpCode(200)
  @swagger.ApiBody({ type: ChangePasswordCourierInput })
  @swagger.ApiOkResponse({ type: UserInfoCourierDto })
  @swagger.ApiBadRequestResponse({ type: errors.BadRequestException })
  @Roles(EnumUserRole.COURIER)
  async changePassword(
    @CurrentUserCourier() courier: CourierEntity,
    @Body() body: ChangePasswordCourierInput,
    @CurrentLoginId() loginId: string
  ): Promise<UserInfoCourierDto> {
    if (!this.courierAccountService) throw new Error('CourierAccountService was not injected')
    return new UserInfoCourierDto(await this.courierAccountService.changeOwnPassword(courier, body, loginId))
  }

  // Spec 0117 (AC-11): this phone's sign in ends, and its offer alerts with it. The app forgets its tokens either way.
  @Post('logout')
  @common.HttpCode(204)
  @swagger.ApiNoContentResponse()
  @Roles(EnumUserRole.COURIER)
  async logout(@CurrentUserCourier() courier: CourierEntity, @CurrentLoginId() loginId: string): Promise<void> {
    if (!this.courierLoginService) throw new Error('CourierLoginService was not injected')
    await this.courierLoginService.logOut(courier, loginId)
  }

  @Get('me')
  @swagger.ApiOkResponse({ type: UserWithCourierCourierDto })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  async getMe(@CurrentUser() user: UserEntity): Promise<UserWithCourierCourierDto> {
    const data = await this.authDomainService.getMeWithCourier(user.id)
    return new UserWithCourierCourierDto(data.user, data.courier)
  }

  @common.Get('ably-token')
  @swagger.ApiOkResponse({ type: AblyTokenDto })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  async getAblyToken(@CurrentUser() user: UserEntity): Promise<AblyTokenDto> {
    const tokenRequest = await this.authDomainService.getAblyToken(user)
    return new AblyTokenDto(tokenRequest)
  }
}
