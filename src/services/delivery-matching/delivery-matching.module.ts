import { Global, Module } from '@nestjs/common'
import { CourierDomainModule } from 'src/domains/courier/courier.domain.module'
import { PartnerDomainModule } from 'src/domains/partner/partner.domain.module'
import { DeliveryMatchingService } from './delivery-matching.service'
import { LocationDomainModule } from 'src/domains/location/location.domain.module'
import { CourierMatcherModule } from '../courier-matcher/courier-matcher.module'
import { CacheModule } from '../cache/cache.module'
import { ConfigDomainModule } from 'src/domains/config/config.domain.module'

@Global()
@Module({
  imports: [
    PartnerDomainModule,
    CourierDomainModule,
    LocationDomainModule,
    CourierMatcherModule.forRoot(),
    CacheModule,
    // Spec 0066 (row 209): the position age setting, for the count of riders left out.
    ConfigDomainModule,
  ],
  providers: [DeliveryMatchingService],
  exports: [DeliveryMatchingService],
})
export class DeliveryMatchingModule {}
