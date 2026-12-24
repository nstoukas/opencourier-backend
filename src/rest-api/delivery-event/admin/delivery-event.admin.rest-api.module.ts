import { Module } from '@nestjs/common'
import { DeliveryEventDomainModule } from 'src/domains/delivery-event/delivery-event.domain.module'
import { DeliveryEventAdminRestApiController } from './delivery-event.admin.rest-api.controller'

@Module({
  imports: [DeliveryEventDomainModule],
  controllers: [DeliveryEventAdminRestApiController],
})
export class DeliveryEventAdminRestApiModule {}
