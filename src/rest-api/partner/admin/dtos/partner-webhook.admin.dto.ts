import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger'
import { EnumDeliveryEventType, EnumDeliveryStatus, EnumPartnerWebhookStatus, PartnerWebhookMessage } from '@prisma/types'
import { PartnerEntity } from 'src/domains/partner/entities/partner.entity'
import { webhookAnswerSentence } from 'src/domains/partner/webhook-answer'
import { SentenceParams } from 'src/localization/coded-sentence'
import { PartnerAdminDto } from './partner.admin.dto'

// Spec 0079 (AC-8): the answer to an admin's restaurant edit. `newWebhookSecret` is there only when the edit made
// one (an address saved on a restaurant without a secret): the only time it leaves the server.
export class PartnerUpdateAdminDto extends PartnerAdminDto {
  @ApiPropertyOptional({ type: String })
  newWebhookSecret?: string

  constructor(data: PartnerEntity, newWebhookSecret: string | null) {
    super(data)
    if (newWebhookSecret) this.newWebhookSecret = newWebhookSecret
  }
}

// AC-8: a new signing secret, shown once.
export class PartnerWebhookSecretAdminDto {
  @ApiProperty({ type: String })
  secret: string

  @ApiProperty({ type: Date })
  createdAt: Date

  // Until when the secret it replaced still signs; null when it replaced none.
  @ApiProperty({ type: Date, nullable: true })
  previousValidUntil: Date | null

  constructor(data: { secret: string; createdAt: Date; previousValidUntil: Date | null }) {
    this.secret = data.secret
    this.createdAt = data.createdAt
    this.previousValidUntil = data.previousValidUntil
  }
}

// AC-11, AC-12: one message, by ids, statuses and times. Never a body: none is stored.
export class PartnerWebhookMessageAdminDto {
  @ApiProperty({ type: String })
  id: string

  @ApiProperty({ type: String })
  deliveryId: string

  @ApiProperty({ type: Number })
  sequence: number

  @ApiProperty({ enum: EnumDeliveryEventType, enumName: 'EnumDeliveryEventType' })
  eventType: EnumDeliveryEventType

  @ApiProperty({ enum: EnumDeliveryStatus, enumName: 'EnumDeliveryStatus' })
  oldStatus: EnumDeliveryStatus

  @ApiProperty({ enum: EnumDeliveryStatus, enumName: 'EnumDeliveryStatus' })
  newStatus: EnumDeliveryStatus

  @ApiProperty({ enum: EnumPartnerWebhookStatus, enumName: 'EnumPartnerWebhookStatus' })
  status: EnumPartnerWebhookStatus

  @ApiProperty({ type: Number })
  tries: number

  // A short reason: "HTTP 500", "no answer in 5 s", "cannot sign", "no address".
  @ApiProperty({ type: String, nullable: true })
  lastAnswer: string | null

  // Row 387: the same reason as a code (a key of `server.notice`) and values, so the page can say it in Greek. Both null
  // for "HTTP 500", an unknown text and no answer yet: the page then shows `lastAnswer`.
  @ApiProperty({ type: String, nullable: true })
  lastAnswerCode: string | null

  @ApiProperty({ type: Object, nullable: true })
  lastAnswerParams: SentenceParams | null

  @ApiProperty({ type: Date })
  occurredAt: Date

  @ApiProperty({ type: Date, nullable: true })
  deliveredAt: Date | null

  @ApiProperty({ type: Date, nullable: true })
  givenUpAt: Date | null

  @ApiProperty({ type: Date, nullable: true })
  resentAt: Date | null

  constructor(row: PartnerWebhookMessage) {
    this.id = row.id
    this.deliveryId = row.deliveryId
    this.sequence = row.sequence
    this.eventType = row.eventType
    this.oldStatus = row.oldStatus
    this.newStatus = row.newStatus
    this.status = row.status
    this.tries = row.tries
    this.lastAnswer = row.lastAnswer
    const sentence = webhookAnswerSentence(row.lastAnswer)
    this.lastAnswerCode = sentence?.code ?? null
    this.lastAnswerParams = sentence?.params ?? null
    this.occurredAt = row.occurredAt
    this.deliveredAt = row.deliveredAt
    this.givenUpAt = row.givenUpAt
    this.resentAt = row.resentAt
  }
}

// AC-11: the restaurant page's block.
export class PartnerWebhookMessagesAdminDto {
  @ApiProperty({ type: Date, nullable: true })
  lastDeliveredAt: Date | null

  @ApiProperty({ type: Number })
  waitingCount: number

  // Given up in the last 7 days; `givenUp` holds the newest 100 of them.
  @ApiProperty({ type: Number })
  givenUpCount: number

  @ApiProperty({ type: [PartnerWebhookMessageAdminDto] })
  givenUp: PartnerWebhookMessageAdminDto[]

  constructor(data: {
    lastDeliveredAt: Date | null
    waitingCount: number
    givenUpCount: number
    givenUp: PartnerWebhookMessage[]
  }) {
    this.lastDeliveredAt = data.lastDeliveredAt
    this.waitingCount = data.waitingCount
    this.givenUpCount = data.givenUpCount
    this.givenUp = data.givenUp.map((row) => new PartnerWebhookMessageAdminDto(row))
  }
}
