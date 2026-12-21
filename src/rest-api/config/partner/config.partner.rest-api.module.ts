import { Module } from '@nestjs/common'
import { ConfigDomainModule } from '../../../domains/config/config.domain.module'
import { PrivacyNoticeDomainModule } from '../../../domains/privacy/privacy-notice.domain.module'
import { ConfigPartnerRestApiController } from './config.partner.rest-api.controller'

@Module({
  imports: [ConfigDomainModule, PrivacyNoticeDomainModule],
  controllers: [ConfigPartnerRestApiController],
})
export class ConfigPartnerRestApiModule {}
