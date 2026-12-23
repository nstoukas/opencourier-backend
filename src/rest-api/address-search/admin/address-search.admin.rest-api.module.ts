import { Module } from '@nestjs/common'
import { GeocoderModule } from 'src/services/geocoder/geocoder.module'
import { AddressSearchAdminRestApiController } from './address-search.admin.rest-api.controller'

// The admin address search route (spec 0105), registered in the admin API tree.
@Module({
  imports: [GeocoderModule],
  controllers: [AddressSearchAdminRestApiController],
})
export class AddressSearchAdminRestApiModule {}
