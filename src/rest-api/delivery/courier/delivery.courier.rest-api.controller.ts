import * as common from '@nestjs/common'
import { AcceptDeliveryCourierInput } from './queries/accept-delivery.courier.input'
import { OsrmRoutingService } from 'src/services/osrm/osrm-routing.service'
import { offerTripFor } from 'src/domains/delivery/offer-trip'
import * as swagger from '@nestjs/swagger'
import * as errors from 'src/errors'
import { COURIER_API_V1_PREFIX } from '../../../constants'
import { EnumUserRole } from '@prisma/types'
import { Roles } from 'src/decorators/roles.decorator'
import { DeliveryFindManyCourierArgs } from './queries/delivery-find-many.courier.args'
import { CurrentUserCourier } from 'src/decorators/currentUserCourier.decorator'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { DeliveryCourierDto } from './dtos/delivery.courier.dto'
import { DeliveryRestApiCourierService } from './delivery.courier.rest-api.service'
import { ReportDeliveryIssueCourierInput } from './queries/report-delivery-issue.courier.input'
import { MarkDeliveryAsDeliveredCourierInput } from './queries/mark-delivery-as-delivered.courier.input'
import { DeliveryIssueCreateCourierInput } from './queries/delivery-issue-create.courier.input'
import { ProductReportCreateCourierInput } from './queries/product-report-create.courier.input'
import { DeliveryIssueCourierDto } from './dtos/delivery-issue.courier.dto'
import { CourierJobStepCourierInput } from './queries/courier-job-step.courier.input'
import { ArrivedCourierInput } from './queries/arrived.courier.input'
import { MarkDeliveryAsPickedUpCourierInput } from './queries/mark-delivery-as-picked-up.courier.input'
import { NewDeliveriesCourierPaginatedDto } from './dtos/new-deliveries.courier.paginated.dto'
import { InProgressDeliveriesCourierPaginatedDto } from './dtos/in-progress-deliveries.courier.paginated.dto'
import { DeliveryDomainService } from 'src/domains/delivery/delivery.domain.service'
import { isRecordNotFoundError } from 'src/prisma.util'
import { CurrentUser } from 'src/decorators/currentUser.decorator'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { dropoffAreaFor } from 'src/domains/delivery/dropoff-area'
import { languageOf } from 'src/localization/translate'
import { errorSummaryForLog } from 'src/utils/errorForLog'

@swagger.ApiBearerAuth()
@swagger.ApiTags('deliveries')
@common.Controller(`${COURIER_API_V1_PREFIX}/deliveries`)
export class DeliveryCourierRestApiController {
  private readonly logger = new common.Logger(DeliveryCourierRestApiController.name)

  constructor(
    private readonly deliveryRestApiCourierService: DeliveryRestApiCourierService,
    private readonly deliveryDomainService: DeliveryDomainService,
    // The co-op's road routing, for each offer's trip figures (spec 0019).
    private readonly osrmRoutingService: OsrmRoutingService,
    // Spec 0072: the town name shown when an offer's drop off point has no neighbourhood. Optional only so tests that
    // build this controller by hand keep compiling; Nest always injects it.
    private readonly configDomainService?: ConfigDomainService
  ) {}

  @common.Get('new')
  @swagger.ApiResponse({ type: NewDeliveriesCourierPaginatedDto })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Get my new deliveries' })
  @Roles(EnumUserRole.COURIER)
  async getMyNewDeliveries(
    @common.Query() args: DeliveryFindManyCourierArgs,
    @CurrentUserCourier() courier: CourierEntity,
    // The signed in rider's account (spec 0054's language lives on it, not on the courier row).
    @CurrentUser() user: UserEntity
  ): Promise<NewDeliveriesCourierPaginatedDto> {
    const deliveries = await this.deliveryRestApiCourierService.getMyNewDeliveries(courier.id, args.page, args.perPage)

    // Spec 0072 (AC-4, AC-5): each offer's area as the push shows it, in this rider's language. The repository gave
    // the raw `area`; the town and the language are applied here.
    const areaOf = await this.dropoffAreaRuleFor(user)
    const dropoffAreas = deliveries.data.map((delivery) => areaOf(delivery.dropoffLocation.area))

    // Every offer's two legs at once, from the location the app last sent for dispatch (the courier
    // the login check loaded). A leg OSRM cannot give is null; no offer waits longer than the OSRM
    // timeout or is left out (spec 0019, AC-1).
    const offerTrips = await Promise.all(
      deliveries.data.map((delivery) =>
        offerTripFor(
          {
            deliveryId: delivery.id,
            pickup: delivery.pickupLocation,
            dropoff: delivery.dropoffLocation,
            rider: courier.currentLocation ?? null,
          },
          this.osrmRoutingService
        )
      )
    )

    const dto = new NewDeliveriesCourierPaginatedDto(deliveries, offerTrips, dropoffAreas)
    return dto
  }

  @common.Get('in-progress')
  @swagger.ApiResponse({ type: InProgressDeliveriesCourierPaginatedDto })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Get my in progress' })
  @Roles(EnumUserRole.COURIER)
  async getMyInProgressDeliveries(
    @common.Query() args: DeliveryFindManyCourierArgs,
    @CurrentUserCourier() courier: CourierEntity,
    // The signed in rider's account, for the language of each job's drop off area (spec 0072).
    @CurrentUser() user: UserEntity
  ): Promise<InProgressDeliveriesCourierPaginatedDto> {
    const deliveries = await this.deliveryRestApiCourierService.getMyInProgressDeliveriesWithNotes(
      courier.id,
      args.page,
      args.perPage
    )

    const waitRules = await this.deliveryRestApiCourierService.getCourierWaitRules()
    // Spec 0072 (AC-4, row 236 review): each job card's area by the same rule as an offer's.
    const areaOf = await this.dropoffAreaRuleFor(user)
    const dropoffAreas = deliveries.data.map((delivery) => areaOf(delivery.dropoffLocation.area))
    const dto = new InProgressDeliveriesCourierPaginatedDto(deliveries, waitRules, dropoffAreas)
    return dto
  }

  @common.Get(':deliveryId')
  @swagger.ApiResponse({ type: DeliveryCourierDto })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiNotFoundResponse({ type: errors.DeliveryNotFoundException })
  @swagger.ApiOperation({ summary: 'Get delivery by id' })
  @Roles(EnumUserRole.COURIER)
  async getMyDeliveryById(
    @common.Param('deliveryId') deliveryId: string,
    @CurrentUserCourier() courier: CourierEntity,
    // The signed in rider's account, for the language of the drop off area (spec 0072). Optional only so the older
    // tests that call this with two arguments keep compiling; Nest always passes it, and without it the area is Greek.
    @CurrentUser() user?: UserEntity
  ): Promise<DeliveryCourierDto> {
    // Prisma's "no such row" (an unknown id, or a delivery that is not this rider's) is a 404 here,
    // not the 500 it would otherwise become (decision 75.40). The same catch as `getRoute` in
    // route.courier.service.ts, with the same exception, so both routes answer the same 404 body.
    const delivery = await this.deliveryDomainService
      .getByIdOrThrowWithLocation(deliveryId, {
        OR: [{ courierId: courier.id }, { matchedCourierId: courier.id }],
      })
      .catch((error: unknown) => {
        if (error instanceof Error && isRecordNotFoundError(error)) {
          throw new errors.DeliveryNotFoundException('Delivery not found')
        }
        throw error
      })

    const dto = new DeliveryCourierDto(delivery)
    // Spec 0072 (AC-4, row 236 review): the same area rule as the offer list and the job list.
    const areaOf = await this.dropoffAreaRuleFor(user)
    dto.dropoffArea = areaOf(delivery.dropoffLocation?.area)
    return dto
  }

  @common.Patch(':deliveryId/report-issue')
  @swagger.ApiBody({
    type: ReportDeliveryIssueCourierInput,
  })
  @swagger.ApiCreatedResponse({
    type: DeliveryCourierDto,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'Report an issue with the delivery' })
  @Roles(EnumUserRole.COURIER)
  async reportDeliveryIssue(
    @common.Param('deliveryId') deliveryId: string,
    @common.Body() input: ReportDeliveryIssueCourierInput,
    @CurrentUserCourier() courier: CourierEntity
  ): Promise<DeliveryCourierDto> {
    const deliveries = await this.deliveryRestApiCourierService.reportIssueWithTheDelivery(
      deliveryId,
      courier.id,
      input
    )

    const dto = new DeliveryCourierDto(deliveries)
    return dto
  }

  @common.Post(':deliveryId/issues')
  @swagger.ApiBody({ type: DeliveryIssueCreateCourierInput })
  @swagger.ApiCreatedResponse({ type: DeliveryIssueCourierDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Report an issue with a delivery assigned to me' })
  @Roles(EnumUserRole.COURIER)
  async reportIssue(
    @common.Param('deliveryId') deliveryId: string,
    @common.Body() input: DeliveryIssueCreateCourierInput,
    @CurrentUserCourier() courier: CourierEntity
  ): Promise<DeliveryIssueCourierDto> {
    // Stored as its own row for the admin to read (decision 66.11); nothing the restaurant set is
    // touched, unlike the older report-issue route above.
    const issue = await this.deliveryRestApiCourierService.reportIssue(deliveryId, courier.id, input)
    return new DeliveryIssueCourierDto(issue)
  }

  // Spec 0032, AC-2: a rider's report of a wrong or missing product, at the customer.
  @common.Post(':deliveryId/product-reports')
  @swagger.ApiBody({ type: ProductReportCreateCourierInput })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Report a wrong or missing product' })
  @Roles(EnumUserRole.COURIER)
  async reportProduct(
    @common.Param('deliveryId') deliveryId: string,
    @common.Body() input: ProductReportCreateCourierInput,
    @CurrentUserCourier() courier: CourierEntity
  ): Promise<{ id: string }> {
    const report = await this.deliveryRestApiCourierService.reportProduct(deliveryId, courier, input)
    return { id: report.id }
  }

  @common.Post(':deliveryId/accept')
  @swagger.ApiCreatedResponse({
    type: DeliveryCourierDto,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'Accept a delivery' })
  @swagger.ApiBody({ type: AcceptDeliveryCourierInput, required: false })
  @Roles(EnumUserRole.COURIER)
  async acceptDelivery(
    @common.Param('deliveryId') deliveryId: string,
    @CurrentUserCourier() courier: CourierEntity,
    // Optional (spec 0020): an old app sends no body, or an empty one.
    @common.Body() input: AcceptDeliveryCourierInput = {}
  ): Promise<DeliveryCourierDto> {
    const deliveries = await this.deliveryRestApiCourierService.acceptDelivery(
      deliveryId,
      courier.id,
      input.automatic === true
    )

    const dto = new DeliveryCourierDto(deliveries)
    return dto
  }

  @common.Post(':deliveryId/reject')
  @swagger.ApiCreatedResponse({
    type: DeliveryCourierDto,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'Reject a delivery' })
  @Roles(EnumUserRole.COURIER)
  async rejectDelivery(
    @common.Param('deliveryId') deliveryId: string,
    @CurrentUserCourier() courier: CourierEntity
  ): Promise<DeliveryCourierDto> {
    const deliveries = await this.deliveryRestApiCourierService.rejectDelivery(deliveryId, courier.id)

    const dto = new DeliveryCourierDto(deliveries)
    return dto
  }

  @common.Patch(':deliveryId/cancel')
  @swagger.ApiCreatedResponse({
    type: DeliveryCourierDto,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'Cancel a delivery' })
  @Roles(EnumUserRole.COURIER)
  async cancelDelivery(
    @common.Param('deliveryId') deliveryId: string,
    @CurrentUserCourier() courier: CourierEntity
  ): Promise<DeliveryCourierDto> {
    const deliveries = await this.deliveryRestApiCourierService.cancelDelivery(deliveryId, courier.id)

    const dto = new DeliveryCourierDto(deliveries)
    return dto
  }

  @common.Post(':deliveryId/mark-as-dispatched')
  @swagger.ApiBody({
    type: CourierJobStepCourierInput,
  })
  @swagger.ApiCreatedResponse({
    type: DeliveryCourierDto,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'Mark as dispatched' })
  @Roles(EnumUserRole.COURIER)
  async markAsDispatched(
    @common.Param('deliveryId') deliveryId: string,
    @common.Body() input: CourierJobStepCourierInput,
    @CurrentUserCourier() courier: CourierEntity
  ): Promise<DeliveryCourierDto> {
    const deliveries = await this.deliveryRestApiCourierService.markAsDispatched(deliveryId, courier.id, input)

    const dto = new DeliveryCourierDto(deliveries)
    return dto
  }

  @common.Post(':deliveryId/arrived-at-pickup')
  @swagger.ApiBody({
    type: ArrivedCourierInput,
  })
  @swagger.ApiCreatedResponse({
    type: DeliveryCourierDto,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'Courier arrived at pickup' })
  @Roles(EnumUserRole.COURIER)
  async courierArrivedAtPickup(
    @common.Param('deliveryId') deliveryId: string,
    @common.Body() input: ArrivedCourierInput,
    @CurrentUserCourier() courier: CourierEntity
  ): Promise<DeliveryCourierDto> {
    const deliveries = await this.deliveryRestApiCourierService.courierArrivedAtPickup(deliveryId, courier.id, input)

    const dto = new DeliveryCourierDto(deliveries)
    return dto
  }

  @common.Post(':deliveryId/arrived-at-dropoff')
  @swagger.ApiBody({
    type: ArrivedCourierInput,
  })
  @swagger.ApiCreatedResponse({
    type: DeliveryCourierDto,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'Courier arrived at dropoff' })
  @Roles(EnumUserRole.COURIER)
  async courierArrivedAtDropoff(
    @common.Param('deliveryId') deliveryId: string,
    @common.Body() input: ArrivedCourierInput,
    @CurrentUserCourier() courier: CourierEntity
  ): Promise<DeliveryCourierDto> {
    const deliveries = await this.deliveryRestApiCourierService.courierArrivedAtDropOff(deliveryId, courier.id, input)

    const dto = new DeliveryCourierDto(deliveries)
    return dto
  }

  @common.Post(':deliveryId/mark-as-picked-up')
  @swagger.ApiCreatedResponse({
    type: DeliveryCourierDto,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'Mark as pickedup' })
  @Roles(EnumUserRole.COURIER)
  async markAsPickedUp(
    @common.Param('deliveryId') deliveryId: string,
    @common.Body() input: MarkDeliveryAsPickedUpCourierInput,
    @CurrentUserCourier() courier: CourierEntity
  ): Promise<DeliveryCourierDto> {
    const deliveries = await this.deliveryRestApiCourierService.markAsPickedUp(deliveryId, courier.id, {
      note: input.note,
      tapAgeMs: input.tapAgeMs,
    })

    const dto = new DeliveryCourierDto(deliveries)
    return dto
  }

  @common.Post(':deliveryId/mark-as-delivered')
  @swagger.ApiBody({
    type: MarkDeliveryAsDeliveredCourierInput,
  })
  @swagger.ApiCreatedResponse({
    type: DeliveryCourierDto,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'Mark as delivered' })
  @Roles(EnumUserRole.COURIER)
  async markAsDelivered(
    @common.Param('deliveryId') deliveryId: string,
    @common.Body() input: MarkDeliveryAsDeliveredCourierInput,
    @CurrentUserCourier() courier: CourierEntity
  ): Promise<DeliveryCourierDto> {
    const deliveries = await this.deliveryRestApiCourierService.markAsDelivered(deliveryId, courier.id, input)

    const dto = new DeliveryCourierDto(deliveries)
    return dto
  }

  @common.Post(':deliveryId/mark-as-on-the-way')
  @swagger.ApiCreatedResponse({
    type: DeliveryCourierDto,
  })
  @swagger.ApiForbiddenResponse({
    type: errors.ForbiddenException,
  })
  @swagger.ApiOperation({ summary: 'Mark as on the way' })
  @Roles(EnumUserRole.COURIER)
  async markAsOnTheWay(
    @common.Param('deliveryId') deliveryId: string,
    @CurrentUserCourier() courier: CourierEntity
  ): Promise<DeliveryCourierDto> {
    const deliveries = await this.deliveryRestApiCourierService.markAsOnTheWay(deliveryId, courier.id)
    const dto = new DeliveryCourierDto(deliveries)
    return dto
  }

  // Spec 0072 (AC-4, AC-5): the area rule for one answer, in this rider's language, with the town read once. A failed
  // town read shows no town, with one warning, and never fails the answer (row 236 review): the area is a display line,
  // and these lists are how a rider gets and does work (value 4). The language is already on the signed in account.
  private async dropoffAreaRuleFor(user?: UserEntity): Promise<(area: string | null | undefined) => string> {
    const language = languageOf(user?.language)
    let townName = ''
    if (this.configDomainService) {
      try {
        townName = await this.configDomainService.instanceConfig.getTownName()
      } catch (error) {
        this.logger.warn(`Town name read failed, showing riders no town: ${errorSummaryForLog(error)}`)
      }
    }
    return (area) => dropoffAreaFor(area, townName, language)
  }
}
