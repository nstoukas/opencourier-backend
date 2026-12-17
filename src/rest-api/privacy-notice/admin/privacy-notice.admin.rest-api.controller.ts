import * as common from '@nestjs/common'
import * as swagger from '@nestjs/swagger'
import { EnumPrivacyNoticeAudience, EnumUserRole } from '@prisma/types'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { CurrentUser } from 'src/decorators/currentUser.decorator'
import { Roles } from 'src/decorators/roles.decorator'
import { PrivacyNoticeService } from 'src/domains/privacy/privacy-notice.service'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import * as errors from 'src/errors'
import {
  PrivacyNoticeApproveAdminInput,
  PrivacyNoticeAudienceAdminDto,
  PrivacyNoticeDraftAdminInput,
  PrivacyNoticesAdminDto,
  PrivacyNoticeVersionAdminDto,
} from './privacy-notice.admin.dto'

// Spec 0078 (AC-21 to AC-23): admins edit the three privacy notices and approve them. Only admins reach it; each
// approval is kept with the admin who made it.
@swagger.ApiBearerAuth()
@swagger.ApiTags('privacy')
@common.Controller(`${ADMIN_API_V1_PREFIX}/privacy-notices`)
export class PrivacyNoticeAdminRestApiController {
  constructor(private readonly privacyNoticeService: PrivacyNoticeService) {}

  @common.Get()
  @swagger.ApiOkResponse({ type: PrivacyNoticesAdminDto })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({
    summary: 'Each notice: its draft, what readers see, every approved version; and the markers',
  })
  @Roles(EnumUserRole.ADMIN)
  async list(): Promise<PrivacyNoticesAdminDto> {
    const { notices, markers } = await this.privacyNoticeService.forAdmin()
    return { notices: notices.map((notice) => new PrivacyNoticeAudienceAdminDto(notice)), markers }
  }

  // ParseEnumPipe answers 400 for an audience that is not RIDER, RESTAURANT or CUSTOMER.
  @common.Put(':audience/draft')
  @swagger.ApiParam({ name: 'audience', enum: EnumPrivacyNoticeAudience })
  @swagger.ApiOkResponse({ type: PrivacyNoticeVersionAdminDto })
  @swagger.ApiConflictResponse({ description: 'Someone else changed or approved the draft meanwhile' })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'Save the draft; readers keep the approved text until it is approved' })
  @Roles(EnumUserRole.ADMIN)
  async saveDraft(
    @common.Param('audience', new common.ParseEnumPipe(EnumPrivacyNoticeAudience)) audience: EnumPrivacyNoticeAudience,
    @common.Body() body: PrivacyNoticeDraftAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<PrivacyNoticeVersionAdminDto> {
    const text = { contentEl: body.contentEl, contentEn: body.contentEn }
    const editedUpdatedAt = body.updatedAt ? new Date(body.updatedAt) : null
    const saved = await this.privacyNoticeService.saveDraft(
      audience,
      text,
      editedUpdatedAt,
      admin.id,
      body.basedOnVersionId
    )
    return new PrivacyNoticeVersionAdminDto(saved)
  }

  @common.Post(':audience/approve')
  @common.HttpCode(200)
  @swagger.ApiParam({ name: 'audience', enum: EnumPrivacyNoticeAudience })
  @swagger.ApiOkResponse({ type: PrivacyNoticeVersionAdminDto })
  @swagger.ApiBadRequestResponse({
    description: 'A marker that does not exist or has no value, or a language left blank',
  })
  @swagger.ApiConflictResponse({ description: 'Someone else changed or approved the draft meanwhile' })
  @swagger.ApiForbiddenResponse({ type: errors.ForbiddenException })
  @swagger.ApiOperation({ summary: 'Approve the draft: readers see it from now on' })
  @Roles(EnumUserRole.ADMIN)
  async approve(
    @common.Param('audience', new common.ParseEnumPipe(EnumPrivacyNoticeAudience)) audience: EnumPrivacyNoticeAudience,
    @common.Body() body: PrivacyNoticeApproveAdminInput,
    @CurrentUser() admin: UserEntity
  ): Promise<PrivacyNoticeVersionAdminDto> {
    const approval = { draftId: body.draftId, readUpdatedAt: new Date(body.updatedAt), showAgain: body.showAgain }
    return new PrivacyNoticeVersionAdminDto(await this.privacyNoticeService.approve(audience, approval, admin.id))
  }
}
