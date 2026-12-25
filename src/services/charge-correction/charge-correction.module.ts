import { Module } from '@nestjs/common'
import { PartnerBillingModule } from 'src/services/partner-billing/partner-billing.module'
import { ChargeCorrectionService } from './charge-correction.service'

// Spec 0110. DeliveryEventService and the repositories come from global modules.
@Module({
  imports: [PartnerBillingModule],
  providers: [ChargeCorrectionService],
  exports: [ChargeCorrectionService],
})
export class ChargeCorrectionModule {}
