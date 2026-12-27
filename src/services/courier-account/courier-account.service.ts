import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common'
import { CourierStatusNoticeService } from 'src/services/courier-status-notice/courier-status-notice.service'
import { languageOf, translate } from 'src/localization/translate'
import {
  EnumCourierAccountChangeKind,
  EnumCourierDeliverySetting,
  EnumCourierStatus,
  EnumCourierStatusChangeCause,
  EnumUserRole,
} from '@prisma/types'
import * as errors from 'src/errors'
import { ConfigDomainService } from 'src/domains/config/config.domain.service'
import { AuthDomainService } from 'src/domains/auth/auth.domain.service'
import { accountDeactivatedMessage } from 'src/domains/auth/credentials-change'
import { resetKeys } from 'src/domains/auth/password-reset.service'
import { PasswordService } from 'src/domains/auth/password.service'
import { ACCOUNT_SENTENCES, RIDER_DEACTIVATED_SENTENCE } from 'src/domains/courier/account-upkeep'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import {
  EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE,
  emergencyPhoneEdit,
  normalizeEmergencyContactPhone,
  dialableEmergencyPhone,
} from 'src/domains/courier/emergency-contact-phone'
import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
import { freeLoginEmail, isEmailTakenError } from 'src/domains/user/login-email'
import { UserDomainService } from 'src/domains/user/user.domain.service'
import {
  AccountChangeInput,
  AccountChangeWithActor,
  CourierAccountRepository,
  ReactivateOutcome,
  WAIT_FOR_RIDER_ERASE,
} from 'src/persistence/repositories/courier-account.repository'
import { CourierDeviceRepository } from 'src/persistence/repositories/courier-device.repository'
import { CourierRepository } from 'src/persistence/repositories/courier.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { CacheService } from 'src/services/cache/cache.service'
import { CourierCutOffService } from 'src/services/courier-cut-off/courier-cut-off.service'
import { DeliveryEventService } from 'src/services/delivery-event/delivery-event.service'
import { MailService } from 'src/services/mail/mail.service'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { describeError, describeErrorForLog, errorSummaryForLog } from 'src/utils/errorForLog'

// The fields an admin may edit (AC-4, cross check 11): node_uri and the Stripe fields are not here.
export interface CourierAccountEdit {
  firstName?: string
  lastName?: string
  phoneNumber?: string | null
  email?: string
  emergencyContactName?: string | null
  emergencyContactPhone?: string | null
  deliverySetting?: EnumCourierDeliverySetting
  status?: EnumCourierStatus
}

// Cross check 13: at most this many wrong current passwords an hour, per rider.
const WRONG_PASSWORD_TRIES_PER_HOUR = 5
const HOUR_SECONDS = 3600

// Spec 0051 (row 108): rider account upkeep. Deactivating and reactivating a rider, an admin's edit of
// any detail, a rider's own password change and emergency contact, and the record of all of it, which
// the rider and admins read (AC-5). A person decides each of these; the app never does on its own.
@Injectable()
export class CourierAccountService {
  private readonly logger = new Logger(CourierAccountService.name)

  constructor(
    private readonly accounts: CourierAccountRepository,
    private readonly courierRepository: CourierRepository,
    private readonly courierDomainService: CourierDomainService,
    private readonly userDomainService: UserDomainService,
    private readonly passwordService: PasswordService,
    private readonly authDomainService: AuthDomainService,
    private readonly courierCutOffService: CourierCutOffService,
    private readonly deliveryEventService: DeliveryEventService,
    private readonly courierDeviceRepository: CourierDeviceRepository,
    private readonly websocketDispatcher: WebsocketDispatcher,
    private readonly cacheService: CacheService,
    private readonly mailService: MailService,
    private readonly configDomainService: ConfigDomainService,
    private readonly prisma: PrismaService,
    // Spec 0066: tells the rider's phone an admin changed their status. Last and optional for TypeScript only, so tests
    // that build this service with the older argument list still compile; Nest always injects it (its module is global).
    private readonly courierStatusNoticeService?: CourierStatusNoticeService
  ) {}

  // AC-1, cross checks 1, 4, 6, 8. The checks and writes commit together; then the rider is cut off
  // (sockets, devices, Offline with cause DEACTIVATED, open offers ended) and any reset code dropped.
  async deactivate(courierId: string, adminUserId: string, reason: string): Promise<CourierEntity> {
    const result = await this.accounts.deactivate(courierId, adminUserId, reason, new Date())
    switch (result.outcome) {
      case 'MISSING':
        throw new errors.NotFoundException('Courier not found')
      case 'ALREADY':
        throw new ConflictException(ACCOUNT_SENTENCES.alreadyDeactivated)
      case 'IS_ADMIN':
        throw new ConflictException(ACCOUNT_SENTENCES.isAdmin)
      case 'IN_SOS':
        throw new ConflictException(ACCOUNT_SENTENCES.inSos)
      case 'HOLDS_JOB':
        throw new ConflictException(ACCOUNT_SENTENCES.holdsJob)
    }
    const courier = await this.courierDomainService.getByIdOrThrow(courierId)
    await this.courierCutOffService.cutOff(courier, adminUserId, EnumCourierStatusChangeCause.DEACTIVATED)
    await this.forgetResetsOf(result.userId)
    // Ids and counts only, never the reason (it can name a person).
    this.logger.log(
      `Admin ${adminUserId} deactivated courier ${courierId}; ${result.droppedBookings} shift booking(s) dropped`
    )
    return this.courierDomainService.getByIdOrThrow(courierId)
  }

  // AC-3, cross check 9: the same login and history; the rider sets a new password through Forgot
  // password (or an admin sets one with the existing route when mail is off).
  async reactivate(
    courierId: string,
    adminUserId: string,
    reason: string | null,
    email: string | null = null
  ): Promise<CourierEntity> {
    // A rider who still has a login keeps it, so a new email is not even checked (Edit details changes that one).
    const newEmail = (await this.accounts.hasLogin(courierId)) ? null : await freeLoginEmail(this.userDomainService, email)
    const result = await this.reactivateWithEmail(courierId, adminUserId, reason, newEmail)
    if (result.outcome === 'MISSING') throw new errors.NotFoundException('Courier not found')
    if (result.outcome === 'NOT_DEACTIVATED') throw new ConflictException(ACCOUNT_SENTENCES.notDeactivated)
    if (result.outcome === 'ERASED') throw new ConflictException(ACCOUNT_SENTENCES.erased)
    if (result.outcome === 'NEEDS_EMAIL') throw new BadRequestException(ACCOUNT_SENTENCES.needsEmail)
    // Cross check 9 (review fix): back Offline, whatever a failed cut off or a status change in flight left.
    try {
      const changed = await this.courierDomainService.changeStatus(
        courierId,
        EnumCourierStatus.OFFLINE,
        EnumCourierStatusChangeCause.ADMIN,
        adminUserId
      )
      // Spec 0066 (AC-6): sent right after the change committed, before work that may throw; never throws.
      await this.courierStatusNoticeService?.afterChange(courierId, EnumCourierStatus.OFFLINE, EnumCourierStatusChangeCause.ADMIN, changed)
      await this.deliveryEventService.handleCourierStatusChanged(courierId, EnumCourierStatus.OFFLINE)
    } catch (error) {
      this.logger.error(
        `Could not set reactivated courier ${courierId} Offline: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }
    this.logger.log(`Admin ${adminUserId} reactivated courier ${courierId}`)
    return this.courierDomainService.getByIdOrThrow(courierId)
  }

  private async reactivateWithEmail(
    courierId: string,
    adminUserId: string,
    reason: string | null,
    newEmail: string | null
  ): Promise<ReactivateOutcome> {
    try {
      return await this.accounts.reactivate(courierId, adminUserId, reason, new Date(), newEmail)
    } catch (error) {
      if (isEmailTakenError(error)) throw new errors.CourierEmailTakenException()
      throw error
    }
  }

  // AC-4, AC-5, cross checks 7 and 11. Only the named fields are read from the input (the pipe keeps
  // whatever a client sends). Each changed field leaves one row; an unchanged one leaves none.
  async editByAdmin(courierId: string, input: CourierAccountEdit, adminUserId: string): Promise<CourierEntity> {
    const current = await this.prisma.courier.findUnique({
      where: { id: courierId },
      include: { user: { select: { id: true, email: true, role: true } } },
    })
    if (!current) throw new errors.NotFoundException('Courier not found')
    // Spec 0078 (AC-11): the nightly job never looks at an erased rider again, so a name or phone typed here would stay
    // for good.
    if (current.personalErasedAt) throw new ConflictException(ACCOUNT_SENTENCES.erased)

    // Row 269: a changed emergency phone must be + and the country code, the rule the rider's own save follows (row 227).
    // Checked before anything is written, the status included, so a refused edit changes nothing.
    const emergencyPhone = emergencyPhoneEdit(input.emergencyContactPhone, current.emergencyContactPhone)
    if (emergencyPhone.kind === 'refused') throw new BadRequestException(EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE)
    // Row 384: the rider's own phone by the same rule, which the restaurant and dispatch call.
    const ownPhone = emergencyPhoneEdit(input.phoneNumber, current.phoneNumber)
    if (ownPhone.kind === 'refused') throw new BadRequestException(EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE)

    // Cross check 11: the email trimmed and lower cased, unique ignoring case.
    // Review fixes: `null` reads as not sent (it was a 500), and a stored email with capitals is not a change
    // (it signed the rider out on an unchanged save).
    const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : undefined
    const emailChanged =
      email !== undefined && email !== '' && email !== (current.user.email ?? '').trim().toLowerCase()
    // Row 301 (spec 0078, AC-18): a rider who left and whose login was erased gets a new email only from Reactivate, which
    // also settles the erase they asked for. Before the status too, so a refused edit changes nothing.
    if (emailChanged && current.deactivatedAt && !current.user.email) {
      throw new BadRequestException(ACCOUNT_SENTENCES.needsEmail)
    }

    // Spec 0051 (cross check 7): a deactivated rider can only be Offline.
    if (input.status && current.deactivatedAt && input.status !== EnumCourierStatus.OFFLINE) {
      throw new ConflictException(RIDER_DEACTIVATED_SENTENCE)
    }

    const courierData: Record<string, string | null> = {}
    const changes: AccountChangeInput[] = []
    const consider = (field: keyof CourierAccountEdit, next: string | null | undefined, before: string | null) => {
      if (next === undefined || next === before) return
      courierData[field] = next
      changes.push({
        courierId,
        actorUserId: adminUserId,
        actorIsRider: false,
        kind: EnumCourierAccountChangeKind.FIELD_EDITED,
        field,
        oldValue: before,
        newValue: next,
      })
    }
    consider('firstName', input.firstName?.trim(), current.firstName)
    consider('lastName', input.lastName?.trim(), current.lastName)
    consider('phoneNumber', ownPhone.kind === 'set' ? ownPhone.phone : undefined, current.phoneNumber)
    consider('emergencyContactName', blankToNull(input.emergencyContactName), current.emergencyContactName)
    consider(
      'emergencyContactPhone',
      emergencyPhone.kind === 'set' ? emergencyPhone.phone : undefined,
      current.emergencyContactPhone
    )
    // `?? undefined`: a null, which the input lets through, reads as not sent. The column can't hold one.
    consider('deliverySetting', input.deliverySetting ?? undefined, current.deliverySetting)

    if (emailChanged) {
      // Review fix: a login that is also an admin is never signed out by this route, as the set password route.
      if (current.user.role.includes(EnumUserRole.ADMIN)) throw new ConflictException(ACCOUNT_SENTENCES.isAdmin)
      const other = await this.userDomainService.findUserWithEmailIgnoringCase(email)
      if (other && other.id !== current.user.id) throw new errors.CourierEmailTakenException()
      changes.push({
        courierId,
        actorUserId: adminUserId,
        actorIsRider: false,
        kind: EnumCourierAccountChangeKind.FIELD_EDITED,
        field: 'email',
        oldValue: current.user.email,
        newValue: email,
      })
    }
    if (courierData.phoneNumber) {
      const other = await this.courierRepository.findByPhoneNumber(courierData.phoneNumber)
      if (other && other.id !== courierId) throw new errors.CourierPhoneTakenException()
    }

    // Row 322: every refusal that can be known beforehand is above this line, because the status can't be undone: it
    // tells the rider's phone and ends their open offers. The status first, then the details (spec 0040, spec 0002).
    if (input.status) {
      const changed = await this.courierDomainService.changeStatus(
        courierId,
        input.status,
        EnumCourierStatusChangeCause.ADMIN,
        adminUserId
      )
      // Spec 0066 (AC-6): the rider's phone learns it at once, live and by push, before work that may throw.
      await this.courierStatusNoticeService?.afterChange(courierId, input.status, EnumCourierStatusChangeCause.ADMIN, changed)
      await this.deliveryEventService.handleCourierStatusChanged(courierId, input.status)
    }
    if (changes.length === 0) return this.courierDomainService.getByIdOrThrow(courierId)

    try {
      await this.saveEdit(courierId, current.user.id, courierData, emailChanged ? email : undefined, changes)
    } catch (error) {
      // Two admins saving the same value at once: the unique index stops the second (row 121's filter).
      // Row 322, ruled: the second save's status stands although its details are refused. No earlier check can see this
      // one coming, and the status is what that admin asked for, on the record.
      if (error instanceof Error && error.name === 'PrismaClientKnownRequestError') {
        const target = String((error as { meta?: { target?: unknown } }).meta?.target ?? '')
        if (target.includes('phoneNumber')) throw new errors.CourierPhoneTakenException()
        if (target.includes('email')) throw new errors.CourierEmailTakenException()
      }
      throw error
    }

    if (emailChanged && email) {
      await this.forgetResetsOf(current.user.id)
      await this.tellOldAddress(current.user.email, email, current.user.id)
    }
    // Ids and field names only, never the values (personal data).
    this.logger.log(`Admin ${adminUserId} edited courier ${courierId}: ${changes.map((c) => c.field).join(', ')}`)
    return this.courierDomainService.getByIdOrThrow(courierId)
  }

  // The writes of an admin's edit and their record, all or nothing.
  // Row 302: an erase can land after `editByAdmin` read the rider, so its two refusals about erased details are asked
  // again under the lock. A throw here undoes everything in the transaction.
  private async saveEdit(
    courierId: string,
    userId: string,
    courierData: Record<string, string | null>,
    newEmail: string | undefined,
    changes: AccountChangeInput[]
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const stored = await this.accounts.lockForEdit(courierId, tx)
      if (stored.personalErasedAt) throw new ConflictException(ACCOUNT_SENTENCES.erased)
      if (newEmail && stored.deactivatedAt && !stored.email) throw new BadRequestException(ACCOUNT_SENTENCES.needsEmail)

      // A changed email ends every session (AC-4); the password stays.
      if (newEmail) {
        await tx.user.update({ where: { id: userId }, data: { email: newEmail, credentialsChangedAt: new Date() } })
        // Spec 0117 (AC-12): and every phone's sign in, with its offer alerts.
        await tx.courierLogin.deleteMany({ where: { courierId } })
      }
      if (Object.keys(courierData).length > 0) await tx.courier.update({ where: { id: courierId }, data: courierData })
      // `keyof typeof stored` is TypeScript for "one of the names in `stored`".
      const before = (field: string) => stored[field as keyof typeof stored] as string | null
      const recorded = changes.map((change) => (change.field ? { ...change, oldValue: before(change.field) } : change))
      // Another admin may have saved the same value meanwhile: then nothing changed, and there is no row to leave.
      await this.accounts.record(recorded.filter((change) => change.oldValue !== change.newValue), tx)
    })
  }

  // AC-5, AC-6, AC-7: the record, newest first.
  async history(courierId: string): Promise<AccountChangeWithActor[]> {
    return this.accounts.listFor(courierId)
  }

  // AC-5, cross check 10: an admin's set password and a rider's reset by email leave a row too.
  // Review fix: logged, never thrown, because the password is already saved when this runs.
  async recordPasswordChange(courierId: string, actor: { adminUserId: string } | 'rider'): Promise<void> {
    try {
      await this.accounts.record([
        {
          courierId,
          actorUserId: actor === 'rider' ? null : actor.adminUserId,
          actorIsRider: actor === 'rider',
          kind: EnumCourierAccountChangeKind.PASSWORD_CHANGED,
        },
      ])
    } catch (error) {
      this.logger.error(
        `Could not record the password change of courier ${courierId}: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }
  }

  // AC-8, cross check 13: the rider's own change. Wrong current passwords are limited per hour; the new
  // one must differ. Spec 0117 (AC-12): every other phone's sign in ends, in the same transaction; this phone (`loginId`)
  // keeps its own, with its offer alerts and its live connection, and gets fresh tokens.
  async changeOwnPassword(
    courier: CourierEntity,
    input: { currentPassword: string; newPassword: string },
    loginId: string
  ) {
    const user = await this.userDomainService.findById(courier.userId)
    const triesKey = `password-change-tries:${user.id}`
    const tries = Number((await this.cacheService.get<number>(triesKey)) ?? 0)
    if (tries >= WRONG_PASSWORD_TRIES_PER_HOUR) throw new BadRequestException(ACCOUNT_SENTENCES.tooManyTries)
    if (!user.password || !(await this.passwordService.compare(input.currentPassword, user.password))) {
      await this.cacheService.increment(triesKey, HOUR_SECONDS)
      throw new BadRequestException(ACCOUNT_SENTENCES.wrongCurrentPassword)
    }
    if (await this.passwordService.compare(input.newPassword, user.password)) {
      throw new BadRequestException(ACCOUNT_SENTENCES.samePassword)
    }
    const hashed = await this.passwordService.hash(input.newPassword)
    const saved = await this.prisma.$transaction(async (tx) => {
      // Row 323: asked again under the lock, for a rider deactivated since they signed in. `password: user.password` in
      // the condition: an admin's new password saved in this moment is never overwritten.
      const stored = await this.accounts.lockForEdit(courier.id, tx)
      if (stored.deactivatedAt) return false
      const now = new Date()
      const { count } = await tx.user.updateMany({
        where: { id: user.id, password: user.password },
        data: { password: hashed, credentialsChangedAt: now },
      })
      if (count === 0) return false
      // Signed out from another phone meanwhile: the throw undoes the password too.
      const kept = await tx.courierLogin.updateMany({
        where: { id: loginId, courierId: courier.id },
        data: { expiresAt: this.authDomainService.riderLoginEnd(now) },
      })
      if (kept.count === 0) throw new errors.SignedOutException()
      await tx.courierLogin.deleteMany({ where: { courierId: courier.id, id: { not: loginId } } })
      await this.accounts.record(
        [
          {
            courierId: courier.id,
            actorUserId: null,
            actorIsRider: true,
            kind: EnumCourierAccountChangeKind.PASSWORD_CHANGED,
          },
        ],
        tx
      )
      return true
    }, WAIT_FOR_RIDER_ERASE)
    if (!saved) {
      await this.authDomainService.refuseIfDeactivated(user)
      throw new BadRequestException(ACCOUNT_SENTENCES.wrongCurrentPassword)
    }
    await this.cacheService.delete(triesKey)
    // Logged, never thrown: the other phones are refused at their next request anyway.
    try {
      await this.websocketDispatcher.disconnectOtherLogins(user.id, loginId)
    } catch (error) {
      this.logger.error(
        `Could not close the connections of courier ${courier.id}: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }
    this.logger.log(`Courier ${courier.id} changed their password`)
    // A session issued now is newer than credentialsChangedAt to the second (iat is in whole seconds and
    // the check lets the same second pass), so this phone stays signed in.
    return this.authDomainService.sessionForRiderLogin(await this.userDomainService.findById(user.id), loginId)
  }

  // Cross check 12: the rider's own emergency contact, saved on the server; not recorded (the rider's own).
  // Row 227: the phone must be + and the country code (400, coded EMERGENCY_PHONE_NOT_INTERNATIONAL), stored
  // without spaces, dashes, dots or brackets; an empty phone still clears it. Checked before anything is written.
  // Row 323: a deactivation erases the contact, so a save that lands just after it is refused, as their sign in is.
  async setOwnEmergencyContact(courier: CourierEntity, name: string | null, phone: string | null): Promise<void> {
    const storedPhone = normalizeEmergencyContactPhone(phone ?? '')
    if (storedPhone === null) throw new BadRequestException(EMERGENCY_PHONE_NOT_INTERNATIONAL_MESSAGE)
    const { count } = await this.prisma.courier.updateMany({
      where: { id: courier.id, deactivatedAt: null },
      data: { emergencyContactName: blankToNull(name) ?? null, emergencyContactPhone: storedPhone || null },
    })
    if (count > 0) return
    await this.authDomainService.refuseIfDeactivated({ id: courier.userId, role: [EnumUserRole.COURIER] })
    // Only if the rider was reactivated between the two lines above: still not saved, so still refused.
    throw new errors.AccountDeactivatedException(accountDeactivatedMessage(null))
  }

  // The rider's own emergency contact, and an admin's view of it (never on the courier list).
  async emergencyContactOf(courierId: string): Promise<{ name: string | null; phone: string | null }> {
    const row = await this.prisma.courier.findUnique({
      where: { id: courierId },
      select: { emergencyContactName: true, emergencyContactPhone: true },
    })
    return { name: row?.emergencyContactName ?? null, phone: dialableEmergencyPhone(row?.emergencyContactPhone ?? null) }
  }

  // Cross checks 2 and 11: a deactivation or a changed email drops any reset code in flight and its guards,
  // so an old code can never sign the rider in again. Logged by id on failure, never thrown.
  private async forgetResetsOf(userId: string): Promise<void> {
    for (const key of Object.values(resetKeys(userId))) {
      try {
        await this.cacheService.delete(key)
      } catch (error) {
        this.logger.error(`Could not drop a password reset key of user ${userId}`)
      }
    }
  }

  // Cross check 11: a notice to the OLD address. Mail off, or a failure: logged by id, never the addresses.
  // Spec 0054 (cross check 8): in the rider's own language (User.language), from src/localization.
  private async tellOldAddress(oldEmail: string | null, newEmail: string, userId: string): Promise<void> {
    if (!oldEmail || !this.mailService.isConfigured()) return
    try {
      // The whole row, not a select: the generated client learns `language` only after spec 0054's migration.
      const user = await this.prisma.user.findUnique({ where: { id: userId } })
      const language = languageOf((user as { language?: string } | null)?.language)
      const stored = (await this.configDomainService.instanceConfig.getDetails()).name as string | undefined
      const coop = (stored ?? '').trim() || translate(language, 'server.mail.coopFallback')
      const text = translate(language, 'server.mail.emailChangedBody', { coop, newEmail })
      await this.mailService.send({
        to: oldEmail,
        subject: translate(language, 'server.mail.emailChangedSubject', { coop }),
        text,
        html: `<p>${escapeHtml(text)}</p>`,
      })
    } catch (error) {
      this.logger.error(`Could not send the email change notice of user ${userId}: ${describeError(error)}`)
    }
  }
}

function blankToNull(value: string | null | undefined): string | null | undefined {
  if (value === undefined) return undefined
  const trimmed = value?.trim() ?? ''
  return trimmed === '' ? null : trimmed
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}
