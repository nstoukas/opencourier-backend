import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import { EnumUserRole } from '@prisma/types'
import { PARTNER_API_V1_PREFIX } from 'src/constants'
import { Roles } from 'src/decorators/roles.decorator'
import * as errors from 'src/errors'
import { DispatchState, DispatchStopService } from 'src/services/dispatch-stop/dispatch-stop.service'
import { WeatherSupplementNotice, WeatherSupplementService } from 'src/services/weather-supplement/weather-supplement.service'

// Whether dispatch is stopped and until when, for the restaurants' banner (spec 0014). Reason, times and
// the sentence to show; never who stopped it (AC-10).
@swagger.ApiBearerAuth()
@swagger.ApiTags('dispatch-state')
@common.Controller(`${PARTNER_API_V1_PREFIX}/dispatch-state`)
export class DispatchStopPartnerRestApiController {
  constructor(
    private readonly dispatchStopService: DispatchStopService,
    private readonly weatherSupplementService: WeatherSupplementService
  ) {}

  @common.Get('')
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'The dispatch stop on now, the next one starting soon, and the harsh weather supplement on now' })
  @Roles(EnumUserRole.PARTNER)
  async state(): Promise<DispatchState & { weatherSupplement: WeatherSupplementNotice | null }> {
    const now = new Date()
    // Spec 0112: the harsh weather supplement travels with the stop, so the apps ask once. Neither affects the other.
    const [state, weatherSupplement] = await Promise.all([
      this.dispatchStopService.state('partner', now),
      this.weatherSupplementService.noticeFor('partner', now),
    ])
    return { ...state, weatherSupplement }
  }
}
