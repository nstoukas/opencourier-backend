import * as swagger from '@nestjs/swagger'
import * as common from '@nestjs/common'
import { EnumPrivacyNoticeAudience, EnumUserRole } from '@prisma/types'
import { PARTNER_API_V1_PREFIX } from '../../../constants'
import { CurrentUser } from '../../../decorators/currentUser.decorator'
import { Roles } from '../../../decorators/roles.decorator'
import { ConfigDomainService } from '../../../domains/config/config.domain.service'
import { PrivacyNoticeService } from '../../../domains/privacy/privacy-notice.service'
import { UserEntity } from '../../../domains/user/entities/user.entity'
import { PrivacyNoticePartnerDto } from '../../privacy-notice/privacy-notice-reader.dto'

@swagger.ApiBearerAuth()
@swagger.ApiTags('config')
@common.Controller(`${PARTNER_API_V1_PREFIX}/config`)
export class ConfigPartnerRestApiController {
  constructor(
    private readonly configDomainService: ConfigDomainService,
    private readonly privacyNoticeService: PrivacyNoticeService
  ) {}

  // Spec 0078 (AC-22, AC-24, AC-25): the restaurants' privacy notice in the restaurant's own language, and the address
  // of the customers' notice, which the portal hands the restaurant to pass on to its customers.
  @common.Get('privacy-notice')
  @swagger.ApiOkResponse({ type: PrivacyNoticePartnerDto })
  @Roles(EnumUserRole.PARTNER)
  async getPrivacyNotice(@CurrentUser() user: UserEntity): Promise<PrivacyNoticePartnerDto> {
    const notice = await this.privacyNoticeService.forReader(EnumPrivacyNoticeAudience.RESTAURANT, user.language)
    // `.replace(/\/+$/, '')` drops any slashes at the end, so the address never holds two in a row.
    const link = (await this.configDomainService.instanceConfig.getDetails()).link.trim().replace(/\/+$/, '')
    return new PrivacyNoticePartnerDto(notice, link ? `${link}/privacy/customers` : null)
  }
}
