import { ApiProperty } from '@nestjs/swagger'
import { AdminLabelDto } from './admin-label.dto'

// Spec 0108 (AC-12): one line of the History page's picker: an admin or a dispatcher, and when their login was closed.
export class AdminAccountDto extends AdminLabelDto {
  @ApiProperty({ type: Date, nullable: true })
  closedAt: Date | null

  constructor(admin: { id: string; label: string; closedAt: Date | null }) {
    super(admin)
    this.closedAt = admin.closedAt
  }
}
