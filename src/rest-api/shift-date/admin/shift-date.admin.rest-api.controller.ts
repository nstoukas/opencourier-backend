import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import { EnumUserRole } from '@prisma/types'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { CurrentUser } from 'src/decorators/currentUser.decorator'
import { Roles } from 'src/decorators/roles.decorator'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import * as errors from 'src/errors'
import { ShiftDateService } from 'src/services/shift-date/shift-date.service'
import { ComingShiftsAdminDto, ShiftDateChangeAdminDto, ShiftOnDateAdminDto } from './dtos/shift-date.admin.dto'
import { ShiftDateChangeAdminInput, ShiftDateUndoAdminQuery } from './queries/shift-date.admin.input'

// Spec 0111 (row 415): the coming shifts, for admins and dispatchers, and changing one date of a slot, admins only
// (AC-12). The list takes no search, filter or sort (AC-3).
@swagger.ApiBearerAuth()
@swagger.ApiTags('shift-date')
@common.Controller(ADMIN_API_V1_PREFIX)
export class ShiftDateAdminRestApiController {
  constructor(private readonly shiftDateService: ShiftDateService) {}

  @common.Get('shifts/coming')
  @swagger.ApiOkResponse({ type: ComingShiftsAdminDto })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async coming(): Promise<ComingShiftsAdminDto> {
    return new ComingShiftsAdminDto(await this.shiftDateService.coming(new Date()))
  }

  @common.Get('shift-slots/:id/dates/:date')
  @swagger.ApiOkResponse({ type: ShiftOnDateAdminDto })
  @swagger.ApiBadRequestResponse({ description: 'Not a date from today to a year ahead' })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @Roles(EnumUserRole.ADMIN)
  async onDate(@common.Param('id') id: string, @common.Param('date') date: string): Promise<ShiftOnDateAdminDto> {
    return new ShiftOnDateAdminDto(await this.shiftDateService.onDate(id, date, new Date()))
  }

  @common.Put('shift-slots/:id/dates/:date')
  @swagger.ApiBody({ type: ShiftDateChangeAdminInput })
  @swagger.ApiOkResponse({ type: ShiftDateChangeAdminDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({ description: 'It has started, changed since it was read, or can no longer be reopened' })
  @Roles(EnumUserRole.ADMIN)
  async change(
    @common.Param('id') id: string,
    @common.Param('date') date: string,
    @common.Body() body: ShiftDateChangeAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<ShiftDateChangeAdminDto> {
    const values = { closed: body.closed, riderCap: body.riderCap, note: body.note }
    const seen = body.seen === null ? null : new Date(body.seen)
    return new ShiftDateChangeAdminDto(await this.shiftDateService.change(id, date, values, seen, admin.id, new Date()))
  }

  // Back to the weekly slot.
  @common.Delete('shift-slots/:id/dates/:date')
  @common.HttpCode(204)
  @swagger.ApiNoContentResponse()
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({ description: 'It has started, changed since it was read, or can no longer be reopened' })
  @Roles(EnumUserRole.ADMIN)
  async undo(
    @common.Param('id') id: string,
    @common.Param('date') date: string,
    @common.Query() query: ShiftDateUndoAdminQuery,
    @CurrentUser() admin: UserEntity
  ): Promise<void> {
    await this.shiftDateService.undo(id, date, new Date(query.seen), admin.id, new Date())
  }
}
