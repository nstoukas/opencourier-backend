import { ApiProperty } from '@nestjs/swagger'
import { PublishedNotice } from 'src/domains/privacy/privacy-notice.service'

// Spec 0078 (AC-22, AC-24): the notice a signed in rider or restaurant reads, in their own language.
export class PrivacyNoticeReaderDto {
  @ApiProperty({ type: String, enum: ['el', 'en'] })
  language: string

  // Markdown (headings, paragraphs, bullets, bold, links), the markers already filled with the live settings.
  @ApiProperty({ type: String })
  content: string

  // True until the first approval: the app labels it "Draft" / «Προσχέδιο» and never shows it on its own.
  @ApiProperty({ type: Boolean })
  isDraft: boolean

  @ApiProperty({ type: Date, nullable: true })
  approvedAt: Date | null

  // AC-24: the version to show once on its own. The app remembers the last one it showed (`oc_privacy_seen`) and shows
  // the notice again only when this differs; null while there is nothing to show (no approval yet).
  @ApiProperty({ type: String, nullable: true })
  showVersion: string | null

  constructor(notice: PublishedNotice) {
    this.language = notice.language
    this.content = notice.content
    this.isDraft = notice.isDraft
    this.approvedAt = notice.approvedAt
    this.showVersion = notice.showVersion
  }
}

// The restaurant's own notice, and the address of the customers' notice to pass on (AC-25).
export class PrivacyNoticePartnerDto extends PrivacyNoticeReaderDto {
  // The instance's public address plus /privacy/customers; null while the instance has no public address set.
  @ApiProperty({ type: String, nullable: true })
  customerNoticeUrl: string | null

  constructor(notice: PublishedNotice, customerNoticeUrl: string | null) {
    super(notice)
    this.customerNoticeUrl = customerNoticeUrl
  }
}
