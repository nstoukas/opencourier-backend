import { ComplaintAdminDto, ComplaintCourierDto, ComplaintPartnerDto } from 'src/rest-api/complaint/dtos/complaint.dto'
import { DeliveryIssueAdminDto } from 'src/rest-api/delivery/admin/dtos/delivery-issue.admin.dto'
import { ProductReportPartnerDto } from 'src/rest-api/delivery/partner/dtos/product-report.partner.dto'
import { ProductReportAdminDto } from 'src/rest-api/product-report/admin/product-report.admin.dto'
import { RemovalRequestAdminDto } from 'src/rest-api/removal-request/admin/dtos/removal-request.admin.dto'
import { RemovalRequestCourierDto } from 'src/rest-api/removal-request/courier/dtos/removal-request.courier.dto'
import { ReviewRequestAdminDto, ReviewRequestCourierDto } from 'src/rest-api/review-request/dtos/review-request.dto'
import { SosIncidentAdminDto } from 'src/rest-api/sos/admin/dtos/sos-incident.admin.dto'
import { SplitRequestCourierDto } from 'src/rest-api/split-request/dtos/split-request.dto'

// Spec 0078 (AC-7): an old case whose words are gone still opens, and its answer says when they went, so each app can
// write "(text erased)" instead of showing an empty box.
describe('the answer about a case whose text was erased', () => {
  const ERASED_AT = new Date('2026-12-16T02:40:00Z')
  const MADE = new Date('2024-01-10T18:00:00Z')
  // Every column the answers below read. The texts are as the nightly job leaves them.
  const row = (textErasedAt: Date | null) =>
    ({
      id: 'case-1',
      deliveryId: 'd1',
      delivery: { id: 'd1', pickupBusinessName: 'Nosh', createdAt: MADE, partnerId: 'partner-1' },
      courierId: 'rider-1',
      courier: { id: 'rider-1', firstName: 'Nikos', lastName: 'Pappas' },
      createdAt: MADE,
      startedAt: MADE,
      dueAt: MADE,
      decidedAt: MADE,
      answeredAt: MADE,
      handledAt: MADE,
      resolvedAt: MADE,
      closedAt: MADE,
      text: '',
      note: null,
      photoKey: null,
      proposedLegs: [],
      textErasedAt,
    } as never)

  const ANSWERS: [string, (from: never) => { textErasedAt: Date | null }][] = [
    ['complaint, for the rider', (from) => new ComplaintCourierDto(from, 'rider-1')],
    ['complaint, for the restaurant', (from) => new ComplaintPartnerDto(from)],
    ['complaint, for admins', (from) => new ComplaintAdminDto(from)],
    ['review request, for the rider', (from) => new ReviewRequestCourierDto(from)],
    ['review request, for admins', (from) => new ReviewRequestAdminDto(from)],
    ['removal request, for the rider', (from) => new RemovalRequestCourierDto(from)],
    ['removal request, for admins', (from) => new RemovalRequestAdminDto(from)],
    ['rider problem report, for admins', (from) => new DeliveryIssueAdminDto(from)],
    ['product report, for the restaurant', (from) => new ProductReportPartnerDto(from)],
    ['product report, for admins', (from) => new ProductReportAdminDto(from)],
    ['split request, for the rider', (from) => new SplitRequestCourierDto(from, MADE)],
    ['SOS, for admins', (from) => new SosIncidentAdminDto(from)],
  ]

  test.each(ANSWERS)('%s', (_who, answer) => {
    expect(answer(row(ERASED_AT)).textErasedAt).toEqual(ERASED_AT)
    expect(answer(row(null)).textErasedAt).toBeNull()
  })
})
