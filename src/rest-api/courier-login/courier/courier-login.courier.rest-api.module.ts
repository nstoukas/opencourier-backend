import { Module } from '@nestjs/common'
import { CourierLoginModule } from 'src/services/courier-login/courier-login.module'
import { CourierLoginCourierRestApiController } from './courier-login.courier.rest-api.controller'

@Module({
  imports: [CourierLoginModule],
  controllers: [CourierLoginCourierRestApiController],
})
export class CourierLoginCourierRestApiModule {}
