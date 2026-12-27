import { Module } from '@nestjs/common'
import { CourierLoginService } from './courier-login.service'

// Spec 0117. The repository and the live connections come from global modules.
@Module({
  providers: [CourierLoginService],
  exports: [CourierLoginService],
})
export class CourierLoginModule {}
