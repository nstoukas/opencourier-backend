import { Global, Module } from '@nestjs/common'
import { ConfigRepository } from './repositories/config.repository'
import { UserRepository } from './repositories/user.repository'
import { CourierRepository } from './repositories/courier.repository'
import { CourierSettingRepository } from './repositories/courier-setting.repository'
import { DeliveryRepository } from './repositories/delivery.repository'
import { LocationNoteRepository } from './repositories/location-note.repository'
import { LocationRepository } from './repositories/location.repository'
import { DeliveryQuoteRepository } from './repositories/delivery-quote.repository'
import { PartnerRepository } from './repositories/partner.repository'
import { DeliveryEventRepository } from './repositories/delivery-event.repository'
import { LocationNoteReactionRepository } from './repositories/location-note-reaction.repository'
import { CourierCompensationRepository } from './repositories/courier-compensation.repository'
import { CourierDeviceRepository } from './repositories/courier-device.repository'
import { CourierLoginRepository } from './repositories/courier-login.repository'
import { DispatchStopRepository } from './repositories/dispatch-stop.repository'
import { WeatherSupplementRepository } from './repositories/weather-supplement.repository'
import { OfferReasonRepository } from './repositories/offer-reason.repository'
import { PartnerAvailabilityChangeRepository } from './repositories/partner-availability-change.repository'
import { ProductReportRepository } from './repositories/product-report.repository'
import { ComplaintRepository } from './repositories/complaint.repository'
import { ShiftSlotRepository } from './repositories/shift-slot.repository'
import { ShiftBookingRepository } from './repositories/shift-booking.repository'
import { ShiftDateChangeRepository } from './repositories/shift-date-change.repository'
import { CourierAccountRepository } from './repositories/courier-account.repository'
import { SosIncidentRepository } from './repositories/sos-incident.repository'
import { PartnerChargeRepository } from './repositories/partner-charge.repository'
import { DeliveryIssueRepository } from './repositories/delivery-issue.repository'
import { DispatchBoardRepository } from './repositories/dispatch-board.repository'
import { SavedCustomerRepository } from './repositories/saved-customer.repository'
import { RemovalRequestRepository } from './repositories/removal-request.repository'
import { SplitRequestRepository } from './repositories/split-request.repository'
import { SettingChangeRepository } from './repositories/setting-change.repository'
import { OwedMoneyRepository } from './repositories/owed-money.repository'
import { TimeWorkedRepository } from './repositories/time-worked.repository'
import { ReviewRequestRepository } from './repositories/review-request.repository'
import { PartnerBillingRepository } from './repositories/partner-billing.repository'
import { ChatRepository } from './repositories/chat.repository'
import { CustomerErasureRepository } from './repositories/customer-erasure.repository'
import { UnusedQuoteErasureRepository } from './repositories/unused-quote-erasure.repository'
import { CaseTextErasureRepository } from './repositories/case-text-erasure.repository'
import { OldRecordsErasureRepository } from './repositories/old-records-erasure.repository'
import { FormerPeopleErasureRepository } from './repositories/former-people-erasure.repository'
import { DataRequestRepository } from './repositories/data-request.repository'
import { PartnerWebhookMessageRepository } from './repositories/partner-webhook-message.repository'
import { PrivacyNoticeRepository } from './repositories/privacy-notice.repository'
import { DataSubjectRepository } from './repositories/data-subject.repository'
import { DataCopyRepository } from './repositories/data-copy.repository'
import { RetentionRunRepository } from './repositories/retention-run.repository'
import { DashboardLoginRepository } from './repositories/dashboard-login.repository'

@Global()
@Module({
  providers: [
    ConfigRepository,
    UserRepository,
    CourierRepository,
    CourierSettingRepository,
    DeliveryRepository,
    LocationNoteRepository,
    LocationRepository,
    DeliveryQuoteRepository,
    PartnerRepository,
    DeliveryEventRepository,
    LocationNoteReactionRepository,
    CourierCompensationRepository,
    CourierDeviceRepository,
    CourierLoginRepository,
    DispatchStopRepository,
    WeatherSupplementRepository,
    OfferReasonRepository,
    PartnerAvailabilityChangeRepository,
    ProductReportRepository,
    ShiftSlotRepository,
    ShiftBookingRepository,
    ShiftDateChangeRepository,
    CourierAccountRepository,
    PartnerChargeRepository,
    DeliveryIssueRepository,
    DispatchBoardRepository,
    SavedCustomerRepository,
    SosIncidentRepository,
    RemovalRequestRepository,
    SplitRequestRepository,
    SettingChangeRepository,
    OwedMoneyRepository,
    TimeWorkedRepository,
    ReviewRequestRepository,
    ChatRepository,
    PartnerBillingRepository,
    ComplaintRepository,
    CustomerErasureRepository,
    UnusedQuoteErasureRepository,
    CaseTextErasureRepository,
    OldRecordsErasureRepository,
    FormerPeopleErasureRepository,
    DataRequestRepository,
    PrivacyNoticeRepository,
    DataSubjectRepository,
    DataCopyRepository,
    RetentionRunRepository,
    DashboardLoginRepository,
    PartnerWebhookMessageRepository,
  ],
  exports: [
    ConfigRepository,
    UserRepository,
    CourierRepository,
    CourierSettingRepository,
    DeliveryRepository,
    LocationNoteRepository,
    LocationRepository,
    DeliveryQuoteRepository,
    PartnerRepository,
    DeliveryEventRepository,
    LocationNoteReactionRepository,
    CourierCompensationRepository,
    CourierDeviceRepository,
    CourierLoginRepository,
    DispatchStopRepository,
    WeatherSupplementRepository,
    OfferReasonRepository,
    PartnerAvailabilityChangeRepository,
    ProductReportRepository,
    ShiftSlotRepository,
    ShiftBookingRepository,
    ShiftDateChangeRepository,
    CourierAccountRepository,
    PartnerChargeRepository,
    DeliveryIssueRepository,
    DispatchBoardRepository,
    SavedCustomerRepository,
    SosIncidentRepository,
    RemovalRequestRepository,
    SplitRequestRepository,
    SettingChangeRepository,
    OwedMoneyRepository,
    TimeWorkedRepository,
    ReviewRequestRepository,
    ChatRepository,
    PartnerBillingRepository,
    ComplaintRepository,
    CustomerErasureRepository,
    UnusedQuoteErasureRepository,
    CaseTextErasureRepository,
    OldRecordsErasureRepository,
    FormerPeopleErasureRepository,
    DataRequestRepository,
    PrivacyNoticeRepository,
    DataSubjectRepository,
    DataCopyRepository,
    RetentionRunRepository,
    DashboardLoginRepository,
    PartnerWebhookMessageRepository,
  ],
})
export class PersistenceModule {}
