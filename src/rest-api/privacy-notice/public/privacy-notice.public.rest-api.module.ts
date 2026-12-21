import { Module } from '@nestjs/common'
import { ConfigDomainModule } from 'src/domains/config/config.domain.module'
import { PrivacyNoticeDomainModule } from 'src/domains/privacy/privacy-notice.domain.module'
import { PrivacyNoticePublicRestApiController } from './privacy-notice.public.rest-api.controller'

// Spec 0078 (AC-21, AC-22): the notices anyone can read.
@Module({
  imports: [PrivacyNoticeDomainModule, ConfigDomainModule],
  controllers: [PrivacyNoticePublicRestApiController],
})
export class PrivacyNoticePublicRestApiModule {}
