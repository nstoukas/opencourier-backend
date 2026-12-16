import { Global, Module } from '@nestjs/common'
import { PartnerWebhookService } from './partner-webhooks.service'
import { HttpModule } from '@nestjs/axios'
import { ConfigDomainModule } from 'src/domains/config/config.domain.module'
import { CourierDomainModule } from 'src/domains/courier/courier.domain.module'
import { LocationDomainModule } from 'src/domains/location/location.domain.module'

@Global()
@Module({
  imports: [HttpModule, ConfigDomainModule, CourierDomainModule, LocationDomainModule],
  providers: [PartnerWebhookService],
  exports: [PartnerWebhookService],
})
export class PartnerWebhookModule {}
