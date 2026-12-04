import { Global, Module } from '@nestjs/common'
import { CourierStatusNoticeService } from './courier-status-notice.service'

// Spec 0066 (row 209): global, like the dispatcher and the push service it uses, so the delivery and account services
// can call it without importing a module that imports them back.
@Global()
@Module({
  providers: [CourierStatusNoticeService],
  exports: [CourierStatusNoticeService],
})
export class CourierStatusNoticeModule {}
