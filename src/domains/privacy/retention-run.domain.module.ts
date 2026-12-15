import { Module } from '@nestjs/common'
import { RetentionRunService } from './retention-run.service'

// Apart from PrivacyDomainModule, so the older retention jobs can record their runs without importing the erasers.
// The repositories are a global module.
@Module({
  providers: [RetentionRunService],
  exports: [RetentionRunService],
})
export class RetentionRunDomainModule {}
