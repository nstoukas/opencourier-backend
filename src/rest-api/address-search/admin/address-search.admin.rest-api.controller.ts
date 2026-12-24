import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import { Throttle } from '@nestjs/throttler'
import { EnumUserRole } from '@prisma/types'
import { ADDRESS_SEARCH_THROTTLE, ADMIN_API_V1_PREFIX } from 'src/constants'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { Roles } from 'src/decorators/roles.decorator'
import * as errors from 'src/errors'
import { ADDRESS_SEARCH_UNAVAILABLE_MESSAGE, GeocoderService } from 'src/services/geocoder/geocoder.service'
import { AddressSearchResultDto } from '../partner/dtos/address-search-result.dto'
import { ADDRESS_SEARCH_DEFAULT_LIMIT, AddressSearchArgs } from '../partner/queries/address-search.args'

// The same address search as the restaurants' (spec 0073), for an admin who sets a restaurant's pickup point
// (spec 0105, AC-1). It asks the co-op's own address service, never a public one. HttpLoggingMiddleware drops the
// query string of every `/address-search` path, so what was typed is in no log.
@swagger.ApiBearerAuth()
@swagger.ApiTags('address-search')
@common.Controller(`${ADMIN_API_V1_PREFIX}/address-search`)
export class AddressSearchAdminRestApiController {
  constructor(
    private readonly geocoderService: GeocoderService,
    private readonly configDomainService: ConfigDomainService
  ) {}

  @common.Get('')
  @swagger.ApiOkResponse({ type: [AddressSearchResultDto], description: 'The places found; an empty list when none' })
  @swagger.ApiBadRequestResponse({ type: errors.BadRequestException, description: 'q missing, blank or too long' })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiServiceUnavailableResponse({ description: ADDRESS_SEARCH_UNAVAILABLE_MESSAGE })
  @swagger.ApiOperation({ summary: "Search an address in the co-op's own address service" })
  // 20 a minute on this route alone, as for a restaurant.
  @Throttle(ADDRESS_SEARCH_THROTTLE)
  @Roles(EnumUserRole.ADMIN)
  async search(@common.Query() args: AddressSearchArgs): Promise<AddressSearchResultDto[]> {
    // Only places the co-op serves (row 385).
    const { region } = await this.configDomainService.instanceConfig.getDetails()
    return this.geocoderService.search(args.q.trim(), args.limit ?? ADDRESS_SEARCH_DEFAULT_LIMIT, region)
  }
}
