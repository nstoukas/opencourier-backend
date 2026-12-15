import { Module } from '@nestjs/common'
import { ConfigDomainModule } from 'src/domains/config/config.domain.module'
import { CustomerEraserService } from './customer-eraser.service'
import { PrivacyRetentionService } from './privacy-retention.service'
import { RetentionRunDomainModule } from './retention-run.domain.module'

// Spec 0078 (row 46). The repositories, BullMQ and the task bus are global modules.
@Module({
  imports: [ConfigDomainModule, RetentionRunDomainModule],
  providers: [CustomerEraserService, PrivacyRetentionService],
  exports: [CustomerEraserService, RetentionRunDomainModule],
})
export class PrivacyDomainModule {}
