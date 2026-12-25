import { Module } from '@nestjs/common'
import { ChargeCorrectionModule } from 'src/services/charge-correction/charge-correction.module'
import { PartnerBillingModule } from 'src/services/partner-billing/partner-billing.module'
import { ChargeCorrectionAdminRestApiController } from './charge-correction.admin.rest-api.controller'
import { PartnerChargeAdminRestApiController } from './partner-charge.admin.rest-api.controller'

@Module({
  imports: [PartnerBillingModule, ChargeCorrectionModule],
  controllers: [PartnerChargeAdminRestApiController, ChargeCorrectionAdminRestApiController],
})
export class PartnerChargeAdminRestApiModule {}
