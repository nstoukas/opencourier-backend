import { ApiProperty } from '@nestjs/swagger'
import { EnumProductReportKind, ProductReport } from '@prisma/types'

// Row 247 (decision run8.29): one of the restaurant's own product reports, as its order page lists it.
// No reporter id or email and no resolving admin: the restaurant only needs what it sent and how it ended.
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

  // True once the co-op resolved it; resolvedAt and resolution are null until then.
  @ApiProperty({ type: Boolean })
  resolved: boolean

  @ApiProperty({ type: Date, nullable: true })
  resolvedAt: Date | null

  @ApiProperty({ type: String, nullable: true })
  resolution: string | null

  constructor(report: ProductReport) {
    this.id = report.id
    this.kind = report.kind
    this.itemName = report.itemName
    this.note = report.note
    this.createdAt = report.createdAt
    this.resolved = report.resolvedAt !== null
    this.resolvedAt = report.resolvedAt
    this.resolution = report.resolution
  }
}
