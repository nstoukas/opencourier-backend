import { ApiPropertyOptional } from '@nestjs/swagger'
import { IsOptional, IsString, MaxLength } from 'class-validator'

// Spec 0107: the History page's filters. All optional.
export class AdminHistoryArgs {
  @ApiPropertyOptional({ type: String, description: 'Only what this admin did (a user id)' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  adminUserId?: string

  @ApiPropertyOptional({ type: String, description: 'First day, YYYY-MM-DD in Athens time, by when it was recorded' })
  @IsOptional()
  @IsString()
  from?: string

  @ApiPropertyOptional({ type: String, description: 'Last day, YYYY-MM-DD in Athens time, included' })
  @IsOptional()
  @IsString()
  to?: string

  @ApiPropertyOptional({ type: String, description: 'nextCursor of the page before' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string
}
