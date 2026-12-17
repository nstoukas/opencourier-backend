import { Module } from '@nestjs/common'
import { PrivacyNoticeDomainModule } from 'src/domains/privacy/privacy-notice.domain.module'
import { PrivacyNoticeAdminRestApiController } from './privacy-notice.admin.rest-api.controller'

// Spec 0078 (AC-21 to AC-23).
@Module({
  imports: [PrivacyNoticeDomainModule],
  controllers: [PrivacyNoticeAdminRestApiController],
})
export class PrivacyNoticeAdminRestApiModule {}
