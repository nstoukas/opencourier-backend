import { RequestMethod } from '@nestjs/common'
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants'
import { Reflector } from '@nestjs/core'
import { EnumUserRole } from '@prisma/types'
import { ADDRESS_SEARCH_THROTTLE, PARTNER_API_V1_PREFIX } from 'src/constants'
import { IS_API_KEY_AUTH } from 'src/decorators/api-key-auth.decorator'
import { ROLES_KEY } from 'src/decorators/roles.decorator'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { GeocoderService } from 'src/services/geocoder/geocoder.service'
import { AddressSearchPartnerRestApiController } from './address-search.partner.rest-api.controller'
import { ADDRESS_SEARCH_DEFAULT_LIMIT } from './queries/address-search.args'

// The co-op's served area as the config holds it (row 385).
const REGION = { type: 'Polygon', coordinates: [[[22.88, 39.33], [23.02, 39.33], [23.02, 39.41], [22.88, 39.33]]] }

describe('AddressSearchPartnerRestApiController (Spec 0073, AC-2, AC-7)', () => {
  let controller: AddressSearchPartnerRestApiController
  let mockGeocoderService: jest.Mocked<Pick<GeocoderService, 'search'>>

  beforeEach(() => {
    mockGeocoderService = {
      search: jest.fn(),
    }
    controller = new AddressSearchPartnerRestApiController(
      mockGeocoderService as unknown as GeocoderService,
      { instanceConfig: { getDetails: async () => ({ region: REGION }) } } as unknown as ConfigDomainService
    )
  })

  describe('AC-2 search delegation', () => {
    test('trims q and uses default limit 10 when limit is omitted', async () => {
      const expected = [
        {
          place_id: 1,
          lat: '39.3621',
          lon: '22.9427',
          display_name: 'Κουμουνδούρου 20, Βόλος',
          address: { road: 'Κουμουνδούρου', house_number: '20', city: 'Δήμος Βόλου' },
        },
      ]
      mockGeocoderService.search.mockResolvedValueOnce(expected)

      const result = await controller.search({ q: '  Κουμουνδούρου 20  ' })

      expect(ADDRESS_SEARCH_DEFAULT_LIMIT).toBe(10)
      expect(mockGeocoderService.search).toHaveBeenCalledTimes(1)
      expect(mockGeocoderService.search).toHaveBeenCalledWith('Κουμουνδούρου 20', 10, REGION)
      expect(result).toEqual(expected)
    })

    test('passes an explicit limit (1) through to GeocoderService.search', async () => {
      mockGeocoderService.search.mockResolvedValueOnce([])

      const result = await controller.search({ q: ' Ιάσονος 5 ', limit: 1 })

      expect(mockGeocoderService.search).toHaveBeenCalledWith('Ιάσονος 5', 1, REGION)
      expect(result).toEqual([])
    })
  })

  describe('AC-7 path, auth and request limit metadata', () => {
    const reflector = new Reflector()

    test('controller is mounted under the partner prefix at api/partner/v1/address-search with a GET handler', () => {
      const controllerPath = Reflect.getMetadata(PATH_METADATA, AddressSearchPartnerRestApiController)
      expect(controllerPath).toBe(`${PARTNER_API_V1_PREFIX}/address-search`)
      expect(controllerPath).toBe('api/partner/v1/address-search')

      const httpMethod = Reflect.getMetadata(METHOD_METADATA, controller.search)
      expect(httpMethod).toBe(RequestMethod.GET)
    })

    test('handler carries @Roles(EnumUserRole.PARTNER) and NO @ApiKeyAuth', () => {
      const roles = reflector.getAllAndOverride<EnumUserRole[]>(ROLES_KEY, [
        controller.search,
        AddressSearchPartnerRestApiController,
      ])
      expect(roles).toEqual([EnumUserRole.PARTNER])

      // Search is for the signed-in restaurant portal only, never an API key.
      const isApiKeyAuthOnHandler = Reflect.getMetadata(IS_API_KEY_AUTH, controller.search)
      const isApiKeyAuthOnClass = Reflect.getMetadata(IS_API_KEY_AUTH, AddressSearchPartnerRestApiController)
      expect(isApiKeyAuthOnHandler).toBeFalsy()
      expect(isApiKeyAuthOnClass).toBeFalsy()
    })

    test('handler carries its own @Throttle with ADDRESS_SEARCH_THROTTLE (limit 20, ttl 60000)', () => {
      expect(ADDRESS_SEARCH_THROTTLE).toEqual({
        default: {
          limit: 20,
          ttl: 60000,
        },
      })

      // @nestjs/throttler stores per-handler limit and ttl under THROTTLER:LIMIT<name> and THROTTLER:TTL<name>.
      expect(Reflect.getMetadata('THROTTLER:LIMITdefault', controller.search)).toBe(20)
      expect(Reflect.getMetadata('THROTTLER:TTLdefault', controller.search)).toBe(60000)
      expect(Reflect.getMetadata('THROTTLER:SKIPdefault', controller.search)).toBeFalsy()
    })
  })
})
