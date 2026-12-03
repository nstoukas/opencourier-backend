import { Module } from '@nestjs/common'
import { ConfigDomainModule } from 'src/domains/config/config.domain.module'
import { DispatchStopService } from './dispatch-stop.service'
import { DispatchStopNoticeService } from './dispatch-stop-notice.service'

// One instance for the whole app (Nest modules are singletons), so the minute tick is registered once.
@Module({
  imports: [ConfigDomainModule],
  providers: [DispatchStopService, DispatchStopNoticeService],
  exports: [DispatchStopService],
})
export class DispatchStopModule {}
