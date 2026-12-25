import { Module } from '@nestjs/common'
import { ConfigDomainModule } from 'src/domains/config/config.domain.module'
import { ShiftDateService } from './shift-date.service'

// Spec 0111: the coming shifts and one date of a slot (repositories come from the global PersistenceModule).
@Module({
  imports: [ConfigDomainModule],
  providers: [ShiftDateService],
  exports: [ShiftDateService],
})
export class ShiftDateModule {}
