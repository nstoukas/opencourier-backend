import { Module } from '@nestjs/common'
import { PrivacyDomainModule } from 'src/domains/privacy/privacy.domain.module'
import { DataRequestAdminRestApiController } from './data-request.admin.rest-api.controller'

// Spec 0078 (AC-13 to AC-20).
@Module({
  imports: [PrivacyDomainModule],
  controllers: [DataRequestAdminRestApiController],
})
export class DataRequestAdminRestApiModule {}
