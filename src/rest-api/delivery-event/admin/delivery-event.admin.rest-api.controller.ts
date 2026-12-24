import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import { EnumUserRole } from '@prisma/types'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { Roles } from 'src/decorators/roles.decorator'
import { DeliveryEventDomainService } from 'src/domains/delivery-event/delivery-event.domain.service'
import * as errors from 'src/errors'
import { AdminHistoryEventDto, AdminHistoryPageDto } from './dtos/admin-history.admin.dto'
import { cursorOf, historyRange, readCursor } from './history-range'
import { AdminHistoryArgs } from './queries/admin-history.args'

const HISTORY_PAGE_SIZE = 50

// Spec 0107: the History page. Full admins only, also once dispatchers have their own role (row 359).
@swagger.ApiBearerAuth()
@swagger.ApiTags('delivery-events')
@common.Controller(`${ADMIN_API_V1_PREFIX}/delivery-events`)
export class DeliveryEventAdminRestApiController {
  constructor(private readonly deliveryEventDomainService: DeliveryEventDomainService) {}

  @common.Get()
  @swagger.ApiOkResponse({ type: AdminHistoryPageDto })
  @swagger.ApiBadRequestResponse({ description: 'A malformed day, from after to, or a malformed cursor' })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'What admins did on deliveries, newest first, 50 at a time; never a total' })
  @Roles(EnumUserRole.ADMIN)
  async adminHistory(@common.Query() args: AdminHistoryArgs): Promise<AdminHistoryPageDto> {
    const { rows, hasMore } = await this.deliveryEventDomainService.adminHistory(
      // `|| undefined`: an empty field in the address means no filter.
      {
        adminUserId: args.adminUserId || undefined,
        ...historyRange(args.from || undefined, args.to || undefined),
        cursor: readCursor(args.cursor || undefined),
      },
      HISTORY_PAGE_SIZE
    )
    const last = rows[rows.length - 1]
    return new AdminHistoryPageDto(
      rows.map((row) => new AdminHistoryEventDto(row)),
      hasMore && last ? cursorOf(last) : null
    )
  }
}
