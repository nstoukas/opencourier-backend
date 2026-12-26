import { Module } from '@nestjs/common'
import { ConfigDomainModule } from 'src/domains/config/config.domain.module'
import { WeatherSupplementService } from './weather-supplement.service'

// Spec 0112. The repositories come from the global persistence module.
@Module({
  imports: [ConfigDomainModule],
  providers: [WeatherSupplementService],
  exports: [WeatherSupplementService],
})
export class WeatherSupplementModule {}
