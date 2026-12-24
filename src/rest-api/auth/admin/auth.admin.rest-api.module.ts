import { Module } from '@nestjs/common'
import { AuthDomainModule } from '../../../domains/auth/auth.domain.module'
import { DashboardLoginModule } from '../../../services/dashboard-login/dashboard-login.module'
import { AuthAdminRestApiController } from './auth.admin.rest-api.controller'

@Module({
  imports: [AuthDomainModule, DashboardLoginModule],
  controllers: [AuthAdminRestApiController],
})
export class AuthAdminRestApiModule {}
