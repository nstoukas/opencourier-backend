import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import { EnumUserRole } from '@prisma/types'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { CurrentUser } from 'src/decorators/currentUser.decorator'
import { Roles } from 'src/decorators/roles.decorator'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import * as errors from 'src/errors'
import { WeatherSupplementService } from 'src/services/weather-supplement/weather-supplement.service'
import { WeatherSupplementEndTimeAdminInput, WeatherSupplementSwitchOnAdminInput } from './queries/weather-supplement.admin.input'

// The harsh weather supplement (spec 0112). A dispatcher sees it; only an admin switches it, because it sets pay (AC-7).
@swagger.ApiBearerAuth()
@swagger.ApiTags('weather-supplement')
@common.Controller(`${ADMIN_API_V1_PREFIX}/weather-supplement`)
export class WeatherSupplementAdminRestApiController {
  constructor(private readonly weatherSupplementService: WeatherSupplementService) {}

  @common.Get('')
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'The harsh weather supplement on now, and the percentage set' })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async current() {
    return this.weatherSupplementService.current()
  }

  @common.Get('periods')
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'The latest 50 harsh weather periods, with who switched each' })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async periods() {
    return this.weatherSupplementService.periods()
  }

  @common.Post('')
  @swagger.ApiBody({ type: WeatherSupplementSwitchOnAdminInput })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiConflictResponse({ description: 'Already on, or no percentage is set' })
  @swagger.ApiOperation({ summary: 'Switch the harsh weather supplement on' })
  @Roles(EnumUserRole.ADMIN)
  async switchOn(@common.Body() body: WeatherSupplementSwitchOnAdminInput, @CurrentUser() admin: UserEntity) {
    return this.weatherSupplementService.switchOn(body, admin.id)
  }

  @common.Put(':id/end-time')
  @swagger.ApiBody({ type: WeatherSupplementEndTimeAdminInput })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({ description: 'Already off' })
  @swagger.ApiOperation({ summary: 'Set, move or remove the end time of the supplement that is on' })
  @Roles(EnumUserRole.ADMIN)
  async changeEnd(
    @common.Param('id') id: string,
    @common.Body() body: WeatherSupplementEndTimeAdminInput,
    @CurrentUser() admin: UserEntity
  ) {
    return this.weatherSupplementService.changeEnd(id, body.endsOn, admin.id)
  }

  @common.Post(':id/end')
  @common.HttpCode(200)
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({ description: 'Already off' })
  @swagger.ApiOperation({ summary: 'Switch the harsh weather supplement off now' })
  @Roles(EnumUserRole.ADMIN)
  async switchOff(@common.Param('id') id: string, @CurrentUser() admin: UserEntity) {
    return this.weatherSupplementService.switchOff(id, admin.id)
  }
}
