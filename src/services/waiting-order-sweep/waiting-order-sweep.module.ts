import { Module } from '@nestjs/common'
import { ConfigDomainModule } from 'src/domains/config/config.domain.module'
import { PrivacyDomainModule } from 'src/domains/privacy/privacy.domain.module'
import { WaitingOrderSweepService } from './waiting-order-sweep.service'

// Spec 0061. One instance for the whole app (Nest modules are singletons), so the minute sweep is
// registered once. DeliveryEventService, the queue and the repositories come from global modules.
@Module({
  imports: [ConfigDomainModule, PrivacyDomainModule],
  providers: [WaitingOrderSweepService],
  exports: [WaitingOrderSweepService],
})
export class WaitingOrderSweepModule {}
