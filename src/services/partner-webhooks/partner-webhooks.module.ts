import { Global, Module } from '@nestjs/common'
import { PartnerWebhookService } from './partner-webhooks.service'
import { HttpModule } from '@nestjs/axios'
import { ConfigDomainModule } from 'src/domains/config/config.domain.module'
import { CourierDomainModule } from 'src/domains/courier/courier.domain.module'
import { LocationDomainModule } from 'src/domains/location/location.domain.module'
import { PartnerWebhookPayloadService } from './partner-webhook-payload.service'
import { PartnerWebhookSenderService } from './partner-webhook-sender.service'
import { WebhookSecretService } from './webhook-secret'

@Global()
@Module({
  imports: [HttpModule, ConfigDomainModule, CourierDomainModule, LocationDomainModule],
  providers: [PartnerWebhookService, PartnerWebhookPayloadService, PartnerWebhookSenderService, WebhookSecretService],
  exports: [PartnerWebhookService, WebhookSecretService, PartnerWebhookSenderService],
})
export class PartnerWebhookModule {}
