import { Module } from '@nestjs/common'
import { WeatherSupplementModule } from 'src/services/weather-supplement/weather-supplement.module'
import { WeatherSupplementAdminRestApiController } from './weather-supplement.admin.rest-api.controller'

// The dashboard's harsh weather supplement routes (spec 0112), registered in the admin API tree.
@Module({
  imports: [WeatherSupplementModule],
  controllers: [WeatherSupplementAdminRestApiController],
})
export class WeatherSupplementAdminRestApiModule {}
