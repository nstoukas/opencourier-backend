import { BadRequestException, ConflictException, HttpStatus, Injectable, Logger } from '@nestjs/common'
import { EnumPartnerAvailabilityAction, EnumUserRole } from '@prisma/types'
import { isEmailTakenError } from 'src/domains/user/login-email'
import * as errors from 'src/errors'
import { EnableOutcome, PartnerAvailabilityChangeRepository } from 'src/persistence/repositories/partner-availability-change.repository'
import { PartnerEntity } from './entities/partner.entity'
import { refusalBody } from 'src/localization/coded-sentence'
import {
  disabledCodedSentence,
  pauseInForce,
  RESTAURANT_ERASED_SENTENCE,
  RESTAURANT_NEEDS_EMAIL_SENTENCE,
} from './partner-availability'

const CHANGES_SHOWN = 50

// Who made a change: a restaurant's own sign in, or an admin.
export type AvailabilityActor = { role: EnumUserRole; userId: string }

// Spec 0029. Every method that changes something writes one record row through `applyChange`; a call
// that changes nothing answers the partner as it is and records nothing.
@Injectable()
export class PartnerAvailabilityDomainService {
  private readonly logger = new Logger(PartnerAvailabilityDomainService.name)

  constructor(private readonly changeRepository: PartnerAvailabilityChangeRepository) {}

  // AC-1. Refused for a disabled restaurant (AC-6).
  async setBusy(partner: PartnerEntity, actor: AvailabilityActor, extraMinutes: number): Promise<PartnerEntity> {
    this.refuseIfDisabled(partner)
    if (partner.busyExtraMinutes === extraMinutes) return partner
    return this.changeRepository.applyChange(
      partner.id,
      { busyExtraMinutes: extraMinutes },
      { action: EnumPartnerAvailabilityAction.BUSY_ON, actorRole: actor.role, actorUserId: actor.userId, extraMinutes }
    )
  }

  async clearBusy(partner: PartnerEntity, actor: AvailabilityActor): Promise<PartnerEntity> {
    this.refuseIfDisabled(partner)
    if (partner.busyExtraMinutes === null) return partner
    return this.changeRepository.applyChange(
      partner.id,
      { busyExtraMinutes: null },
      { action: EnumPartnerAvailabilityAction.BUSY_OFF, actorRole: actor.role, actorUserId: actor.userId }
    )
  }

  // AC-3. Pausing again always resets the end and records a row.
  async pause(partner: PartnerEntity, actor: AvailabilityActor, minutes: number, now: Date): Promise<PartnerEntity> {
    this.refuseIfDisabled(partner)
    const pausedUntil = new Date(now.getTime() + minutes * 60_000)
    return this.changeRepository.applyChange(
      partner.id,
      { pausedUntil },
      { action: EnumPartnerAvailabilityAction.PAUSED, actorRole: actor.role, actorUserId: actor.userId, pausedUntil }
    )
  }

  async resume(partner: PartnerEntity, actor: AvailabilityActor, now: Date): Promise<PartnerEntity> {
    this.refuseIfDisabled(partner)
    if (!pauseInForce(partner.pausedUntil, now)) return partner
    return this.changeRepository.applyChange(
      partner.id,
      { pausedUntil: null },
      { action: EnumPartnerAvailabilityAction.RESUMED, actorRole: actor.role, actorUserId: actor.userId }
    )
  }

  // AC-5. An admin's act, with no check on the restaurant's state beyond "already so".
  async disable(partner: PartnerEntity, actor: AvailabilityActor, reason: string, now: Date): Promise<PartnerEntity> {
    if (partner.disabledAt) return partner
    return this.changeRepository.applyChange(
      partner.id,
      { disabledAt: now, disabledReason: reason },
      { action: EnumPartnerAvailabilityAction.DISABLED, actorRole: actor.role, actorUserId: actor.userId, reason }
    )
  }

  // Leaves any busy mode or pause as it was. Refused once the restaurant's name was erased (spec 0078, AC-19). Anything it
  // asked to erase before is settled in the same write (row 296): disabled again later, its name goes only if it asks again.
  // `newEmail` is already trimmed, lower cased and checked as free. It is used only when the login was erased, and then it
  // is needed (row 297).
  async enable(partner: PartnerEntity, actor: AvailabilityActor, newEmail: string | null = null): Promise<PartnerEntity> {
    if (!partner.disabledAt) return partner
    const enabled = await this.enableWithEmail(partner.id, actor, newEmail)
    if (enabled === 'ERASED') throw new ConflictException(RESTAURANT_ERASED_SENTENCE)
    if (enabled === 'NEEDS_EMAIL') throw new BadRequestException(RESTAURANT_NEEDS_EMAIL_SENTENCE)
    // Who gave the login its email. Ids only, never the address (spec 0013, AC-10).
    if (newEmail && enabled.userEmail === newEmail) {
      this.logger.log(`Admin ${actor.userId} gave partner ${partner.id} a new login email`)
    }
    return enabled
  }

  private async enableWithEmail(partnerId: string, actor: AvailabilityActor, newEmail: string | null): Promise<EnableOutcome> {
    try {
      return await this.changeRepository.enable(partnerId, actor.role, actor.userId, new Date(), newEmail)
    } catch (error) {
      if (isEmailTakenError(error)) throw new errors.CourierEmailTakenException()
      throw error
    }
  }

  async getChanges(partnerId: string) {
    return this.changeRepository.findLatest(partnerId, CHANGES_SHOWN)
  }

  private refuseIfDisabled(partner: PartnerEntity): void {
    if (partner.disabledAt) {
      throw new ConflictException(refusalBody(HttpStatus.CONFLICT, disabledCodedSentence(partner.disabledReason)))
    }
  }
}
