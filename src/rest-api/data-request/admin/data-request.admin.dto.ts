import { ApiProperty } from '@nestjs/swagger'
import {
  EnumDataRequestActionKind,
  EnumDataRequestKind,
  EnumDataRequestOutcome,
  EnumDataRequestRefusalReason,
  EnumDataRequestStatus,
  EnumDataRequestSubjectKind,
} from '@prisma/types'
import { IsEnum, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator'
import { adminLabel } from 'src/domains/user/admin-label'
import { DataRequestBlock, DataRequestDetails } from 'src/domains/privacy/data-request.service'
import { Language, languageOf } from 'src/localization/translate'
import { DataRequestActionRow, DataRequestRow } from 'src/persistence/repositories/data-request.repository'

// Spec 0078 (AC-13 to AC-20): what admin sends and reads about people's requests about their data.

// ---- Inputs ----

// The checks that answer with their own coded sentence (the phone, the day, who it is about) are the service's; a
// decorator's message has no code (spec 0054).
export class DataRequestOpenAdminInput {
  @ApiProperty({ enum: EnumDataRequestKind })
  @IsEnum(EnumDataRequestKind)
  kind: EnumDataRequestKind

  @ApiProperty({ enum: EnumDataRequestSubjectKind })
  @IsEnum(EnumDataRequestSubjectKind)
  subjectKind: EnumDataRequestSubjectKind

  @ApiProperty({ type: String, required: false, description: 'A customer: their phone, in any usual spelling' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  phone?: string

  @ApiProperty({ type: String, required: false })
  @IsOptional()
  @IsString()
  courierId?: string

  @ApiProperty({ type: String, required: false })
  @IsOptional()
  @IsString()
  partnerId?: string

  @ApiProperty({ type: String, description: 'The day the request arrived, YYYY-MM-DD in Athens' })
  @IsString()
  receivedDay: string
}

export class DataRequestListAdminArgs {
  @ApiProperty({ enum: EnumDataRequestStatus, required: false, description: 'OPEN when left out' })
  @IsOptional()
  @IsEnum(EnumDataRequestStatus)
  status?: EnumDataRequestStatus

  @ApiProperty({ type: Number, required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  page?: number

  @ApiProperty({ type: Number, required: false })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  perPage?: number
}

// `unknown`: the service refuses anything but `true`, with its own sentence.
export class DataRequestEraseAdminInput {
  @ApiProperty({ type: Boolean, description: 'Must be true: the admin typed the confirmation' })
  confirm: unknown
}

export class DataRequestCloseAdminInput {
  @ApiProperty({ enum: EnumDataRequestOutcome })
  @IsEnum(EnumDataRequestOutcome)
  outcome: EnumDataRequestOutcome

  @ApiProperty({ enum: EnumDataRequestRefusalReason, required: false, nullable: true })
  @IsOptional()
  @IsEnum(EnumDataRequestRefusalReason)
  refusalReason?: EnumDataRequestRefusalReason | null
}

// ---- Answers ----

export class DataRequestAdminDto {
  @ApiProperty() id: string
  @ApiProperty({ enum: EnumDataRequestKind }) kind: EnumDataRequestKind
  @ApiProperty({ enum: EnumDataRequestSubjectKind }) subjectKind: EnumDataRequestSubjectKind
  @ApiProperty({ type: String, nullable: true, description: 'Only while a customer request is open' })
  phone: string | null
  @ApiProperty({ type: String, nullable: true }) courierId: string | null
  @ApiProperty({ type: String, nullable: true, description: "The rider's name, or the restaurant's" })
  subjectName: string | null
  // Row 296: so an admin sees that this person asked again after their name had already gone.
  @ApiProperty({ type: Date, nullable: true, description: "When the rider's or restaurant's name was erased for good" })
  subjectErasedAt: Date | null
  @ApiProperty({ type: String, nullable: true }) partnerId: string | null
  // Spec 0078: the copy of their data starts from this language, not the admin's (row 408).
  @ApiProperty({ enum: ['el', 'en'], description: 'The language the person uses the app in; Greek for a customer' })
  subjectLanguage: Language
  @ApiProperty() receivedAt: Date
  @ApiProperty() dueAt: Date
  @ApiProperty({ type: Date, nullable: true }) identityConfirmedAt: Date | null
  @ApiProperty({ enum: EnumDataRequestStatus }) status: EnumDataRequestStatus
  @ApiProperty({ enum: EnumDataRequestOutcome, nullable: true }) outcome: EnumDataRequestOutcome | null
  @ApiProperty({ enum: EnumDataRequestRefusalReason, nullable: true })
  refusalReason: EnumDataRequestRefusalReason | null
  @ApiProperty({ type: Date, nullable: true }) closedAt: Date | null
  @ApiProperty({ type: String, nullable: true }) closedBy: string | null
  @ApiProperty() createdAt: Date

  constructor(row: DataRequestRow) {
    this.id = row.id
    this.kind = row.kind
    this.subjectKind = row.subjectKind
    this.phone = row.phone
    this.courierId = row.courierId
    this.partnerId = row.partnerId
    this.subjectName = row.courier
      ? `${row.courier.firstName} ${row.courier.lastName}`.trim()
      : row.partner
        ? row.partner.name
        : null
    this.subjectErasedAt = (row.courier ?? row.partner)?.personalErasedAt ?? null
    this.subjectLanguage = languageOf((row.courier ?? row.partner)?.user?.language)
    this.receivedAt = row.receivedAt
    this.dueAt = row.dueAt
    this.identityConfirmedAt = row.identityConfirmedAt
    this.status = row.status
    this.outcome = row.outcome
    this.refusalReason = row.refusalReason
    this.closedAt = row.closedAt
    this.closedBy = row.closedBy ? adminLabel(row.closedBy) : null
    this.createdAt = row.createdAt
  }
}

export class DataRequestPageAdminDto {
  @ApiProperty({ type: [DataRequestAdminDto] }) data: DataRequestAdminDto[]
  @ApiProperty() total: number
  @ApiProperty() page: number
  @ApiProperty() perPage: number
}

export class DataRequestDueAdminDto {
  @ApiProperty({ description: 'Open requests due within 7 days' }) dueSoon: number
  @ApiProperty({ description: 'Open requests past their due day' }) overdue: number
}

class DataRequestActionAdminDto {
  @ApiProperty({ enum: EnumDataRequestActionKind }) action: EnumDataRequestActionKind
  @ApiProperty({ type: String, nullable: true }) admin: string | null
  @ApiProperty({ type: Object, nullable: true, description: 'Numbers only, by what they count' })
  counts: Record<string, number> | null
  @ApiProperty() createdAt: Date

  constructor(row: DataRequestActionRow) {
    this.action = row.action
    this.admin = row.adminUser ? adminLabel(row.adminUser) : null
    // A Json column is typed as any JSON; the service writes only numbers by name there.
    this.counts = (row.counts ?? null) as Record<string, number> | null
    this.createdAt = row.createdAt
  }
}

class DataRequestMatchesAdminDto {
  @ApiProperty() deliveries: number
  @ApiProperty() quotes: number
  @ApiProperty() savedCustomers: number
  @ApiProperty() complaintsAboutThem: number
}

class DataRequestBlockAdminDto {
  @ApiProperty({ enum: ['UNDER_WAY', 'OPEN_CASE', 'MEMBERSHIP_ACTIVE', 'RESTAURANT_ENABLED'] })
  reason: DataRequestBlock
  @ApiProperty() count: number
}

export class DataRequestErasedAdminDto {
  @ApiProperty() erased: number
  @ApiProperty() waiting: number
}

export class DataRequestDetailsAdminDto {
  @ApiProperty({ type: DataRequestAdminDto }) request: DataRequestAdminDto
  @ApiProperty({ type: [DataRequestActionAdminDto] }) actions: DataRequestActionAdminDto[]
  @ApiProperty({ type: DataRequestMatchesAdminDto, nullable: true }) matches: DataRequestMatchesAdminDto | null
  @ApiProperty({ type: [DataRequestBlockAdminDto] }) blocked: DataRequestBlockAdminDto[]
  @ApiProperty({ description: 'Records erased, and records waiting for their delivery or case to end' })
  records: DataRequestErasedAdminDto

  constructor(details: DataRequestDetails) {
    this.request = new DataRequestAdminDto(details.request)
    this.actions = details.actions.map((action) => new DataRequestActionAdminDto(action))
    this.matches = details.matches
    this.blocked = details.blocked
    this.records = details.records
  }
}
