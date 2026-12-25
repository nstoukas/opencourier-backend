import { Module } from '@nestjs/common'
import { ShiftDateModule } from 'src/services/shift-date/shift-date.module'
import { ShiftDateAdminRestApiController } from './shift-date.admin.rest-api.controller'

// The admin routes of spec 0111, registered in the admin API tree.
@Module({
  imports: [ShiftDateModule],
  controllers: [ShiftDateAdminRestApiController],
})
export class ShiftDateAdminRestApiModule {}
