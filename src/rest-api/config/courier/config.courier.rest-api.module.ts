import { Module } from '@nestjs/common'
import { ConfigDomainModule } from '../../../domains/config/config.domain.module'
import { PrivacyNoticeDomainModule } from '../../../domains/privacy/privacy-notice.domain.module'
import { ConfigCourierRestApiController } from './config.courier.rest-api.controller'

@Module({
  imports: [ConfigDomainModule, PrivacyNoticeDomainModule],
  controllers: [ConfigCourierRestApiController],
})
export class ConfigCourierRestApiModule {}
