import * as swagger from '@nestjs/swagger'
import * as common from '@nestjs/common'
import { Roles } from 'src/decorators/roles.decorator'
import { EnumUserRole } from '@prisma/types'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { UserDomainService } from 'src/domains/user/user.domain.service'
import { UserCountDto } from './dtos/user-count.dto'
import { AdminAccountDto } from './dtos/admin-account.dto'
import { AdminLabelDto } from './dtos/admin-label.dto'

// Row 255: at most this many ids in one ask; a page names a handful of admins.
const MAX_ADMIN_LABEL_IDS = 100

@swagger.ApiBearerAuth()
@swagger.ApiTags('users')
@common.Controller(`${ADMIN_API_V1_PREFIX}/users`)
export class UserAdminRestApiController {
  constructor(private readonly userDomainService: UserDomainService) {}

  @common.Get('count')
  @swagger.ApiOkResponse({ type: UserCountDto })
  @Roles(EnumUserRole.ADMIN)
  async getUserCount(): Promise<UserCountDto> {
    const count = await this.userDomainService.countAll()
    return new UserCountDto(count)
  }

  // Spec 0107: every admin, for the History page's filter. Spec 0108: dispatchers too, and the closed ones are marked.
  @common.Get('admins')
  @swagger.ApiOkResponse({ type: AdminAccountDto, isArray: true })
  @swagger.ApiOperation({ summary: 'Every admin account with the name the records show for it' })
  @Roles(EnumUserRole.ADMIN)
  async getAdmins(): Promise<AdminAccountDto[]> {
    const admins = await this.userDomainService.allAdminLabels()
    return admins.map((admin) => new AdminAccountDto(admin))
  }

  // Row 255: names the admins behind ids a record keeps (dispatch stops, shift slot changes, hand offers), so the
  // dashboard shows a person, not "4celkq". `ids` is a comma separated list; ids that are not admins' are left out.
  @common.Get('admin-labels')
  @swagger.ApiQuery({ name: 'ids', type: String, description: 'Comma separated user ids, at most 100' })
  @swagger.ApiOkResponse({ type: AdminLabelDto, isArray: true })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async getAdminLabels(@common.Query('ids') ids?: string | string[]): Promise<AdminLabelDto[]> {
    // `?ids=a&ids=b` arrives as an array and `?ids=a,b` as one string; both are read the same way, so neither gives a 500.
    const raw = Array.isArray(ids) ? ids.join(',') : ids ?? ''
    // Each id once, blanks dropped, and no more than the limit.
    const wanted = [...new Set(raw.split(',').map((id) => id.trim()).filter((id) => id !== ''))].slice(
      0,
      MAX_ADMIN_LABEL_IDS
    )
    const labels = await this.userDomainService.adminLabels(wanted)
    return labels.map((admin) => new AdminLabelDto(admin))
  }
}
