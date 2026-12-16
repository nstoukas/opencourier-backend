import { Module } from '@nestjs/common'
import { TestingAdminRestApiModule } from './testing/admin/testing.admin.rest-api.module'

@Module({
  imports: [TestingAdminRestApiModule],
})
export class TestingRestApiModule {}
