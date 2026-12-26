import { ApiProperty } from '@nestjs/swagger'
import { EnumHarshWeather } from '@prisma/types'
import { Type } from 'class-transformer'
import { IsDefined, IsEnum, IsOptional, ValidateIf, ValidateNested } from 'class-validator'
import { LocalDateTimeInput } from 'src/rest-api/dispatch-stop/admin/queries/dispatch-stop-create.admin.input'

// Switch on (spec 0112, AC-2): the weather, and an end in Athens time if there is one. There is no start: it starts now.
export class WeatherSupplementSwitchOnAdminInput {
  @ApiProperty({ enum: EnumHarshWeather })
  @IsEnum(EnumHarshWeather)
  weather: EnumHarshWeather

  @ApiProperty({ type: LocalDateTimeInput, required: false, nullable: true })
  @IsOptional()
  @ValidateNested()
  @Type(() => LocalDateTimeInput)
  endsOn?: LocalDateTimeInput | null
}

// A new end (AC-4). It must be sent: null takes the end away, and a body without the field is refused, so a typo in its
// name can never remove an end.
export class WeatherSupplementEndTimeAdminInput {
  @ApiProperty({ type: LocalDateTimeInput, nullable: true })
  // The checks below run for everything except null.
  @ValidateIf((_input, value) => value !== null)
  @IsDefined({ message: 'endsOn must be sent: a date and time, or null for no end' })
  @ValidateNested()
  @Type(() => LocalDateTimeInput)
  endsOn: LocalDateTimeInput | null
}
