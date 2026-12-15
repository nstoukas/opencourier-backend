import { Module } from '@nestjs/common'
import { ConfigDomainModule } from 'src/domains/config/config.domain.module'
import { RetentionRunDomainModule } from 'src/domains/privacy/retention-run.domain.module'
import { LocationNoteDomainService } from './location-note.domain.service'
import { AddressNoteRetentionService } from './address-note-retention.service'

// The repositories, BullMQ and the task bus are global modules, so only config is imported here.
@Module({
  imports: [ConfigDomainModule, RetentionRunDomainModule],
  providers: [LocationNoteDomainService, AddressNoteRetentionService],
  exports: [LocationNoteDomainService],
})
export class LocationNoteDomainModule {}
