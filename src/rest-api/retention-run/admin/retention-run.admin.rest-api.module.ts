import { Module } from '@nestjs/common'
import { PrivacyDomainModule } from 'src/domains/privacy/privacy.domain.module'
import { RetentionRunAdminRestApiController } from './retention-run.admin.rest-api.controller'

@Module({
  imports: [PrivacyDomainModule],
  controllers: [RetentionRunAdminRestApiController],
})
export class RetentionRunAdminRestApiModule {}
