import { Module } from '@nestjs/common'
import { ConfigPublicRestApiModule } from './config/public/config.public.rest-api.module'
import { PrivacyNoticePublicRestApiModule } from './privacy-notice/public/privacy-notice.public.rest-api.module'

@Module({
  imports: [ConfigPublicRestApiModule, PrivacyNoticePublicRestApiModule],
})
export class PublicRestApiModule {}
