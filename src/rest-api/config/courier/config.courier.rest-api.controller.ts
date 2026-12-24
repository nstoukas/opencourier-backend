import * as swagger from '@nestjs/swagger'
import * as common from '@nestjs/common'
import { COURIER_API_V1_PREFIX } from '../../../constants'
import { ConfigDomainService } from '../../../domains/config/config.domain.service'
import { AppVersionCustomerInput } from './queries/app-version.courier.input'
import { AppVersionCustomerDto } from './dtos/app-version.courier.dto'
import { ContactCourierDto } from './dtos/contact.courier.dto'
import { Public } from '../../../decorators/public.decorator'
import { EnumPrivacyNoticeAudience, EnumUserRole } from '@prisma/types'
import { CurrentUser } from '../../../decorators/currentUser.decorator'
import { Roles } from '../../../decorators/roles.decorator'
import { PrivacyNoticeService } from '../../../domains/privacy/privacy-notice.service'
import { UserEntity } from '../../../domains/user/entities/user.entity'
import { PrivacyNoticeReaderDto } from '../../privacy-notice/privacy-notice-reader.dto'

@swagger.ApiBearerAuth()
@swagger.ApiTags('config')
@common.Controller(`${COURIER_API_V1_PREFIX}/config`)
export class ConfigCourierRestApiController {
  constructor(
    private readonly configDomainService: ConfigDomainService,
    private readonly privacyNoticeService: PrivacyNoticeService
  ) {}

  @Public()
  @common.Post('app-version')
  @swagger.ApiBody({
    type: AppVersionCustomerInput,
  })
  @swagger.ApiOkResponse({ type: AppVersionCustomerDto })
  async checkAppVersion(@common.Body() data: AppVersionCustomerInput): Promise<AppVersionCustomerDto> {
    const result = await this.configDomainService.checkCourierAppVersion(data)
    return new AppVersionCustomerDto(result)
  }

  // Signed in riders only (no @Public): the number a rider calls from the job screen (row 72) and the
  // arrival radius the app detects arrivals with (spec 0021). The app already fetches this every ten
  // minutes, so the radius rides along instead of needing a route of its own.
  @common.Get('contact')
  @swagger.ApiOkResponse({ type: ContactCourierDto })
  async getContact(): Promise<ContactCourierDto> {
    const dispatchPhoneNumber = await this.configDomainService.instanceConfig.getDispatchPhoneNumber()
    const arrivalRadiusMetres = await this.configDomainService.instanceConfig.getArrivalRadiusMetres()
    // Spec 0027: the app shows shifts only while the co-op runs them.
    const shiftsEnabled = await this.configDomainService.instanceConfig.getShiftsEnabled()
    const shiftDropNoticeHours = await this.configDomainService.instanceConfig.getShiftDropNoticeHours()
    // Spec 0053 (AC-8): the address notes notice says how long a note lives without an upvote.
    const addressNoteRetentionDays = await this.configDomainService.instanceConfig.getAddressNoteRetentionDays()
    // Row 363: the same rule the wait's pay itself uses (spec 0033): switched on, and a rate above 0.
    const waitPayOn =
      (await this.configDomainService.instanceConfig.getWaitPayEnabled()) &&
      (await this.configDomainService.instanceConfig.getWaitPayCentsPerMinute()) > 0
    return new ContactCourierDto({
      dispatchPhoneNumber,
      arrivalRadiusMetres,
      shiftsEnabled,
      shiftDropNoticeHours,
      addressNoteRetentionDays,
      waitPayOn,
    })
  }

  // Spec 0078 (AC-22, AC-24, AC-25): the riders' privacy notice, in the rider's own language. The app opens it from
  // Account and shows it once on its own after an approval (showVersion).
  @common.Get('privacy-notice')
  @swagger.ApiOkResponse({ type: PrivacyNoticeReaderDto })
  @Roles(EnumUserRole.COURIER)
  async getPrivacyNotice(@CurrentUser() user: UserEntity): Promise<PrivacyNoticeReaderDto> {
    return new PrivacyNoticeReaderDto(
      await this.privacyNoticeService.forReader(EnumPrivacyNoticeAudience.RIDER, user.language)
    )
  }
}
