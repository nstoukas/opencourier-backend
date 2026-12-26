import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import * as errors from 'src/errors'
import { EnumCancelledBy, EnumPartnerChargeReason, EnumUserRole } from '@prisma/types'
import { Roles } from 'src/decorators/roles.decorator'
import { addressLine } from 'src/domains/location/address-line'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { DeliveryEventDomainService } from 'src/domains/delivery-event/delivery-event.domain.service'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { DeliveryAdminPaginatedDto } from './dtos/delivery.admin.paginated.dto'
import { adminDeliveryListWhere } from './queries/delivery-list-filter'
import { DeliveryFindManyAdminArgs } from './queries/delivery-find-many.admin.args'
import {
  DeliveryAdminDto,
  DeliveryChargeAdminDto,
  DeliveryWithdrawOfferAdminDto,
  OrderLegAdminDto,
} from './dtos/delivery.admin.dto'
import { OfferReasonAdminDto } from './dtos/offer-reason.admin.dto'
import { DeliveryEventAdminDto } from './dtos/delivery-event.admin.dto'
import { DeliveryIssueAdminDto } from './dtos/delivery-issue.admin.dto'
import { ProductReportDomainService } from 'src/domains/product-report/product-report.domain.service'
import { ProductReportAdminDto, productReportFor } from 'src/rest-api/product-report/admin/product-report.admin.dto'
import { ProductReportCreateAdminInput } from './queries/product-report-create.admin.input'
import { EnumProductReportSource } from '@prisma/types'
import { CurrentUser } from 'src/decorators/currentUser.decorator'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { isAdmin } from 'src/domains/user/dashboard-login'
import { putBackRefusal } from 'src/domains/partner-billing/charge-correction'
import { DeliveryIssueDomainService } from 'src/domains/delivery-issue/delivery-issue.domain.service'
import { DeliverySubmitEventAdminInput } from './queries/delivery-submit-event.admin.input'
import { DeliveryWithdrawOfferAdminInput } from './queries/delivery-withdraw-offer.admin.input'
import { DeliveryFinishForRiderAdminInput } from './queries/delivery-finish-for-rider.admin.input'
import { DeliveryFoodOutcomeAdminInput } from './queries/delivery-food-outcome.admin.input'
import { DeliveryReassignAdminInput } from './queries/delivery-reassign.admin.input'
import { PartnerWebhookAdminService } from 'src/rest-api/partner/admin/partner-webhook.admin.service'
import { PartnerWebhookMessageAdminDto } from 'src/rest-api/partner/admin/dtos/partner-webhook.admin.dto'

@swagger.ApiBearerAuth()
@swagger.ApiTags('deliveries')
@common.Controller(`${ADMIN_API_V1_PREFIX}/deliveries`)
export class DeliveryAdminRestApiController {
  // NestJS constructs the controller and injects both services.
  constructor(
    private readonly deliveryDomainService: DeliveryDomainService,
    private readonly deliveryEventDomainService: DeliveryEventDomainService,
    private readonly deliveryIssueDomainService: DeliveryIssueDomainService,
    private readonly productReportDomainService: ProductReportDomainService,
    private readonly partnerWebhookAdminService: PartnerWebhookAdminService
  ) {}

  @common.Get('')
  @swagger.ApiResponse({ type: DeliveryAdminPaginatedDto })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Get deliveries' })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async getDeliveries(@common.Query() args: DeliveryFindManyAdminArgs): Promise<DeliveryAdminPaginatedDto> {
    // The courier, the restaurant, the status filter and the search, as one Prisma where (row 96, spec 0017).
    const deliveries = await this.deliveryDomainService.getMany(
      adminDeliveryListWhere({
        courierId: args.courierId,
        state: args.state,
        search: args.search,
        partnerId: args.partnerId,
      }),
      args.page,
      args.perPage
    )

    const offerViews = await this.deliveryDomainService.getOfferViews(deliveries.data)
    const dto = new DeliveryAdminPaginatedDto(deliveries, offerViews)
    return dto
  }

  @common.Get(':deliveryId')
  @swagger.ApiResponse({ type: DeliveryAdminDto })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Get delivery by id' })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async getDelivery(
    @common.Param('deliveryId') deliveryId: string,
    @CurrentUser() user: UserEntity
  ): Promise<DeliveryAdminDto> {
    // Loads the quote too, so the page can show how the price and the rider's pay were built.
    const { delivery, quote, pickupLocation, dropoffLocation } =
      await this.deliveryDomainService.getByIdOrThrowWithQuote(deliveryId)

    const offerViews = await this.deliveryDomainService.getOfferViews([delivery])
    // Spec 0015, AC-13: a restaurant's cancellation charge, shown on the delivery's page.
    const partnerCharge = delivery.cancelledAt ? await this.deliveryDomainService.getPartnerCharge(delivery.id) : null
    // Spec 0033 (decision 23.20): what the restaurant was charged for keeping riders waiting.
    const waitCharges = await this.deliveryDomainService.getWaitCharges(delivery.id)
    // Spec 0044 (AC-8): why each offer went to its rider.
    const offerReasons = (await this.deliveryDomainService.getOfferReasons(delivery.id)).map(
      (row) => new OfferReasonAdminDto(row)
    )
    const dto = new DeliveryAdminDto(
      delivery,
      quote,
      offerViews.get(delivery.id),
      partnerCharge,
      waitCharges,
      offerReasons
    )
    // Row 364: where the order starts and ends, as dispatch reads it. An erased customer's place is only an area
    // (spec 0078), so none is sent for it.
    dto.pickupAddress = pickupLocation ? addressLine(pickupLocation) : null
    dto.dropoffAddress = dropoffLocation && !delivery.customerErasedAt ? addressLine(dropoffLocation) : null
    // Spec 0046 (AC-6, cross check 5): the order's legs with their status and rider, and any leg never sent.
    const order = await this.deliveryDomainService.getOrderLegs(delivery)
    dto.orderLegs = order.legs.map((leg) => new OrderLegAdminDto(leg))
    dto.missingLegNumbers = order.missingLegNumbers
    // Row 253: the cancel summary lists every payment and charge, not only the cancellation's own.
    if (delivery.cancelledAt) {
      const { payments, charges } = await this.deliveryDomainService.getPaymentsAndCharges(delivery.id)
      dto.payments = payments
      const now = new Date()
      dto.charges = charges.map((charge) => chargeFor(user, charge, delivery.cancelledBy, now))
    }
    // Spec 0069 (AC-4): the Withdraw dialog's Offline tick.
    dto.offeredRiderHasJob = await this.deliveryDomainService.offeredRiderHasJob(delivery)
    return dto
  }

  @common.Get(':deliveryId/events')
  @swagger.ApiOkResponse({ type: [DeliveryEventAdminDto] })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: "Get a delivery's event history" })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async getDeliveryEvents(
    @common.Param('deliveryId') deliveryId: string
  ): Promise<DeliveryEventAdminDto[]> {
    // Check the delivery exists first: an unknown id must 404, not return [].
    // An empty array would read as "this delivery has no audit trail", which is a
    // different and much worse claim than "there is no such delivery".
    const delivery = await this.deliveryDomainService.getById(deliveryId)
    if (!delivery) {
      throw new errors.DeliveryNotFoundException(`Delivery ${deliveryId} not found`)
    }

    const events = await this.deliveryEventDomainService.getEventHistoryForDelivery(deliveryId)
    return events.map((event) => new DeliveryEventAdminDto(event))
  }

  // Spec 0079 (AC-12): this order's messages to its restaurant's own system, in sequence.
  @common.Get(':deliveryId/webhook-messages')
  @swagger.ApiOkResponse({ type: [PartnerWebhookMessageAdminDto] })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: "An order's messages to its restaurant's own system" })
  @Roles(EnumUserRole.ADMIN)
  async getDeliveryWebhookMessages(
    @common.Param('deliveryId') deliveryId: string
  ): Promise<PartnerWebhookMessageAdminDto[]> {
    const delivery = await this.deliveryDomainService.getById(deliveryId)
    if (!delivery) {
      throw new errors.DeliveryNotFoundException(`Delivery ${deliveryId} not found`)
    }
    const messages = await this.partnerWebhookAdminService.messagesOfDelivery(deliveryId)
    return messages.map((message) => new PartnerWebhookMessageAdminDto(message))
  }

  @common.Get(':deliveryId/issues')
  @swagger.ApiOkResponse({ type: [DeliveryIssueAdminDto] })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: "Get the riders' reports about a delivery" })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async getDeliveryIssues(@common.Param('deliveryId') deliveryId: string): Promise<DeliveryIssueAdminDto[]> {
    // An unknown delivery answers 404, not [] ("no reports" is a different claim), as for events.
    const delivery = await this.deliveryDomainService.getById(deliveryId)
    if (!delivery) {
      throw new errors.DeliveryNotFoundException(`Delivery ${deliveryId} not found`)
    }
    const issues = await this.deliveryIssueDomainService.listForDelivery(deliveryId)
    return issues.map((issue) => new DeliveryIssueAdminDto(issue))
  }

  // Spec 0034, AC-7: the board's one click. A second click keeps the first person and still answers 200.
  @common.Post(':deliveryId/issues/:issueId/handled')
  // Nest answers 201 to a POST unless told otherwise; this one creates nothing.
  @common.HttpCode(200)
  @swagger.ApiOkResponse({ type: DeliveryIssueAdminDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: "Mark a rider's report handled" })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async markDeliveryIssueHandled(
    @common.Param('deliveryId') deliveryId: string,
    @common.Param('issueId') issueId: string,
    @CurrentUser() user: UserEntity
  ): Promise<DeliveryIssueAdminDto> {
    const issue = await this.deliveryIssueDomainService.markHandled(deliveryId, issueId, user.id)
    return new DeliveryIssueAdminDto(issue)
  }

  // Spec 0032, AC-4 and AC-6: an admin takes the call, so any status is allowed.
  @common.Get(':deliveryId/product-reports')
  @swagger.ApiOkResponse({ type: [ProductReportAdminDto] })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: "A delivery's product reports" })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async getProductReports(
    @common.Param('deliveryId') deliveryId: string,
    @CurrentUser() user: UserEntity
  ): Promise<ProductReportAdminDto[]> {
    await this.deliveryDomainService.getByIdOrThrow(deliveryId)
    const reports = await this.productReportDomainService.listForDelivery(deliveryId)
    return reports.map((report) => productReportFor(user, report))
  }

  @common.Post(':deliveryId/product-reports')
  @swagger.ApiCreatedResponse({ type: ProductReportAdminDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Report a wrong or missing product' })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async reportProduct(
    @common.Param('deliveryId') deliveryId: string,
    @common.Body() input: ProductReportCreateAdminInput,
    @CurrentUser() user: UserEntity
  ): Promise<ProductReportAdminDto> {
    const delivery = await this.deliveryDomainService.getByIdOrThrow(deliveryId)
    const report = await this.productReportDomainService.report(delivery, EnumProductReportSource.ADMIN, user.id, input)
    return new ProductReportAdminDto({
      ...report,
      reporterEmail: user.email ?? null,
      reporterName: user.displayName?.trim() || null,
    })
  }

  @common.Post(':id/submit-event')
  @swagger.ApiBody({
    type: DeliverySubmitEventAdminInput,
  })
  @swagger.ApiOkResponse({ type: DeliveryAdminDto })
  // Spec 0056 (AC-2): among other refusals, REJECTED is refused with code ADMIN_REJECTED_REFUSED.
  // Row 254: DISPATCHED and PICKED_UP with no rider on the delivery are refused with code ADMIN_STEP_NEEDS_RIDER.
  // Row 411: FAILED is always refused, with a sentence that points to CANCELED.
  @swagger.ApiBadRequestResponse({ type: errors.BadRequestException })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async submitOrderEvent(
    @common.Param('id') id: string,
    @common.Body() data: DeliverySubmitEventAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<DeliveryAdminDto> {
    const result = await this.deliveryDomainService.submitDeliveryEvent(data, undefined, admin)
    return new DeliveryAdminDto(result)
  }

  // Spec 0058: an admin withdraws the open offer they saw, as their own act (not a decline); matching runs again.
  @common.Post(':id/withdraw-offer')
  @swagger.ApiBody({ type: DeliveryWithdrawOfferAdminInput })
  @swagger.ApiOkResponse({ type: DeliveryWithdrawOfferAdminDto })
  @swagger.ApiBadRequestResponse({ type: errors.BadRequestException })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({
    description: 'OFFER_NOT_OPEN: the offer named is not the open one; RIDER_HAS_JOB: Offline asked for a rider with a job',
  })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async withdrawOffer(
    @common.Param('id') id: string,
    @common.Body() data: DeliveryWithdrawOfferAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<DeliveryWithdrawOfferAdminDto> {
    const { delivery, riderSetOffline } = await this.deliveryDomainService.withdrawOffer(
      id,
      {
        courierId: data.courierId,
        offeredAt: data.offeredAt === null ? null : new Date(data.offeredAt),
        reason: data.reason,
        setRiderOffline: data.setRiderOffline === true,
      },
      admin
    )
    return new DeliveryWithdrawOfferAdminDto(delivery, riderSetOffline)
  }

  // Spec 0055: an admin marks a picked up delivery delivered for a rider whose phone died.
  @common.Post(':id/finish-for-rider')
  @swagger.ApiBody({ type: DeliveryFinishForRiderAdminInput })
  @swagger.ApiOkResponse({ type: DeliveryAdminDto })
  @swagger.ApiBadRequestResponse({ type: errors.BadRequestException })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({
    description: 'FINISH_NOT_AFTER_PICKUP, FINISH_NO_RIDER or FINISH_ALREADY_MOVED (with riderSetOffline)',
  })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async finishForRider(
    @common.Param('id') id: string,
    @common.Body() data: DeliveryFinishForRiderAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<DeliveryAdminDto> {
    const result = await this.deliveryDomainService.finishForRider(
      id,
      { reason: data.reason, deliveredAt: new Date(data.deliveredAt), setRiderOffline: data.setRiderOffline },
      admin
    )
    return new DeliveryAdminDto(result)
  }

  // Spec 0081: an admin records what happened to food cancelled after pickup, for a rider who can't.
  @common.Post(':id/food-outcome')
  @swagger.ApiBody({ type: DeliveryFoodOutcomeAdminInput })
  @swagger.ApiOkResponse({ type: DeliveryAdminDto })
  @swagger.ApiBadRequestResponse({ type: errors.BadRequestException })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({
    description: 'FOOD_NOT_AFTER_PICKUP, FOOD_NO_RIDER, FOOD_ALREADY_RECORDED or FOOD_NOTHING_TO_CORRECT',
  })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async recordFoodOutcome(
    @common.Param('id') id: string,
    @common.Body() data: DeliveryFoodOutcomeAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<DeliveryAdminDto> {
    const result = await this.deliveryDomainService.recordFoodOutcomeForRider(
      id,
      {
        outcome: data.outcome,
        note: data.note,
        happenedAt: data.happenedAt === undefined ? undefined : new Date(data.happenedAt),
        replaces: data.replaces,
      },
      admin
    )
    return new DeliveryAdminDto(result)
  }

  @common.Post(':id/reassign')
  @swagger.ApiBody({ type: DeliveryReassignAdminInput })
  @swagger.ApiOkResponse({ type: DeliveryAdminDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @Roles(EnumUserRole.ADMIN, EnumUserRole.DISPATCHER)
  async reassignDelivery(
    @common.Param('id') id: string,
    @common.Body() data: DeliveryReassignAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<DeliveryAdminDto> {
    const result = await this.deliveryDomainService.reassignDelivery(
      id,
      data.courierId,
      data.payoutPolicy,
      data.message,
      {
        confirmOverCapacity: data.confirmOverCapacity,
        admin,
      }
    )
    return new DeliveryAdminDto(result)
  }
}

// A charge with every field the answer may need: `Required<...>` makes the ones only an admin gets not optional here.
type WholeCharge = Required<Omit<DeliveryChargeAdminDto, 'putBackRefusal' | 'reason'>> & { reason: EnumPartnerChargeReason }

// Spec 0110 (AC-15): a dispatcher sees a charge, and that it was waived, by whom and when. Its id, the written reason, its
// bill and whether it can be put back are left out for them here, not only hidden on the page. What both get is named
// field by field, so a field added to the charge later reaches a dispatcher only if someone adds it here.
function chargeFor(
  user: UserEntity,
  charge: WholeCharge,
  cancelledBy: EnumCancelledBy | null,
  now: Date
): DeliveryChargeAdminDto {
  const { reason, amount, currencyCode, createdAt, waivedAt, waivedCause, waivedByLabel } = charge
  // waivedCause names nobody, and tells a dispatcher when the app itself did it (row 420).
  const forBoth = { reason, amount, currencyCode, createdAt, waivedAt, waivedCause, waivedByLabel }
  if (!isAdmin(user)) return forBoth
  const { id, waiveReason, bill } = charge
  return { ...forBoth, id, waiveReason, bill, putBackRefusal: putBackRefusal(charge, cancelledBy, now) }
}
