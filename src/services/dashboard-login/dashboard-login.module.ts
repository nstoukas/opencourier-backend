import { Module } from '@nestjs/common'
import { UserDomainModule } from 'src/domains/user/user.domain.module'
import { DashboardLoginService } from './dashboard-login.service'

// Spec 0108. Auth, the repositories and the live connections come from global modules.
@Module({
  imports: [UserDomainModule],
  providers: [DashboardLoginService],
  exports: [DashboardLoginService],
})
export class DashboardLoginModule {}
