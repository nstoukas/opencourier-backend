import * as common from '@nestjs/common'
import { LanguageDto, LanguageInput } from 'src/rest-api/common/dtos/language.dto'
import { Body, Get, Post } from '@nestjs/common'
import { CountByAccount } from 'src/decorators/count-by-account.decorator'
import * as swagger from '@nestjs/swagger'
import { Throttle } from '@nestjs/throttler'
import { EnumUserRole } from '@prisma/types'
import { Public } from 'src/decorators/public.decorator'
import { Roles } from 'src/decorators/roles.decorator'
import { ADMIN_API_V1_PREFIX, OWN_PASSWORD_THROTTLE } from '../../../constants'
import { CurrentUser } from '../../../decorators/currentUser.decorator'
import { AuthDomainService } from '../../../domains/auth/auth.domain.service'
import { hasDashboardRole } from '../../../domains/user/dashboard-login'
import { UserEntity } from '../../../domains/user/entities/user.entity'
import * as errors from '../../../errors'
import { UserInfoAdminDto } from './dtos/user-info.admin.dto'
import { UserAdminDto } from './dtos/user.admin.dto'
import { DisplayNameAdminDto, DisplayNameAdminInput } from './dtos/display-name.admin.dto'
import { ADMIN_DISPLAY_NAME_MISSING_MESSAGE } from 'src/domains/user/admin-label'
import { DashboardLoginService } from 'src/services/dashboard-login/dashboard-login.service'
import { ChangePasswordAdminInput } from './queries/change-password.admin.input'
import { EmailLoginAdminInput } from './queries/email-login.admin.input'

@swagger.ApiBearerAuth()
@swagger.ApiTags('auth')
@common.Controller(`${ADMIN_API_V1_PREFIX}/auth`)
export class AuthAdminRestApiController {
  constructor(
    private readonly authDomainService: AuthDomainService,
    private readonly dashboardLoginService: DashboardLoginService
  ) {}

  @Public()
  @Post('login')
  @swagger.ApiBody({ type: EmailLoginAdminInput })
  @swagger.ApiOkResponse({ type: UserInfoAdminDto })
  @swagger.ApiOperation({ summary: 'Login as admin' })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @CountByAccount()
  async login(@Body() body: EmailLoginAdminInput): Promise<UserInfoAdminDto> {
    const result = await this.authDomainService.loginWithEmail(body)
    // Spec 0108: a dispatcher signs in here too.
    if (!hasDashboardRole(result.user)) {
      throw new errors.ForbiddenException('You are not allowed to login as admin')
    }
    return new UserInfoAdminDto(result)
  }

  @Get('me')
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  @swagger.ApiOkResponse({ type: UserAdminDto })
  @swagger.ApiOperation({ summary: 'Return current user data' })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  async getMe(@CurrentUser() user: UserEntity): Promise<UserAdminDto> {
    const me = await this.authDomainService.getMe(user.id)
    return new UserAdminDto(me)
  }

  // Spec 0054 (AC-2): saves the language chosen in the header's switch, so the next sign in (and mails)
  // use it. The web app keeps its own cookie too, for the first page before sign in.
  @common.Put('language')
  @swagger.ApiBody({ type: LanguageInput })
  @swagger.ApiOkResponse({ type: LanguageDto })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async setLanguage(@CurrentUser() user: UserEntity, @common.Body() body: LanguageInput): Promise<LanguageDto> {
    await this.authDomainService.setLanguage(user.id, body.language)
    return new LanguageDto(body.language)
  }

  // Spec 0108 (AC-18): your own password, for an admin and a dispatcher. The answer is a new session: this browser goes on
  // with it, and every older one is signed out.
  @common.Put('password')
  @Throttle(OWN_PASSWORD_THROTTLE)
  @swagger.ApiBody({ type: ChangePasswordAdminInput })
  @swagger.ApiOkResponse({ type: UserInfoAdminDto })
  @swagger.ApiForbiddenResponse({ description: 'The current password is not right' })
  @swagger.ApiConflictResponse({ description: "The login is also a rider's or a restaurant's" })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async changePassword(
    @CurrentUser() user: UserEntity,
    @common.Body() body: ChangePasswordAdminInput
  ): Promise<UserInfoAdminDto> {
    return new UserInfoAdminDto(await this.dashboardLoginService.changeOwnPassword(user, body))
  }

  // Row 268: the admin sets the name audit and history lines show for them (from the sidebar's name button).
  // Their own account only: the user comes from the token, never from the body.
  @common.Put('display-name')
  @swagger.ApiBody({ type: DisplayNameAdminInput })
  @swagger.ApiOkResponse({ type: DisplayNameAdminDto })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async setDisplayName(
    @CurrentUser() user: UserEntity,
    @common.Body() body: DisplayNameAdminInput
  ): Promise<DisplayNameAdminDto> {
    // The field is required: null or "" clears the name, but a body without it (a typo in the field name) is
    // refused with a coded sentence rather than clearing the name with a 200 (review ruling).
    if (body.displayName === undefined) throw new common.BadRequestException(ADMIN_DISPLAY_NAME_MISSING_MESSAGE)
    const stored = await this.authDomainService.setDisplayName(user.id, body.displayName)
    return new DisplayNameAdminDto(stored)
  }
}
