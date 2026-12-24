import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import { Throttle } from '@nestjs/throttler'
import { EnumUserRole } from '@prisma/types'
import { ADDRESS_SEARCH_THROTTLE, PARTNER_API_V1_PREFIX } from 'src/constants'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { Roles } from 'src/decorators/roles.decorator'
import * as errors from 'src/errors'
import { ADDRESS_SEARCH_UNAVAILABLE_MESSAGE, GeocoderService } from 'src/services/geocoder/geocoder.service'
import { AddressSearchResultDto } from './dtos/address-search-result.dto'
import { ADDRESS_SEARCH_DEFAULT_LIMIT, AddressSearchArgs } from './queries/address-search.args'

// A restaurant's address search (spec 0073, row 240), asked of the co-op's own address service, never a
// public one. The portal's search list, Show on map and the pickup fallback all come here through
// request-web's partner proxy, so the browser never calls a map service itself (AC-1).
//
// The query text is a customer's address: HttpLoggingMiddleware drops this path's query string
// (QUERY_STRING_DROPPED_PATHS), and the service's log lines name only the cause of a failure (AC-7).
@swagger.ApiBearerAuth()
@swagger.ApiTags('partner')
@common.Controller(`${PARTNER_API_V1_PREFIX}/address-search`)
export class AddressSearchPartnerRestApiController {
  // NestJS hands in the one GeocoderService (dependency injection), from GeocoderModule.
  constructor(
    private readonly geocoderService: GeocoderService,
    private readonly configDomainService: ConfigDomainService
  ) {}

  @common.Get('')
  @swagger.ApiOkResponse({ type: [AddressSearchResultDto], description: 'The places found; an empty list when none' })
  @swagger.ApiBadRequestResponse({ type: errors.BadRequestException, description: 'q missing, blank or too long' })
  @swagger.ApiServiceUnavailableResponse({ description: ADDRESS_SEARCH_UNAVAILABLE_MESSAGE })
  @swagger.ApiOperation({ summary: "Search an address in the co-op's own address service" })
  // Its own limit of 20 a minute per restaurant (AC-7). The throttler counts each route apart, so the order
  // page's polling never uses up the searches, nor the searches the polling.
  @Throttle(ADDRESS_SEARCH_THROTTLE)
  // A signed in restaurant only, through its portal session (no API key: the search is the portal's).
  @Roles(EnumUserRole.PARTNER)
  async search(@common.Query() args: AddressSearchArgs): Promise<AddressSearchResultDto[]> {
    // Only places the co-op serves (row 385).
    const { region } = await this.configDomainService.instanceConfig.getDetails()
    return this.geocoderService.search(args.q.trim(), args.limit ?? ADDRESS_SEARCH_DEFAULT_LIMIT, region)
  }
}
