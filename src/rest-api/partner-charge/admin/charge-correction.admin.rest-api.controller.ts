import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import * as errors from 'src/errors'
import { EnumUserRole } from '@prisma/types'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { CurrentUser } from 'src/decorators/currentUser.decorator'
import { Roles } from 'src/decorators/roles.decorator'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { ChargeCorrectionService, CorrectionPreview } from 'src/services/charge-correction/charge-correction.service'
import { BilledChargeLine } from 'src/services/partner-billing/partner-billing.service'
import { CancellationCorrectionAdminInput, ChargeReasonAdminInput } from './queries/charge-correction.admin.input'

// Spec 0110: correcting who cancelled an order, and taking back a restaurant's charge. Admins only (AC-15).
@swagger.ApiBearerAuth()
@swagger.ApiTags('partner-charges')
@common.Controller(ADMIN_API_V1_PREFIX)
export class ChargeCorrectionAdminRestApiController {
  constructor(private readonly chargeCorrectionService: ChargeCorrectionService) {}

  @common.Get('deliveries/:id/cancellation-correction')
  @swagger.ApiOkResponse({ description: '{ cancelledBy, blocked, choices, bill }' })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({ description: 'CORRECTION_NOT_CANCELLED' })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: "What correcting who cancelled would do to the restaurant's charge" })
  @Roles(EnumUserRole.ADMIN)
  async previewCorrection(@common.Param('id') id: string): Promise<CorrectionPreview> {
    return this.chargeCorrectionService.previewCorrection(id)
  }

  // These three create no resource a page opens, so they answer 200 rather than Nest's default 201.
  @common.Post('deliveries/:id/cancellation-correction')
  @common.HttpCode(200)
  @swagger.ApiOkResponse({ description: '{ cancelledBy, chargeEffect }' })
  @swagger.ApiBadRequestResponse({ type: errors.BadRequestException })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({
    description:
      'CORRECTION_NOT_CANCELLED, CORRECTION_OF_REMOVAL, CORRECTION_CHANGED, CHARGE_ON_BILL or CORRECTION_TOO_LATE',
  })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'Correct who cancelled an order, with a reason' })
  @Roles(EnumUserRole.ADMIN)
  async correct(
    @common.Param('id') id: string,
    @common.Body() input: CancellationCorrectionAdminInput,
    @CurrentUser() admin: UserEntity
  ) {
    return this.chargeCorrectionService.correct(id, input, admin)
  }

  @common.Post('partner-charges/:id/waive')
  @common.HttpCode(200)
  @swagger.ApiOkResponse({ description: "The month's line of the charge" })
  @swagger.ApiBadRequestResponse({ type: errors.BadRequestException })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({ description: 'CHARGE_ON_BILL or CHARGE_ALREADY_WAIVED' })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: "Take back a restaurant's charge, with a reason" })
  @Roles(EnumUserRole.ADMIN)
  async waive(
    @common.Param('id') id: string,
    @common.Body() input: ChargeReasonAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<BilledChargeLine> {
    return this.chargeCorrectionService.waive(id, input.reason, admin)
  }

  @common.Post('partner-charges/:id/put-back')
  @common.HttpCode(200)
  @swagger.ApiOkResponse({ description: "The month's line of the charge" })
  @swagger.ApiBadRequestResponse({ type: errors.BadRequestException })
  @swagger.ApiNotFoundResponse({ type: errors.NotFoundException })
  @swagger.ApiConflictResponse({
    description: 'CHARGE_NOT_WAIVED, CHARGE_PUT_BACK_TOO_LATE or CHARGE_FOLLOWS_CANCELLATION',
  })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'Put a waived charge back, with a reason' })
  @Roles(EnumUserRole.ADMIN)
  async putBack(
    @common.Param('id') id: string,
    @common.Body() input: ChargeReasonAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<BilledChargeLine> {
    return this.chargeCorrectionService.putBack(id, input.reason, admin)
  }
}
