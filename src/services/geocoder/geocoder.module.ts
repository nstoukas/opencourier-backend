import { Module } from '@nestjs/common'
import { HttpModule } from '@nestjs/axios'
import { GeocoderService } from './geocoder.service'

// The co-op's address service client (spec 0073), with the HTTP client it needs. Any module that
// imports this one can ask for GeocoderService in its constructor (spec 0072's lookup will).
@Module({
  imports: [HttpModule],
  providers: [GeocoderService],
  exports: [GeocoderService],
})
export class GeocoderModule {}
