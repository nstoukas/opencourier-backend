import { Module } from '@nestjs/common'
import { DashboardLoginModule } from 'src/services/dashboard-login/dashboard-login.module'
import { DashboardLoginAdminRestApiController } from './dashboard-login.admin.rest-api.controller'

@Module({
  imports: [DashboardLoginModule],
  controllers: [DashboardLoginAdminRestApiController],
})
export class DashboardLoginAdminRestApiModule {}
