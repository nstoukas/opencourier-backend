import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import { EnumDataRequestStatus, EnumUserRole } from '@prisma/types'
import type { Response } from 'express'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { CurrentUser } from 'src/decorators/currentUser.decorator'
import { Roles } from 'src/decorators/roles.decorator'
import { DataRequestService } from 'src/domains/privacy/data-request.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import * as errors from 'src/errors'
import {
  DataRequestAdminDto,
  DataRequestCloseAdminInput,
  DataRequestDetailsAdminDto,
  DataRequestDueAdminDto,
  DataRequestErasedAdminDto,
  DataRequestEraseAdminInput,
  DataRequestListAdminArgs,
  DataRequestOpenAdminInput,
  DataRequestPageAdminDto,
} from './data-request.admin.dto'

const DEFAULT_PER_PAGE = 25

// Spec 0078 (AC-13 to AC-20): people's requests about their data. Only admins reach it, and every act is recorded with
// the admin who did it. Nothing about a person can be looked up here without opening a request first.
@swagger.ApiBearerAuth()
@swagger.ApiTags('privacy')
@common.Controller(`${ADMIN_API_V1_PREFIX}/data-requests`)
export class DataRequestAdminRestApiController {
  constructor(private readonly dataRequestService: DataRequestService) {}

  @common.Get()
  @swagger.ApiOkResponse({ type: DataRequestPageAdminDto })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'Open requests by due date, or closed ones, newest first' })
  @Roles(EnumUserRole.ADMIN)
  async list(@common.Query() args: DataRequestListAdminArgs): Promise<DataRequestPageAdminDto> {
    const page = args.page ?? 1
    const perPage = args.perPage ?? DEFAULT_PER_PAGE
    const { rows, total } = await this.dataRequestService.list(args.status ?? EnumDataRequestStatus.OPEN, page, perPage)
    return { data: rows.map((row) => new DataRequestAdminDto(row)), total, page, perPage }
  }

  // Declared before `:id`, so "due" is never read as an id.
  @common.Get('due')
  @swagger.ApiOkResponse({ type: DataRequestDueAdminDto })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'How many open requests are due within 7 days, and how many are overdue' })
  @Roles(EnumUserRole.ADMIN)
  async due(): Promise<DataRequestDueAdminDto> {
    return this.dataRequestService.countDue()
  }

  @common.Post()
  @swagger.ApiOkResponse({ type: DataRequestAdminDto })
  @swagger.ApiBadRequestResponse({ description: 'Bad phone, a day still to come, or nobody named' })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'Open a request' })
  @Roles(EnumUserRole.ADMIN)
  async open(@common.Body() body: DataRequestOpenAdminInput, @CurrentUser() admin: UserEntity): Promise<DataRequestAdminDto> {
    return new DataRequestAdminDto(await this.dataRequestService.open(body, admin.id))
  }

  @common.Get(':id')
  @swagger.ApiOkResponse({ type: DataRequestDetailsAdminDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'One request: its acts, what matches, and what is blocked and why' })
  @Roles(EnumUserRole.ADMIN)
  async details(@common.Param('id') id: string, @CurrentUser() admin: UserEntity): Promise<DataRequestDetailsAdminDto> {
    return new DataRequestDetailsAdminDto(await this.dataRequestService.details(id, admin.id))
  }

  @common.Post(':id/confirm-identity')
  @common.HttpCode(200)
  @swagger.ApiOkResponse({ type: DataRequestAdminDto })
  @swagger.ApiConflictResponse({ description: 'Closed' })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'Confirm that the admin checked who is asking' })
  @Roles(EnumUserRole.ADMIN)
  async confirmIdentity(@common.Param('id') id: string, @CurrentUser() admin: UserEntity): Promise<DataRequestAdminDto> {
    return new DataRequestAdminDto(await this.dataRequestService.confirmIdentity(id, admin.id))
  }

  // Made on demand, never stored, never cached.
  @common.Get(':id/export')
  @swagger.ApiQuery({ name: 'format', enum: ['pdf', 'json'] })
  @swagger.ApiQuery({ name: 'language', enum: ['el', 'en'], required: false })
  @swagger.ApiConflictResponse({ description: 'Identity not confirmed, or closed' })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: "A copy of the person's data, as a PDF or a data file" })
  @Roles(EnumUserRole.ADMIN)
  async export(
    @common.Param('id') id: string,
    @common.Query('format') format: unknown,
    @common.Query('language') language: unknown,
    @CurrentUser() admin: UserEntity,
    @common.Res({ passthrough: true }) res: Response
  ): Promise<common.StreamableFile> {
    const file = await this.dataRequestService.copy(id, format, language, admin.id)
    res.set({
      'Content-Type': file.contentType,
      'Content-Disposition': `attachment; filename="${file.filename}"`,
      'Cache-Control': 'no-store',
    })
    return new common.StreamableFile(file.body)
  }

  @common.Post(':id/erase')
  @common.HttpCode(200)
  @swagger.ApiOkResponse({ type: DataRequestErasedAdminDto })
  @swagger.ApiBadRequestResponse({ description: 'Not confirmed' })
  @swagger.ApiConflictResponse({
    description: 'Identity not confirmed, not an erasure request, rider active, restaurant not disabled, or closed',
  })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'Erase what the request covers; what must wait is erased once it can' })
  @Roles(EnumUserRole.ADMIN)
  async erase(
    @common.Param('id') id: string,
    @common.Body() body: DataRequestEraseAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<DataRequestErasedAdminDto> {
    return this.dataRequestService.erase(id, body.confirm, admin.id)
  }

  @common.Post(':id/close')
  @common.HttpCode(200)
  @swagger.ApiOkResponse({ type: DataRequestAdminDto })
  @swagger.ApiBadRequestResponse({ description: 'A reason without a refusal, or a refusal without one' })
  @swagger.ApiConflictResponse({ description: 'Closed, or something still waits and the outcome is DONE' })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: "Close the request; a customer's phone goes with it" })
  @Roles(EnumUserRole.ADMIN)
  async close(
    @common.Param('id') id: string,
    @common.Body() body: DataRequestCloseAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<DataRequestAdminDto> {
    return new DataRequestAdminDto(
      await this.dataRequestService.close(id, body.outcome, body.refusalReason ?? null, admin.id)
    )
  }
}
