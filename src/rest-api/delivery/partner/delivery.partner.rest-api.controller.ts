import { SplitRequestRepository } from 'src/persistence/repositories/split-request.repository'
import { DeliveryQuoteRepository } from 'src/persistence/repositories/delivery-quote.repository'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { PartnerChargeRepository } from 'src/persistence/repositories/partner-charge.repository'
import { DeliveryReadyDelayPartnerInput } from './queries/delivery-ready-delay.partner.input'
import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import * as errors from 'src/errors'
import { Request } from 'express'
import { EnumUserRole } from '@prisma/types'
import { Roles } from 'src/decorators/roles.decorator'
import { PARTNER_API_V1_PREFIX } from 'src/constants'
import { ProductReportCreatePartnerInput } from './queries/product-report-create.partner.input'
import { ProductReportPartnerDto } from './dtos/product-report.partner.dto'
import { DeliveryCreatePartnerInput } from './queries/delivery-create.partner.input'
import { DeliveryPartnerRestApiService } from './delivery.partner.rest-api.service'
import { CurrentUserPartner } from 'src/decorators/currentUserPartner.decorator'
import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { DeliveryOrderLegsPartnerDto } from './dtos/delivery-order-legs.partner.dto'
import { DeliveryPartnerDto } from './dtos/delivery.partner.dto'
import { DeliveryFindManyPartnerArgs } from './queries/delivery-find-many.partner.args'
import { DeliveryCancelPartnerInput } from './queries/delivery-cancel.partner.input'
import { DeliveryPartnerPaginatedDto } from './dtos/delivery.partner.paginated.dto'
import { DeliveryUpdatePartnerInput } from './queries/delivery-update.partner.input'
import {
  fillCancellationCharges,
  fillFoodLeftShop,
  fillSplitOutcomes,
  fillWeatherFees,
  partnerDeliveryAnswer,
} from './partner-delivery-answer'
import { PARTNER_DELIVERY_STATES, readPartnerListFilter } from './partner-delivery-list-filter'
import { ApiKeyAuth } from 'src/decorators/api-key-auth.decorator'

@swagger.ApiBearerAuth()
@swagger.ApiTags('deliveries')
@common.Controller(`${PARTNER_API_V1_PREFIX}/deliveries`)
export class DeliveryPartnerRestApiController {
  constructor(
    private readonly deliveryPartnerRestApiService: DeliveryPartnerRestApiService,
    // Spec 0047: optional for the tests that build this controller by hand; Nest always injects it.
    private readonly splitRequestRepository?: SplitRequestRepository,
    // Row 243: optional for the same reason; it reads this restaurant's cancellation charges.
    private readonly partnerChargeRepository?: PartnerChargeRepository,
    // Row 348: optional for the same reason; it says which orders were already picked up.
    private readonly deliveryEventRepository?: DeliveryEventRepository,
    // Spec 0112: optional for the same reason; it reads each order's harsh weather supplement.
    private readonly deliveryQuoteRepository?: DeliveryQuoteRepository
  ) {}

  @common.Get('')
  @swagger.ApiBody({ type: DeliveryFindManyPartnerArgs })
  @swagger.ApiResponse({ type: DeliveryPartnerPaginatedDto })
  @swagger.ApiNotFoundResponse({
    type: errors.NotFoundException,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'List deliveries' })
  // Spec 0097. Not fields of the args class: they are read from the address as typed (see readPartnerListFilter).
  @swagger.ApiQuery({ name: 'state', required: false, enum: PARTNER_DELIVERY_STATES })
  @swagger.ApiQuery({ name: 'search', required: false, type: String })
  @ApiKeyAuth()
  @Roles(EnumUserRole.PARTNER)
  async listDeliveries(
    @common.Query() args: DeliveryFindManyPartnerArgs,
    @CurrentUserPartner() partner: PartnerEntity,
    // @Req() hands over the whole request; optional for the tests that call this method by hand.
    @common.Req() request?: Request
  ): Promise<DeliveryPartnerPaginatedDto> {
    const filter = readPartnerListFilter(request?.originalUrl ?? '')
    const result = await this.deliveryPartnerRestApiService.getManyByPartnerId(
      partner.id,
      args.page,
      args.perPage,
      ...(filter ? [filter] : [])
    )

    // `in` asks whether the answer has the field: without a filter it carries no counts.
    const counts = 'counts' in result ? result.counts : undefined
    const dto = new DeliveryPartnerPaginatedDto(result, result.historyDays, counts)
    await fillSplitOutcomes(dto.data, this.splitRequestRepository)
    await fillCancellationCharges(dto.data, partner.id, this.partnerChargeRepository)
    await fillFoodLeftShop(dto.data, this.deliveryEventRepository)
    await fillWeatherFees(dto.data, this.deliveryQuoteRepository)

    return dto
  }

  @common.Get(':deliveryId')
  @swagger.ApiOkResponse({
    type: DeliveryPartnerDto,
  })
  @swagger.ApiNotFoundResponse({
    type: errors.NotFoundException,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'Get a delivery by id' })
  @ApiKeyAuth()
  @Roles(EnumUserRole.PARTNER)
  async getDelivery(
    @common.Param('deliveryId') deliveryId: string,
    @CurrentUserPartner() partner: PartnerEntity
  ): Promise<DeliveryPartnerDto> {
    const result = await this.deliveryPartnerRestApiService.getByIdWithRelations(deliveryId, partner.id)

    return partnerDeliveryAnswer(
      result,
      partner.id,
      this.splitRequestRepository,
      this.partnerChargeRepository,
      this.deliveryEventRepository,
      this.deliveryQuoteRepository
    )
  }

  // Spec 0046 (AC-3, AC-6): the order's legs, oldest leg number first, and any leg never sent, so the
  // order page can group them and offer Retry for a missing one. Empty for a single delivery.
  @common.Get(':deliveryId/order-legs')
  @swagger.ApiOkResponse({ type: DeliveryOrderLegsPartnerDto })
  @swagger.ApiNotFoundResponse({
    type: errors.NotFoundException,
  })
  @swagger.ApiOperation({ summary: 'Get the legs of the order this delivery belongs to' })
  @ApiKeyAuth()
  @Roles(EnumUserRole.PARTNER)
  async getOrderLegs(
    @common.Param('deliveryId') deliveryId: string,
    @CurrentUserPartner() partner: PartnerEntity
  ): Promise<DeliveryOrderLegsPartnerDto> {
    const result = await this.deliveryPartnerRestApiService.getOrderLegsWithRelations(deliveryId, partner.id)
    const legs = result.legs.map(
      (leg) =>
        new DeliveryPartnerDto(leg.delivery, {
          courierWithSettings: leg.courierWithSettings,
          pickupLocation: leg.pickupLocation,
          dropoffLocation: leg.dropoffLocation,
        })
    )
    await fillSplitOutcomes(legs, this.splitRequestRepository)
    await fillCancellationCharges(legs, partner.id, this.partnerChargeRepository)
    await fillFoodLeftShop(legs, this.deliveryEventRepository)
    await fillWeatherFees(legs, this.deliveryQuoteRepository)
    return { legs, missingLegNumbers: result.missingLegNumbers }
  }

  @common.Post('')
  @swagger.ApiBody({
    type: DeliveryCreatePartnerInput,
  })
  @swagger.ApiOkResponse({
    type: DeliveryPartnerDto,
  })
  @swagger.ApiNotFoundResponse({
    type: errors.NotFoundException,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'Create delivery' })
  @ApiKeyAuth()
  @Roles(EnumUserRole.PARTNER)
  async createDelivery(
    @common.Body() data: DeliveryCreatePartnerInput,
    @CurrentUserPartner() partner: PartnerEntity
  ): Promise<DeliveryPartnerDto> {
    const delivery = await this.deliveryPartnerRestApiService.create(partner.id, data)

    return this.answerFor(delivery, partner.id)
  }

  @common.Post(':deliveryId')
  @swagger.ApiBody({
    type: DeliveryUpdatePartnerInput,
  })
  @swagger.ApiOkResponse({
    type: DeliveryPartnerDto,
  })
  @swagger.ApiNotFoundResponse({
    type: errors.NotFoundException,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'Edit delivery (a left out field keeps its stored value)' })
  @ApiKeyAuth()
  @Roles(EnumUserRole.PARTNER)
  async updateDelivery(
    @common.Param('deliveryId') deliveryId: string,
    @common.Body() data: DeliveryUpdatePartnerInput,
    @CurrentUserPartner() partner: PartnerEntity
  ): Promise<DeliveryPartnerDto> {
    const delivery = await this.deliveryPartnerRestApiService.update(deliveryId, partner.id, data)

    return this.answerFor(delivery, partner.id)
  }

  @common.Post(':deliveryId/cancel')
  @swagger.ApiOkResponse({
    type: DeliveryPartnerDto,
  })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'Cancel a delivery' })
  @ApiKeyAuth()
  @Roles(EnumUserRole.PARTNER)
  async cancelDelivery(
    @common.Param('deliveryId') deliveryId: string,
    @CurrentUserPartner() partner: PartnerEntity,
    // Optional body (spec 0015): an old client that sends none cancels as the restaurant.
    @common.Body() data: DeliveryCancelPartnerInput = {}
  ): Promise<DeliveryPartnerDto> {
    const result = await this.deliveryPartnerRestApiService.cancel(deliveryId, partner.id, data.cancelledBy)

    return this.answerFor(result, partner.id)
  }

  // Spec 0023 (AC-3): "+5 / +10 / +15 min". 409 with a fixed sentence when it may not run.
  @common.Post(':deliveryId/ready-delay')
  @swagger.ApiOkResponse({ type: DeliveryPartnerDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Move the food ready time later' })
  @ApiKeyAuth()
  @Roles(EnumUserRole.PARTNER)
  async delayReady(
    @common.Param('deliveryId') deliveryId: string,
    @CurrentUserPartner() partner: PartnerEntity,
    @common.Body() data: DeliveryReadyDelayPartnerInput
  ): Promise<DeliveryPartnerDto> {
    const expected = data.expectedReadyAt === null ? null : new Date(data.expectedReadyAt)
    const result = await this.deliveryPartnerRestApiService.delayReady(deliveryId, partner.id, data.minutes, expected)
    // Row 243 review: read the charge here too, so null in any partner answer always means "no charge".
    return this.answerFor(result, partner.id)
  }

  // Spec 0023 (AC-4): "Food ready". A repeat answers the delivery as it is.
  @common.Post(':deliveryId/food-ready')
  @swagger.ApiOkResponse({ type: DeliveryPartnerDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Mark the food ready' })
  @ApiKeyAuth()
  @Roles(EnumUserRole.PARTNER)
  async markFoodReady(
    @common.Param('deliveryId') deliveryId: string,
    @CurrentUserPartner() partner: PartnerEntity
  ): Promise<DeliveryPartnerDto> {
    const result = await this.deliveryPartnerRestApiService.markFoodReady(deliveryId, partner.id)
    // Row 243 review: a repeat "Food ready" answers the order as it is, before any status check, so a
    // cancelled and charged order can come back here; reading the charge keeps null meaning "no charge".
    return this.answerFor(result, partner.id)
  }

  // Spec 0032, AC-3.
  @common.Post(':deliveryId/product-reports')
  @swagger.ApiBody({ type: ProductReportCreatePartnerInput })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Report a wrong or missing product' })
  @ApiKeyAuth()
  @Roles(EnumUserRole.PARTNER)
  async reportProduct(
    @common.Param('deliveryId') deliveryId: string,
    @common.Body() input: ProductReportCreatePartnerInput,
    @CurrentUserPartner() partner: PartnerEntity
  ): Promise<{ id: string }> {
    const report = await this.deliveryPartnerRestApiService.reportProduct(deliveryId, partner, input)
    return { id: report.id }
  }

  // Row 247 (decision run8.29): the restaurant's own reports on this order, newest first, so its page still
  // shows a report was sent after a reload. Same checks as reading the order: 404 for another restaurant's
  // delivery and for an own ended one past the history period.
  @common.Get(':deliveryId/product-reports')
  @swagger.ApiOkResponse({ type: ProductReportPartnerDto, isArray: true })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: "List this restaurant's product reports on a delivery" })
  @ApiKeyAuth()
  @Roles(EnumUserRole.PARTNER)
  async listProductReports(
    @common.Param('deliveryId') deliveryId: string,
    @CurrentUserPartner() partner: PartnerEntity
  ): Promise<ProductReportPartnerDto[]> {
    const reports = await this.deliveryPartnerRestApiService.listProductReports(deliveryId, partner.id)
    return reports.map((report) => new ProductReportPartnerDto(report))
  }

  // The answer of a write: the order with the facts kept outside its row. Every one reads its cancellation charge, so null
  // always means "no charge", also for a cancel (whose charge is already written) and a repeat on a cancelled order (row 243).
  private async answerFor(delivery: DeliveryEntity, partnerId: string): Promise<DeliveryPartnerDto> {
    const dto = new DeliveryPartnerDto(delivery)
    await fillCancellationCharges([dto], partnerId, this.partnerChargeRepository)
    await fillFoodLeftShop([dto], this.deliveryEventRepository)
    await fillWeatherFees([dto], this.deliveryQuoteRepository)
    return dto
  }
}
