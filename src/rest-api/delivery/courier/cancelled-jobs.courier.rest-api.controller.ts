import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import * as errors from 'src/errors'
import { EnumUserRole } from '@prisma/types'
import { COURIER_API_V1_PREFIX } from '../../../constants'
import { Roles } from 'src/decorators/roles.decorator'
import { CurrentUserCourier } from 'src/decorators/currentUserCourier.decorator'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { CancelledJobsCourierService } from './cancelled-jobs.courier.service'
import { CancelledJobCourierDto } from './dtos/cancelled-job.courier.dto'
import { TakenAwayJobCourierDto } from './dtos/taken-away-job.courier.dto'
import { FoodOutcomeCourierInput } from './queries/food-outcome.courier.input'

// Spec 0015. Its own controller on the same path as the delivery routes, registered before them in
// the module, so `cancelled-jobs` is never read as a delivery id by `GET :deliveryId`.
@swagger.ApiBearerAuth()
@swagger.ApiTags('deliveries')
@common.Controller(`${COURIER_API_V1_PREFIX}/deliveries`)
export class CancelledJobsCourierRestApiController {
  constructor(private readonly cancelledJobsCourierService: CancelledJobsCourierService) {}

  @common.Get('cancelled-jobs')
  // The answer is { data: [...] }, not a bare array (row 32 review).
  @swagger.ApiOkResponse({
    schema: { type: 'object', properties: { data: { type: 'array', items: { $ref: swagger.getSchemaPath(CancelledJobCourierDto) } } } },
  })
  @swagger.ApiExtraModels(CancelledJobCourierDto)
  @swagger.ApiOperation({ summary: 'My jobs cancelled in the last 24 hours after I accepted them' })
  @Roles(EnumUserRole.COURIER)
  async getMyCancelledJobs(@CurrentUserCourier() courier: CourierEntity): Promise<{ data: CancelledJobCourierDto[] }> {
    return { data: await this.cancelledJobsCourierService.getMyCancelledJobs(courier.id) }
  }

  // Spec 0070: before any `:deliveryId` route, like `cancelled-jobs`.
  @common.Get('taken-away')
  @swagger.ApiOkResponse({
    schema: { type: 'object', properties: { data: { type: 'array', items: { $ref: swagger.getSchemaPath(TakenAwayJobCourierDto) } } } },
  })
  @swagger.ApiExtraModels(TakenAwayJobCourierDto)
  @swagger.ApiOperation({ summary: 'My jobs taken away in the last 24 hours (a Reassign or a dispatch stop), with my pay' })
  @Roles(EnumUserRole.COURIER)
  async getMyTakenAwayJobs(@CurrentUserCourier() courier: CourierEntity): Promise<{ data: TakenAwayJobCourierDto[] }> {
    return { data: await this.cancelledJobsCourierService.getMyTakenAwayJobs(courier.id) }
  }

  @common.Post(':deliveryId/food-outcome')
  @swagger.ApiBody({ type: FoodOutcomeCourierInput })
  @swagger.ApiCreatedResponse({ type: CancelledJobCourierDto })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiOperation({ summary: 'Record what happened to the food of a job cancelled after pickup' })
  @Roles(EnumUserRole.COURIER)
  async recordFoodOutcome(
    @common.Param('deliveryId') deliveryId: string,
    @common.Body() input: FoodOutcomeCourierInput,
    @CurrentUserCourier() courier: CourierEntity
  ): Promise<CancelledJobCourierDto> {
    return this.cancelledJobsCourierService.recordFoodOutcome(deliveryId, courier.id, input)
  }
}
