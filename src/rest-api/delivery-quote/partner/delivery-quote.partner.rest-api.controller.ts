import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import * as errors from 'src/errors'
import { EnumUserRole } from '@prisma/types'
import { Roles } from 'src/decorators/roles.decorator'
import { PARTNER_API_V1_PREFIX } from 'src/constants'
import { DeliveryQuotePartnerDto } from './dtos/delivery-quote.partner.dto'
import { DeliverQuoteCreatePartnerInput } from './queries/delivery-quote-create.partner.input'
import {
  DeliveryQuoteCreationFailureReason,
  DeliveryQuotePartnerRestApiService,
} from './delivery-quote.partner.rest-api.service'
import { CurrentUserPartner } from 'src/decorators/currentUserPartner.decorator'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { ApiKeyAuth } from 'src/decorators/api-key-auth.decorator'
import { ConflictException, HttpStatus, ServiceUnavailableException } from '@nestjs/common'
import { QUOTE_NO_COURIER_SENTENCE, QUOTE_OUTSIDE_AREA_SENTENCE } from 'src/domains/delivery-quote/quote-refusals'
import { refusalBody } from 'src/localization/coded-sentence'

@swagger.ApiBearerAuth()
@swagger.ApiTags('delivery-quotes')
@common.Controller(`${PARTNER_API_V1_PREFIX}/delivery-quotes`)
export class DeliveryQuotePartnerRestApiController {
  constructor(private readonly deliveryQuoteRestApiPartnerService: DeliveryQuotePartnerRestApiService) {}

  @common.Get(':deliveryQuoteId')
  @swagger.ApiResponse({ type: DeliveryQuotePartnerDto })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Fetch delivery quote data by id' })
  @ApiKeyAuth()
  @Roles(EnumUserRole.PARTNER)
  async getDeliveryQuote(@common.Param('deliveryQuoteId') deliveryQuoteId: string): Promise<DeliveryQuotePartnerDto> {
    const deliveryQuote = await this.deliveryQuoteRestApiPartnerService.getByIdOrThrow(deliveryQuoteId)

    const dto = new DeliveryQuotePartnerDto(deliveryQuote)
    return dto
  }

  @common.Post('')
  @swagger.ApiBody({
    type: DeliverQuoteCreatePartnerInput,
  })
  @swagger.ApiOkResponse({
    type: DeliveryQuotePartnerDto,
  })
  @swagger.ApiNotFoundResponse({
    type: errors.NotFoundException,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'Create delivery quote' })
  @ApiKeyAuth()
  @Roles(EnumUserRole.PARTNER)
  async createDeliveryQuote(
    @common.Body() data: DeliverQuoteCreatePartnerInput,
    @CurrentUserPartner() partner: PartnerEntity
  ): Promise<DeliveryQuotePartnerDto> {
    const creationResult = await this.deliveryQuoteRestApiPartnerService.create(partner.id, data)

    if (!creationResult.deliveryQuote) {
      if (creationResult.failureReason === DeliveryQuoteCreationFailureReason.PARTNER_NOT_ACCEPTING) {
        // Spec 0029: this restaurant's state, not the service being down, so 409 and not 503 (decision 34.8).
        const sentence = creationResult.failureSentence
        throw new ConflictException(
          sentence
            ? refusalBody(HttpStatus.CONFLICT, sentence)
            : creationResult.failureMessage ?? 'This restaurant cannot place orders right now.'
        )
      }
      if (creationResult.failureReason === DeliveryQuoteCreationFailureReason.DISPATCH_STOPPED) {
        const sentence = creationResult.failureSentence
        throw new ServiceUnavailableException(
          sentence ? refusalBody(HttpStatus.SERVICE_UNAVAILABLE, sentence) : creationResult.failureMessage ?? 'Delivery is stopped.'
        )
      }
      if (creationResult.failureReason === DeliveryQuoteCreationFailureReason.OUTSIDE_SERVICE_AREA) {
        // Row 251: a fixed sentence, so the answer carries its code (QUOTE_OUTSIDE_AREA).
        throw new ServiceUnavailableException(QUOTE_OUTSIDE_AREA_SENTENCE)
      }

      // Row 251: a fixed sentence, so the answer carries its code (QUOTE_NO_COURIER).
      throw new ServiceUnavailableException(QUOTE_NO_COURIER_SENTENCE)
    }

    return new DeliveryQuotePartnerDto(creationResult.deliveryQuote)
  }
}
