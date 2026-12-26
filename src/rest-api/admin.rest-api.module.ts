import { Module } from '@nestjs/common'
import { AuthAdminRestApiModule } from './auth/admin/auth.admin.rest-api.module'
import { CourierAdminRestApiModule } from './courier/admin/courier.admin.rest-api.module'
import { CourierSettingAdminRestApiModule } from './courier-setting/admin/courier-setting.admin.rest-api.module'
import { DeliveryAdminRestApiModule } from './delivery/admin/delivery.admin.rest-api.module'
import { LocationAdminRestApiModule } from './location/admin/location.admin.rest-api.module'
import { ConfigAdminRestApiModule } from './config/admin/config.admin.rest-api.module'
import { UserAdminRestApiModule } from './user/admin/user.admin.rest-api.module'
import { PartnerAdminRestApiModule } from './partner/admin/partner.admin.rest-api.module'
import { ProductReportAdminRestApiModule } from './product-report/admin/product-report.admin.rest-api.module'
import { DispatchStopAdminRestApiModule } from './dispatch-stop/admin/dispatch-stop.admin.rest-api.module'
import { WeatherSupplementAdminRestApiModule } from './weather-supplement/admin/weather-supplement.admin.rest-api.module'
import { ShiftSlotAdminRestApiModule } from './shift-slot/admin/shift-slot.admin.rest-api.module'
import { ShiftDateAdminRestApiModule } from './shift-date/admin/shift-date.admin.rest-api.module'
import { ShiftOfflineAdminRestApiModule } from './shift-offline/admin/shift-offline.admin.rest-api.module'
import { AddressNoteAdminRestApiModule } from './address-note/admin/address-note.admin.rest-api.module'
import { StatementAdminRestApiModule } from './statement/admin/statement.admin.rest-api.module'
import { SosAdminRestApiModule } from './sos/admin/sos.admin.rest-api.module'
import { DispatchBoardAdminRestApiModule } from './dispatch-board/admin/dispatch-board.admin.rest-api.module'
import { RemovalRequestAdminRestApiModule } from './removal-request/admin/removal-request.admin.rest-api.module'
import { ReviewRequestAdminRestApiModule } from './review-request/admin/review-request.admin.rest-api.module'
import { SplitRequestAdminRestApiModule } from './split-request/admin/split-request.admin.rest-api.module'
import { SettingChangeAdminRestApiModule } from './setting-change/admin/setting-change.admin.rest-api.module'
import { ChatAdminRestApiModule } from './chat/admin/chat.admin.rest-api.module'
import { PartnerChargeAdminRestApiModule } from './partner-charge/admin/partner-charge.admin.rest-api.module'
import { TimeWorkedAdminRestApiModule } from './time-worked/admin/time-worked.admin.rest-api.module'
import { ComplaintAdminRestApiModule } from './complaint/admin/complaint.admin.rest-api.module'
import { RetentionRunAdminRestApiModule } from './retention-run/admin/retention-run.admin.rest-api.module'
import { DataRequestAdminRestApiModule } from './data-request/admin/data-request.admin.rest-api.module'
import { PrivacyNoticeAdminRestApiModule } from './privacy-notice/admin/privacy-notice.admin.rest-api.module'
import { DeliveryEventAdminRestApiModule } from './delivery-event/admin/delivery-event.admin.rest-api.module'
import { DashboardLoginAdminRestApiModule } from './dashboard-login/admin/dashboard-login.admin.rest-api.module'
import { AddressSearchAdminRestApiModule } from './address-search/admin/address-search.admin.rest-api.module'

@Module({
  imports: [
    AuthAdminRestApiModule,
    CourierAdminRestApiModule,
    CourierSettingAdminRestApiModule,
    DeliveryAdminRestApiModule,
    LocationAdminRestApiModule,
    ConfigAdminRestApiModule,
    UserAdminRestApiModule,
    PartnerAdminRestApiModule,
    // Who may use the dashboard (spec 0108).
    DashboardLoginAdminRestApiModule,
    ProductReportAdminRestApiModule,
    // Stopping dispatch for heat or a storm (spec 0014).
    DispatchStopAdminRestApiModule,
    // The harsh weather supplement (spec 0112).
    WeatherSupplementAdminRestApiModule,
    ShiftSlotAdminRestApiModule,
    ShiftDateAdminRestApiModule,
    ShiftOfflineAdminRestApiModule,
    AddressNoteAdminRestApiModule,
    StatementAdminRestApiModule,
    SosAdminRestApiModule,
    // The live Dispatch board (spec 0034).
    DispatchBoardAdminRestApiModule,
    // A rider's request to come off an order (spec 0035).
    RemovalRequestAdminRestApiModule,
    ReviewRequestAdminRestApiModule,
    // Complaints both ways, with no ratings (spec 0052).
    ComplaintAdminRestApiModule,
    SplitRequestAdminRestApiModule,
    SettingChangeAdminRestApiModule,
    TimeWorkedAdminRestApiModule,
    // Dispatch's chat inbox (spec 0034).
    ChatAdminRestApiModule,
    // What each restaurant owes, and bills made by hand (spec 0036).
    PartnerChargeAdminRestApiModule,
    // Whether the erasing jobs still run (spec 0078).
    RetentionRunAdminRestApiModule,
    DataRequestAdminRestApiModule,
    PrivacyNoticeAdminRestApiModule,
    // An address looked up for a restaurant's pickup point (spec 0105).
    AddressSearchAdminRestApiModule,
    // What admins did on deliveries, for the History page (spec 0107).
    DeliveryEventAdminRestApiModule,
  ],
})
export class AdminRestApiModule {}
