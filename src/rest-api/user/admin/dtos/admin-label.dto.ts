import { ApiProperty } from '@nestjs/swagger'

// Row 255: who an admin user id is, as the admin dashboard shows them (email, else username, else the id).
export class AdminLabelDto {
  @ApiProperty({ type: String })
  id: string

  @ApiProperty({ type: String })
  label: string

  constructor(admin: { id: string; label: string }) {
    this.id = admin.id
    this.label = admin.label
  }
}
