import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import { EnumUserRole } from '@prisma/types'
import { COURIER_API_V1_PREFIX } from '../../../constants'
import { CurrentLoginId } from 'src/decorators/currentLoginId.decorator'
import { CurrentUserCourier } from 'src/decorators/currentUserCourier.decorator'
import { Roles } from 'src/decorators/roles.decorator'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { CourierLoginService } from 'src/services/courier-login/courier-login.service'
import { CourierLoginListCourierDto, SignedOutOthersCourierDto } from './courier-login.courier.dto'

// Spec 0117: the phones signed in to the rider's own account. Neither route takes an id, so a rider can never ask about, or
// end, anyone else's.
@swagger.ApiBearerAuth()
@swagger.ApiTags('courier')
@common.Controller(`${COURIER_API_V1_PREFIX}/courier/logins`)
export class CourierLoginCourierRestApiController {
  constructor(private readonly courierLoginService: CourierLoginService) {}

  @common.Get()
  @swagger.ApiOkResponse({ type: CourierLoginListCourierDto })
  @Roles(EnumUserRole.COURIER)
  async list(
    @CurrentUserCourier() courier: CourierEntity,
    @CurrentLoginId() loginId: string
  ): Promise<CourierLoginListCourierDto> {
    return new CourierLoginListCourierDto(await this.courierLoginService.list(courier, loginId), loginId)
  }

  @common.Post('sign-out-others')
  @common.HttpCode(200)
  @swagger.ApiOkResponse({ type: SignedOutOthersCourierDto })
  @swagger.ApiConflictResponse({ description: 'The rider has an open SOS (SIGN_OUT_DURING_SOS)' })
  @Roles(EnumUserRole.COURIER)
  async signOutOthers(
    @CurrentUserCourier() courier: CourierEntity,
    @CurrentLoginId() loginId: string
  ): Promise<SignedOutOthersCourierDto> {
    return new SignedOutOthersCourierDto(await this.courierLoginService.signOutOthers(courier, loginId))
  }
}
