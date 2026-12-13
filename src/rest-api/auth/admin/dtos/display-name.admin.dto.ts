import { ApiProperty } from '@nestjs/swagger'
import { RefuseIfNotSentAsString } from 'src/decorators/refuseIfNotSentAsString.decorator'

// Row 268: the body of `PUT admin/v1/auth/display-name`, the name an admin goes by in audit lines.
export class DisplayNameAdminInput {
  @ApiProperty({ type: String, nullable: true, description: 'Required. Up to 60 characters; empty or null clears it' })
  // A decorator that refuses anything but text or null, before the ValidationPipe turns a number into text.
  @RefuseIfNotSentAsString({ allowNull: true })
  // `?`: a body can leave it out; the route then refuses it (the field is required, review ruling).
  displayName?: string | null
}

// The answer: the name as stored (trimmed), or null when cleared.
export class DisplayNameAdminDto {
  @ApiProperty({ type: String, nullable: true })
  displayName: string | null

  constructor(displayName: string | null) {
    this.displayName = displayName
  }
}
