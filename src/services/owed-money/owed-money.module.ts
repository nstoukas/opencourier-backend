import { Module } from '@nestjs/common'
import { ConfigDomainModule } from 'src/domains/config/config.domain.module'
import { OwedMoneyService } from './owed-money.service'

// The repositories come from the global PersistenceModule.
@Module({
  imports: [ConfigDomainModule],
  providers: [OwedMoneyService],
  exports: [OwedMoneyService],
})
export class OwedMoneyModule {}
