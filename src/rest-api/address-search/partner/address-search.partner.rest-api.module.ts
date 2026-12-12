import { Module } from '@nestjs/common'
import { GeocoderModule } from 'src/services/geocoder/geocoder.module'
import { AddressSearchPartnerRestApiController } from './address-search.partner.rest-api.controller'

// The partner address search route (spec 0073), registered in the partner API tree.
@Module({
  imports: [GeocoderModule],
  controllers: [AddressSearchPartnerRestApiController],
})
export class AddressSearchPartnerRestApiModule {}
