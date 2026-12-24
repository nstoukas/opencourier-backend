import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger } from '@nestjs/common'
import { ACCOUNT_SENTENCES } from 'src/domains/courier/account-upkeep'
import { AuthDomainService } from 'src/domains/auth/auth.domain.service'
import { PasswordService } from 'src/domains/auth/password.service'
import { adminLabel, byLabelInGreek, storedDisplayName } from 'src/domains/user/admin-label'
import {
  DASHBOARD_LOGIN_SENTENCES,
  DashboardRole,
  dashboardRoleOf,
  isAlsoRiderOrRestaurant,
} from 'src/domains/user/dashboard-login'
import { UserEntity } from 'src/domains/user/entities/user.entity'
import { freeLoginEmail, isEmailTakenError } from 'src/domains/user/login-email'
import { UserDomainService } from 'src/domains/user/user.domain.service'
import * as errors from 'src/errors'
import {
  DashboardLoginChangeRow,
  DashboardLoginEdit,
  DashboardLoginRefusal,
  DashboardLoginRepository,
  DashboardLoginRow,
} from 'src/persistence/repositories/dashboard-login.repository'
import { WebsocketDispatcher } from 'src/services/websocket/models/WebsocketDispatcher'
import { describeErrorForLog, errorSummaryForLog } from 'src/utils/errorForLog'

export interface DashboardLogin {
  id: string
  label: string
  displayName: string | null
  email: string | null
  role: DashboardRole
  closedAt: Date | null
  isMe: boolean
  alsoRiderOrRestaurant: boolean
}

// Spec 0108: who may use the dashboard. Admins create, close and reopen logins, change their role and set passwords; anyone
// signed in there changes their own password. No log line or answer holds a password or its hash: only ids.
@Injectable()
export class DashboardLoginService {
  private readonly logger = new Logger(DashboardLoginService.name)

  constructor(
    private readonly logins: DashboardLoginRepository,
    private readonly userDomainService: UserDomainService,
    private readonly authDomainService: AuthDomainService,
    private readonly passwordService: PasswordService,
    private readonly websocketDispatcher: WebsocketDispatcher
  ) {}

  // Open ones first, then by label.
  async list(me: UserEntity): Promise<DashboardLogin[]> {
    const rows = await this.logins.findAll()
    return rows
      .map((row) => toLogin(row, me.id))
      .sort((a, b) => Number(a.closedAt !== null) - Number(b.closedAt !== null) || byLabelInGreek(a, b))
  }

  async changes(userId: string): Promise<DashboardLoginChangeRow[]> {
    if (!(await this.logins.exists(userId))) throw new errors.NotFoundException(DASHBOARD_LOGIN_SENTENCES.notFound)
    return this.logins.findChanges(userId)
  }

  // AC-13.
  async create(
    admin: UserEntity,
    input: { displayName: string; email: string; password: string; role: DashboardRole }
  ): Promise<DashboardLogin> {
    const displayName = storedDisplayName(input.displayName)
    if (!displayName) throw new BadRequestException(DASHBOARD_LOGIN_SENTENCES.nameMissing)
    // 409 when any login has this email, in any case of letters.
    const email = await freeLoginEmail(this.userDomainService, input.email)
    // The route's own check already refused a missing email; this only tells the type so.
    if (!email) throw new errors.BadRequestException('An email is needed')
    const passwordHash = await this.passwordService.hash(input.password)
    try {
      const created = await this.logins.create(
        admin.id,
        { email, displayName, passwordHash, role: input.role },
        new Date()
      )
      if (created === 'ACTOR_NOT_ADMIN') return await this.refuse(created, admin.id)
      this.logger.log(`Dashboard login ${created.id} created as ${input.role} by ${admin.id}`)
      return toLogin(created, admin.id)
    } catch (error) {
      // Two admins giving the same email at once both pass the check above; the database stops the second.
      if (isEmailTakenError(error)) throw new errors.CourierEmailTakenException()
      throw error
    }
  }

  async close(admin: UserEntity, userId: string): Promise<DashboardLogin> {
    return this.change(admin, userId, { kind: 'CLOSED' })
  }

  async reopen(admin: UserEntity, userId: string, password: string): Promise<DashboardLogin> {
    return this.change(admin, userId, { kind: 'REOPENED', passwordHash: await this.passwordService.hash(password) })
  }

  async changeRole(admin: UserEntity, userId: string, role: DashboardRole): Promise<DashboardLogin> {
    return this.change(admin, userId, { kind: 'ROLE_CHANGED', role })
  }

  async setPassword(admin: UserEntity, userId: string, password: string): Promise<void> {
    await this.change(admin, userId, { kind: 'PASSWORD_SET', passwordHash: await this.passwordService.hash(password) })
  }

  // AC-18: answers a session issued after the change, so this browser stays in while every other one is signed out.
  async changeOwnPassword(me: UserEntity, input: { currentPassword: string; newPassword: string }) {
    // Read again: the password as stored now is what the write below compares with.
    const user = await this.userDomainService.findById(me.id)
    if (isAlsoRiderOrRestaurant(user)) throw new ConflictException(DASHBOARD_LOGIN_SENTENCES.mixed)
    if (!user.password || !(await this.passwordService.compare(input.currentPassword, user.password))) {
      throw new ForbiddenException(ACCOUNT_SENTENCES.wrongCurrentPassword)
    }
    if (await this.passwordService.compare(input.newPassword, user.password)) {
      throw new BadRequestException(ACCOUNT_SENTENCES.samePassword)
    }
    const newHash = await this.passwordService.hash(input.newPassword)
    if (!(await this.logins.setOwnPassword(user.id, user.password, newHash, new Date()))) {
      // Closed meanwhile (that is what they read), or an admin set another password: the current one is no longer right.
      this.authDomainService.refuseIfClosed(await this.userDomainService.findById(user.id))
      throw new ForbiddenException(ACCOUNT_SENTENCES.wrongCurrentPassword)
    }
    this.logger.log(`Dashboard login ${user.id} changed their own password`)
    await this.disconnect(user.id)
    return this.authDomainService.createSessionForUser(await this.userDomainService.findById(user.id))
  }

  private async change(admin: UserEntity, userId: string, edit: DashboardLoginEdit): Promise<DashboardLogin> {
    const result = await this.logins.change(admin.id, userId, edit, () => new Date())
    // A refusal is a word; a login is an object.
    if (typeof result === 'string') return this.refuse(result, admin.id, edit)
    this.logger.log(`Dashboard login ${userId}: ${edit.kind} by ${admin.id}`)
    // After the transaction, so a page that connects again at once already meets the new state.
    await this.disconnect(userId)
    return toLogin(result, admin.id)
  }

  // `Promise<never>`: this always throws, so a caller can `return` it whatever it promised.
  private async refuse(refusal: DashboardLoginRefusal, actorUserId: string, edit?: DashboardLoginEdit): Promise<never> {
    switch (refusal) {
      case 'MISSING':
        throw new errors.NotFoundException(DASHBOARD_LOGIN_SENTENCES.notFound)
      case 'OWN':
        throw new ConflictException(DASHBOARD_LOGIN_SENTENCES.own)
      case 'MIXED':
        throw new ConflictException(DASHBOARD_LOGIN_SENTENCES.mixed)
      case 'CLOSED':
        throw new ConflictException(
          edit?.kind === 'CLOSED' ? DASHBOARD_LOGIN_SENTENCES.alreadyClosed : DASHBOARD_LOGIN_SENTENCES.closed
        )
      case 'OPEN':
        throw new ConflictException(DASHBOARD_LOGIN_SENTENCES.alreadyOpen)
      case 'SAME_ROLE':
        throw new ConflictException(DASHBOARD_LOGIN_SENTENCES.sameRole)
      case 'ACTOR_NOT_ADMIN':
        this.authDomainService.refuseIfClosed(await this.userDomainService.findById(actorUserId))
        throw new errors.ForbiddenException('Only an admin can change a dashboard login')
    }
  }

  // The change is already saved, so a failure here is logged and not thrown: every request is refused by then anyway.
  private async disconnect(userId: string): Promise<void> {
    try {
      await this.websocketDispatcher.disconnectUser(userId)
    } catch (error) {
      this.logger.error(
        `Could not close the connections of dashboard login ${userId}: ${errorSummaryForLog(error)}`,
        describeErrorForLog(error).stack
      )
    }
  }
}

function toLogin(row: DashboardLoginRow, myId: string): DashboardLogin {
  return {
    id: row.id,
    label: adminLabel(row),
    displayName: row.displayName,
    email: row.email,
    role: dashboardRoleOf(row),
    closedAt: row.closedAt,
    isMe: row.id === myId,
    alsoRiderOrRestaurant: isAlsoRiderOrRestaurant(row),
  }
}
