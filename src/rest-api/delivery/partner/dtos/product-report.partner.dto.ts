import { ApiProperty } from '@nestjs/swagger'
import { EnumProductReportKind, ProductReport } from '@prisma/types'

// Row 247 (decision run8.29): one of the restaurant's own product reports, as its order page lists it.
// No reporter id or email and no resolving admin: the restaurant only needs what it sent and whether it ended.
// Row 247 review: no `resolution` either. That is the admin's free text note when closing a report, written
// for admins only (spec 0032 AC-7), so it may name a rider or the customer; resolved and resolvedAt say enough.
export class ProductReportPartnerDto {
  @ApiProperty({ type: String })
  id: string

  @ApiProperty({ enum: EnumProductReportKind })
  kind: EnumProductReportKind

  @ApiProperty({ type: String, nullable: true })
  itemName: string | null

  @ApiProperty({ type: String, nullable: true })
  note: string | null

  // When the report was sent.
  @ApiProperty({ type: Date })
  createdAt: Date

  // True once the co-op resolved it; resolvedAt is null until then.
  @ApiProperty({ type: Boolean })
  resolved: boolean

  @ApiProperty({ type: Date, nullable: true })
  resolvedAt: Date | null

  // Spec 0078 (AC-7): when the words of this report were erased; null while they are held. The texts are then empty.
  @ApiProperty({ type: Date, nullable: true })
  textErasedAt: Date | null

  constructor(report: ProductReport) {
    this.id = report.id
    this.kind = report.kind
    this.itemName = report.itemName
    this.note = report.note
    this.createdAt = report.createdAt
    this.resolved = report.resolvedAt !== null
    this.resolvedAt = report.resolvedAt
    this.textErasedAt = report.textErasedAt
  }
}
