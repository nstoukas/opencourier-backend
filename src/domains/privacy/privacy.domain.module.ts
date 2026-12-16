import { Module } from '@nestjs/common'
import { ConfigDomainModule } from 'src/domains/config/config.domain.module'
import { MinioStorageModule } from 'src/integrations/minioStorage/minioStorage.module'
import { CaseTextEraserService } from './case-text-eraser.service'
import { CustomerEraserService } from './customer-eraser.service'
import { FormerPeopleEraserService } from './former-people-eraser.service'
import { LivePositionEraserService } from './live-position-eraser.service'
import { OldRecordsEraserService } from './old-records-eraser.service'
import { PrivacyRetentionService } from './privacy-retention.service'
import { RetentionRunDomainModule } from './retention-run.domain.module'
import { UnusedQuoteEraserService } from './unused-quote-eraser.service'

// Spec 0078 (row 46). The repositories, BullMQ and the task bus are global modules.
@Module({
  imports: [ConfigDomainModule, RetentionRunDomainModule, MinioStorageModule],
  providers: [
    CustomerEraserService,
    UnusedQuoteEraserService,
    CaseTextEraserService,
    OldRecordsEraserService,
    FormerPeopleEraserService,
    LivePositionEraserService,
    PrivacyRetentionService,
  ],
  exports: [CustomerEraserService, LivePositionEraserService, RetentionRunDomainModule],
})
export class PrivacyDomainModule {}
