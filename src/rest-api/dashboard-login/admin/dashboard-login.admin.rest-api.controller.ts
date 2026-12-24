import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import { EnumUserRole } from '@prisma/types'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { CurrentUser } from 'src/decorators/currentUser.decorator'
import { Roles } from 'src/decorators/roles.decorator'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import * as errors from 'src/errors'
import { DashboardLoginService } from 'src/services/dashboard-login/dashboard-login.service'
import { DashboardLoginAdminDto, DashboardLoginChangeAdminDto } from './dashboard-login.admin.dto'
import {
  DashboardLoginCreateAdminInput,
  DashboardLoginPasswordAdminInput,
  DashboardLoginRoleAdminInput,
} from './dashboard-login.admin.input'

// Spec 0108: the Logins page. Admins only: a dispatcher can't hand out access, or see who has it.
@swagger.ApiBearerAuth()
@swagger.ApiTags('dashboard-logins')
@swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
@common.Controller(`${ADMIN_API_V1_PREFIX}/dashboard-logins`)
export class DashboardLoginAdminRestApiController {
  constructor(private readonly dashboardLoginService: DashboardLoginService) {}

  @common.Get('')
  @swagger.ApiOkResponse({ type: [DashboardLoginAdminDto] })
  @swagger.ApiOperation({ summary: 'Every dashboard login, open ones first' })
  @Roles(EnumUserRole.ADMIN)
  async list(@CurrentUser() admin: UserEntity): Promise<DashboardLoginAdminDto[]> {
    const logins = await this.dashboardLoginService.list(admin)
    return logins.map((login) => new DashboardLoginAdminDto(login))
  }

  @common.Post('')
  @swagger.ApiBody({ type: DashboardLoginCreateAdminInput })
  @swagger.ApiCreatedResponse({ type: DashboardLoginAdminDto })
  @swagger.ApiConflictResponse({ description: 'The email is already used' })
  @swagger.ApiOperation({ summary: "Create an admin's or a dispatcher's login" })
  @Roles(EnumUserRole.ADMIN)
  async create(
    @common.Body() input: DashboardLoginCreateAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<DashboardLoginAdminDto> {
    return new DashboardLoginAdminDto(await this.dashboardLoginService.create(admin, input))
  }

  @common.Get(':id/changes')
  @swagger.ApiOkResponse({ type: [DashboardLoginChangeAdminDto] })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'What happened to a login, newest first' })
  @Roles(EnumUserRole.ADMIN)
  async changes(@common.Param('id') id: string): Promise<DashboardLoginChangeAdminDto[]> {
    const changes = await this.dashboardLoginService.changes(id)
    return changes.map((change) => new DashboardLoginChangeAdminDto(change))
  }

  @common.Post(':id/close')
  @common.HttpCode(200)
  @swagger.ApiOkResponse({ type: DashboardLoginAdminDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({ description: "Your own, already closed, or also a rider's or a restaurant's" })
  @swagger.ApiOperation({ summary: 'Close a login; its sessions stop at once' })
  @Roles(EnumUserRole.ADMIN)
  async close(@common.Param('id') id: string, @CurrentUser() admin: UserEntity): Promise<DashboardLoginAdminDto> {
    return new DashboardLoginAdminDto(await this.dashboardLoginService.close(admin, id))
  }

  @common.Post(':id/reopen')
  @common.HttpCode(200)
  @swagger.ApiBody({ type: DashboardLoginPasswordAdminInput })
  @swagger.ApiOkResponse({ type: DashboardLoginAdminDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({ description: "Your own, already open, or also a rider's or a restaurant's" })
  @swagger.ApiOperation({ summary: 'Reopen a closed login with a new password' })
  @Roles(EnumUserRole.ADMIN)
  async reopen(
    @common.Param('id') id: string,
    @common.Body() input: DashboardLoginPasswordAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<DashboardLoginAdminDto> {
    return new DashboardLoginAdminDto(await this.dashboardLoginService.reopen(admin, id, input.password))
  }

  @common.Put(':id/role')
  @swagger.ApiBody({ type: DashboardLoginRoleAdminInput })
  @swagger.ApiOkResponse({ type: DashboardLoginAdminDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({ description: "Your own, closed, the same role, or also a rider's or a restaurant's" })
  @swagger.ApiOperation({ summary: "Change a login's role; the person signs in again" })
  @Roles(EnumUserRole.ADMIN)
  async changeRole(
    @common.Param('id') id: string,
    @common.Body() input: DashboardLoginRoleAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<DashboardLoginAdminDto> {
    return new DashboardLoginAdminDto(await this.dashboardLoginService.changeRole(admin, id, input.role))
  }

  @common.Put(':id/password')
  @common.HttpCode(204)
  @swagger.ApiBody({ type: DashboardLoginPasswordAdminInput })
  @swagger.ApiNoContentResponse()
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({ description: "Your own, closed, or also a rider's or a restaurant's" })
  @swagger.ApiOperation({ summary: 'Set a new password for an open login; the person signs in again' })
  @Roles(EnumUserRole.ADMIN)
  async setPassword(
    @common.Param('id') id: string,
    @common.Body() input: DashboardLoginPasswordAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<void> {
    await this.dashboardLoginService.setPassword(admin, id, input.password)
  }
}
