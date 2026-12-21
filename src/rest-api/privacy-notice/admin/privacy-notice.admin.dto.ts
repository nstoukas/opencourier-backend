import { ApiProperty } from '@nestjs/swagger'
import { EnumPrivacyNoticeAudience, PrivacyNoticeVersion } from '@prisma/types'
import { IsBoolean, IsDateString, IsOptional, IsString, MaxLength } from 'class-validator'
import { RefuseIfNotSentAsBoolean } from 'src/decorators/refuseIfNotSentAsBoolean.decorator'
import { NoticeForAdmin } from 'src/domains/privacy/privacy-notice.service'
import { adminLabel } from 'src/domains/user/admin-label'
import { ApprovedNoticeRow } from 'src/persistence/repositories/privacy-notice.repository'

// Spec 0078 (AC-21 to AC-23): what admin sends and reads about the three privacy notices.

// A notice is a few pages of text; this is about ten times the first drafts, and stops a pasted file by mistake.
const NOTICE_MAX_LENGTH = 100_000

// ---- Inputs ----

export class PrivacyNoticeDraftAdminInput {
  @ApiProperty({ type: String, description: 'Markdown in Greek, markers included' })
  @IsString()
  @MaxLength(NOTICE_MAX_LENGTH)
  contentEl: string

  @ApiProperty({ type: String, description: 'Markdown in English, markers included' })
  @IsString()
  @MaxLength(NOTICE_MAX_LENGTH)
  contentEn: string

  @ApiProperty({
    type: String,
    required: false,
    description: "The draft's updatedAt as the page read it; left out when the page had no draft",
  })
  @IsOptional()
  @IsDateString()
  updatedAt?: string

  @ApiProperty({
    type: String,
    required: false,
    nullable: true,
    description:
      'The id of the approved version the page started from, null when none was approved. A new draft is refused ' +
      '(409) when a newer version was approved since. Left out, nothing is checked.',
  })
  // @IsOptional lets both null and a missing field through; null is a real answer here ("none was approved").
  @IsOptional()
  @IsString()
  basedOnVersionId?: string | null
}

export class PrivacyNoticeApproveAdminInput {
  @ApiProperty({ type: String })
  @IsString()
  draftId: string

  @ApiProperty({ type: String, description: "The draft's updatedAt as the page read it" })
  @IsDateString()
  updatedAt: string

  // AC-24: show this version once to every rider and restaurant again, as after the first approval.
  // @RefuseIfNotSentAsBoolean(): without it the text "false" would be read as true.
  @ApiProperty({ type: Boolean })
  @IsBoolean()
  @RefuseIfNotSentAsBoolean()
  showAgain: boolean
}

// ---- Answers ----

export class PrivacyNoticeVersionAdminDto {
  @ApiProperty({ type: String })
  id: string

  @ApiProperty({ enum: EnumPrivacyNoticeAudience })
  audience: EnumPrivacyNoticeAudience

  @ApiProperty({ type: String })
  contentEl: string

  @ApiProperty({ type: String })
  contentEn: string

  @ApiProperty({ type: Date })
  createdAt: Date

  @ApiProperty({ type: Date })
  updatedAt: Date

  // Null on the draft.
  @ApiProperty({ type: Date, nullable: true })
  approvedAt: Date | null

  // The admin who approved it, as "Name (login)"; null on the draft, or when that admin's account was deleted.
  @ApiProperty({ type: String, nullable: true })
  approvedBy: string | null

  @ApiProperty({ type: Boolean })
  showAgain: boolean

  // `&` adds a field to a type: a draft has no approvedBy relation loaded, an approved row does.
  constructor(row: PrivacyNoticeVersion & Partial<Pick<ApprovedNoticeRow, 'approvedBy'>>) {
    this.id = row.id
    this.audience = row.audience
    this.contentEl = row.contentEl
    this.contentEn = row.contentEn
    this.createdAt = row.createdAt
    this.updatedAt = row.updatedAt
    this.approvedAt = row.approvedAt
    this.approvedBy = row.approvedBy ? adminLabel(row.approvedBy) : null
    this.showAgain = row.showAgain
  }
}

export class PrivacyNoticeAudienceAdminDto {
  @ApiProperty({ enum: EnumPrivacyNoticeAudience })
  audience: EnumPrivacyNoticeAudience

  // The text being edited, private until approved; null when there is none.
  @ApiProperty({ type: PrivacyNoticeVersionAdminDto, nullable: true })
  draft: PrivacyNoticeVersionAdminDto | null

  // What readers see now: the newest approved version; null before the first approval (readers then see the draft).
  @ApiProperty({ type: PrivacyNoticeVersionAdminDto, nullable: true })
  published: PrivacyNoticeVersionAdminDto | null

  // Every approved version, the newest first, each with its day and who approved it (AC-22).
  @ApiProperty({ type: PrivacyNoticeVersionAdminDto, isArray: true })
  versions: PrivacyNoticeVersionAdminDto[]

  // AC-24: the version riders or restaurants are shown once; null before the first approval.
  @ApiProperty({ type: String, nullable: true })
  showVersion: string | null

  constructor(notice: NoticeForAdmin) {
    this.audience = notice.audience
    this.draft = notice.draft ? new PrivacyNoticeVersionAdminDto(notice.draft) : null
    this.versions = notice.versions.map((row) => new PrivacyNoticeVersionAdminDto(row))
    this.published = this.versions[0] ?? null
    this.showVersion = notice.showVersion
  }
}

class PrivacyNoticeMarkerAdminDto {
  @ApiProperty({ type: String, description: 'Written in a notice as {{name}}' })
  name: string

  // What a Greek reader sees in its place now; '' when its setting is empty.
  @ApiProperty({ type: String })
  el: string

  @ApiProperty({ type: String })
  en: string
}

export class PrivacyNoticesAdminDto {
  @ApiProperty({ type: PrivacyNoticeAudienceAdminDto, isArray: true })
  notices: PrivacyNoticeAudienceAdminDto[]

  // AC-23: every marker a notice may hold, with its value now, for the editor's list and preview.
  @ApiProperty({ type: PrivacyNoticeMarkerAdminDto, isArray: true })
  markers: PrivacyNoticeMarkerAdminDto[]
}
