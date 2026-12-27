import { Injectable, Logger } from '@nestjs/common'
import { Language } from 'src/localization/translate'
import { EnumUserRole } from '@prisma/types'
import { assign } from 'lodash'
import { AblyService } from 'src/integrations/ably/ably.service'
import * as errors from '../../errors'
import { isRecordNotFoundError } from '../../prisma.util'
import { CourierDomainService } from '../courier/courier.domain.service'
import { PartnerDomainService } from '../partner/partner.domain.service'
import { UserEntity } from '../user/entities/user.entity'
import { UserDomainService } from '../user/user.domain.service'
import { IEmailLogin } from './interfaces/IEmailLogin'
import { PasswordService } from './password.service'
import { TokenService } from './token.service'
import { API_KEY_DOES_NOT_WORK_MESSAGE, hashApiKey } from './api-key'
import {
  CREDENTIALS_CHANGED_MESSAGE,
  accountDeactivatedMessage,
  isIssuedBeforeCredentialsChange,
} from './credentials-change'
import { ConfigDomainService } from '../config/config.domain.service'
import { CourierLoginRepository } from 'src/persistence/repositories/courier-login.repository'
import { SignedInPhone, storedPhoneModel, storedPlatform } from '../courier-login/signed-in-phone'
import { loginIdOf } from './courier-login-token'

// What a wrong email or password answers, and (spec 0117, AC-13) a password that changed while the rider was signing in.
const wrongCredentials = () => new errors.ForbiddenException('These credentials are incorrect')

@Injectable()
export class AuthDomainService {
  private readonly logger = new Logger(AuthDomainService.name)

  constructor(
    private userDomainService: UserDomainService,
    private courierDomainService: CourierDomainService,
    private partnerDomainService: PartnerDomainService,
    private passwordService: PasswordService,
    private tokenService: TokenService,
    private ablyService: AblyService,
    // Spec 0051. Optional (`?`) only so tests that build this service by hand keep compiling; Nest always
    // injects it. Without it, the deactivated message says "contact the co-op".
    private configDomainService?: ConfigDomainService,
    // Spec 0117: the phones signed in to a rider's account. Optional for the same reason; without it no rider gets in.
    private courierLoginRepository?: CourierLoginRepository
  ) {}

  private get courierLogins(): CourierLoginRepository {
    if (!this.courierLoginRepository) throw new Error('CourierLoginRepository was not injected')
    return this.courierLoginRepository
  }

  // Spec 0051 (AC-2, cross check 2): every door refuses a deactivated rider with ACCOUNT_DEACTIVATED, before
  // the credentials changed check, so the app always learns the real reason. Users with no rider pass.
  async refuseIfDeactivated(user: { id: string; role: EnumUserRole[] }): Promise<void> {
    if (!user.role.includes(EnumUserRole.COURIER)) return
    if (!(await this.courierDomainService.isUserDeactivated(user.id))) return
    let phone: string | null = null
    try {
      phone = (await this.configDomainService?.instanceConfig.getDispatchPhoneNumber()) ?? null
    } catch {
      // The message still goes out, with the plain words.
    }
    throw new errors.AccountDeactivatedException(accountDeactivatedMessage(phone))
  }

  // Spec 0108 (AC-14): a dashboard login an admin closed is refused at the same doors, also before the credentials changed
  // check: closing changes both, and the person should read that the login is closed.
  refuseIfClosed(user: { closedAt: Date | null }, status: 401 | 403 = 401): void {
    if (user.closedAt) throw new errors.LoginClosedException(status)
  }

  async verifyUniqueEmailInput(email: string) {
    const result = await this.userDomainService.findUserWithEmail(email)

    if (result) {
      throw new errors.UserExistsException('A user with this email already exists')
    }

    return { body: 'valid' }
  }

  async loginWithEmail(input: IEmailLogin) {
    const user = await this.proveByPassword(input)

    // The token carries the stored email, never the typed one: every later request, refresh and
    // socket handshake looks the user up by it, exactly (spec 0013, cross check).
    const session = await this.tokenService.createEmailAuthSession({
      sub: user.id,
      email: user.email || '',
      role: user.role,
    })

    return assign({
      session,
      user,
    })
  }

  // Spec 0117: a rider's sign in. The same proof as above, then a line for this phone, which its tokens name.
  async loginRider(input: IEmailLogin, phone: SignedInPhone) {
    const user = await this.proveByPassword(input)
    return this.openRiderSession(user, user.password, phone)
  }

  // Spec 0117 (AC-13): opens a rider's sign in, after a login or a reset by email. `provenPassword` is the stored hash the
  // person proved (login) or has just saved (reset): with another one stored by now, there is no line and no token.
  async openRiderSession(user: UserEntity, provenPassword: string | null, phone: SignedInPhone) {
    this.refuseIfClosed(user)
    const courierId = await this.courierIdOf(user)
    const now = new Date()
    const loginId =
      provenPassword &&
      (await this.courierLogins.open({
        courierId,
        provenPassword,
        platform: storedPlatform(phone.platform),
        phoneModel: storedPhoneModel(phone.phoneModel),
        now,
        expiresAt: this.tokenService.refreshTokenEnd(now),
      }))
    if (!loginId) {
      // `open` refuses a deactivated rider too: they read that, not a wrong password.
      await this.refuseIfDeactivated(user)
      throw wrongCredentials()
    }
    return this.sessionForRiderLogin(user, loginId)
  }

  // Fresh tokens on a sign in that exists: a renewal, or the rider's own new password.
  async sessionForRiderLogin(user: UserEntity, loginId: string) {
    const session = await this.tokenService.createEmailAuthSession({
      sub: user.id,
      email: user.email || '',
      role: user.role,
      loginId,
    })
    return { session, user }
  }

  // When a sign in renewed at `now` ends.
  riderLoginEnd(now: Date): Date {
    return this.tokenService.refreshTokenEnd(now)
  }

  // A login with the rider role but no rider behind it (a dev script account) can't sign in to the app.
  private async courierIdOf(user: UserEntity): Promise<string> {
    const notARider = new errors.ForbiddenException('You are not allowed to login as courier')
    if (!user.role.includes(EnumUserRole.COURIER)) throw notARider
    try {
      return (await this.courierDomainService.getByUserId(user.id)).id
    } catch (error) {
      if (error instanceof Error && isRecordNotFoundError(error)) throw notARider
      throw error
    }
  }

  private async proveByPassword(input: IEmailLogin): Promise<UserEntity> {
    const { email, password } = input

    // The email as typed first (today's behavior), then trimmed and lower cased, the form the
    // admin stores (spec 0013, AC-8). A stored email with capitals still logs in.
    let user = await this.validateUser(password, email)
    const normalised = email.trim().toLowerCase()
    // Only when no account has the email exactly as typed: after a wrong password on that account,
    // trying another account that differs only in capitals would log in to the wrong one (row 16
    // review).
    if (!user && normalised !== email && !(await this.userDomainService.findUserWithEmail(email))) {
      user = await this.validateUser(password, normalised)
    }

    if (!user) {
      throw wrongCredentials()
    }
    // Spec 0051: only after the password was proven, so a stranger learns nothing about the account.
    await this.refuseIfDeactivated(user)
    this.refuseIfClosed(user, 403)
    return user
  }

  // A session for a dashboard login after its own new password (spec 0108, AC-18). Never for a rider: their tokens must
  // name a sign in (`openRiderSession`, `sessionForRiderLogin`).
  async createSessionForUser(user: UserEntity) {
    await this.refuseIfDeactivated(user)
    this.refuseIfClosed(user)
    const session = await this.tokenService.createEmailAuthSession({
      sub: user.id,
      email: user.email || '',
      role: user.role,
    })
    return { session, user }
  }

  async loginPartnerWithUsername(input: { email: string; password: string }) {
    const { email, password } = input
    const user = await this.validateUser(password, email)

    if (!user) {
      throw wrongCredentials()
    }

    if (!user.role.includes(EnumUserRole.PARTNER)) {
      throw new errors.ForbiddenException('You are not allowed to login as partner')
    }

    // Spec 0037, AC-2 and AC-8: signing in never makes or returns an API key. Only an admin makes one,
    // seen once, so the password no longer unlocks the key.
    const session = await this.tokenService.createEmailAuthSession({
      sub: user.id,
      email: user.email || '',
      role: user.role,
    })

    return assign({
      session,
      user,
    })
  }

  // A rider's renewal, the only one there is. Spec 0117 (AC-4): it keeps the sign in and moves its end, in one conditional
  // write. A sign in that ended meanwhile gets no new tokens.
  async refreshTokens(userId: string, refreshToken: string) {
    const payload = this.tokenService.decodeRefreshToken(refreshToken)

    if (payload.sub !== userId) {
      throw new errors.ForbiddenException('Invalid refresh token')
    }

    const user = await this.userDomainService.findById(userId)
    await this.refuseIfDeactivated(user)
    this.refuseIfClosed(user)

    const loginId = loginIdOf(payload)
    const now = new Date()
    if (!loginId || !(await this.courierLogins.renew(loginId, user.id, now, this.riderLoginEnd(now)))) {
      throw new errors.SignedOutException()
    }
    return this.sessionForRiderLogin(user, loginId)
  }

  // Spec 0054 (AC-2): the language a restaurant or an admin chose in the web app's header.
  async setLanguage(userId: string, language: Language): Promise<void> {
    await this.userDomainService.setLanguage(userId, language)
  }

  // Row 268: the admin's own display name; answers what was stored (trimmed, or null).
  async setDisplayName(userId: string, displayName: string | null): Promise<string | null> {
    return this.userDomainService.setDisplayName(userId, displayName)
  }

  async getMe(userId: string) {
    try {
      return this.userDomainService.findById(userId)
    } catch (error) {
      if (error instanceof Error && isRecordNotFoundError(error)) {
        throw new errors.ForbiddenException(`User with ID ${userId} does not exist`)
      }
      throw error
    }
  }

  async getMeWithCourier(userId: string) {
    const user = await this.getMe(userId)
    const courier = await this.courierDomainService.getByUserId(user.id)

    return {
      user,
      courier,
    }
  }

  // `riderRoute`: the request goes to the riders' API, where a rider's token must name its sign in (spec 0117).
  async userForAuthorizationHeader(authorization = '', { riderRoute = false }: { riderRoute?: boolean } = {}) {
    try {
      // The scheme in any case with any spacing, as passport-jwt reads it (row 113 review).
      const bearer = authorization.replace(/^\s*bearer\s+/i, '')
      const payload = this.tokenService.decodeToken(bearer)

      const user = await this.userDomainService.findById(payload.sub)
      // Spec 0051: deactivated first, so the app learns the real reason.
      await this.refuseIfDeactivated(user)
      this.refuseIfClosed(user)
      // Spec 0013: a token from before an admin set a new password is refused with 401.
      this.refuseIfIssuedBeforeCredentialsChange(payload, user)
      await this.refuseIfSignedOut(payload, user, riderRoute)

      return user
    } catch (error) {
      if (error instanceof Error && isRecordNotFoundError(error)) {
        throw new errors.ForbiddenException('User not found from authorization header')
      }
      throw error
    }
  }

  async userForRefreshToken(authorization = '') {
    try {
      // The scheme in any case with any spacing, as passport-jwt reads it (row 113 review).
      const bearer = authorization.replace(/^\s*bearer\s+/i, '')
      const payload = this.tokenService.decodeRefreshToken(bearer)

      const user = await this.userDomainService.findById(payload.sub)
      await this.refuseIfDeactivated(user)
      this.refuseIfClosed(user)
      // Spec 0013: a refresh token from before an admin set a new password is refused with 401,
      // so the app's renewal fails and it ends the session.
      this.refuseIfIssuedBeforeCredentialsChange(payload, user)
      // The renewal is itself a rider route.
      await this.refuseIfSignedOut(payload, user, true)

      return user
    } catch (error) {
      if (error instanceof Error && isRecordNotFoundError(error)) {
        throw new errors.ForbiddenException('User not found from refresh token')
      }
      throw error
    }
  }

  // Spec 0117 (AC-6, AC-15): checked last, so a rider reads the most useful reason. A token that names a sign in needs it
  // to exist, for this same user, on every route. One that names none is a rider's from before spec 0117, or a dashboard
  // token of someone who is a rider too: refused on the riders' API only. Someone who is no rider goes on to the role
  // guard, which refuses them as always.
  private async refuseIfSignedOut(payload: object, user: UserEntity, riderRoute: boolean): Promise<void> {
    const loginId = loginIdOf(payload)
    if (!loginId) {
      if (riderRoute && user.role.includes(EnumUserRole.COURIER)) throw new errors.SignedOutException()
      return
    }
    if (!(await this.courierLogins.exists(loginId, user.id))) throw new errors.SignedOutException()
  }

  // `iat` is not on the payload types, but jsonwebtoken always signs it; read it as unknown.
  private refuseIfIssuedBeforeCredentialsChange(payload: object, user: UserEntity) {
    const iat = (payload as { iat?: unknown }).iat
    if (isIssuedBeforeCredentialsChange(iat, user.credentialsChangedAt)) {
      // Spec 0051 (cross check 3): its own code, so the app can say why.
      throw new errors.CredentialsChangedException(CREDENTIALS_CHANGED_MESSAGE)
    }
  }

  // Spec 0037: the sent key is hashed, then looked up; the database holds only hashes. An unknown,
  // replaced or removed key is refused with 401 (AC-10).
  async userForApiKey(apiKey = '') {
    const user = await this.userDomainService.findByApiKeyHash(hashApiKey(apiKey))

    if (!user) {
      throw new errors.UnauthorizedException(API_KEY_DOES_NOT_WORK_MESSAGE)
    }

    return user
  }

  async getAblyToken(user: UserEntity) {
    return this.ablyService.createToken(user)
  }

  private async validateUser(password: string, email: string) {
    try {
      const user = await this.userDomainService.findByEmail(email)

      if (user.password && (await this.passwordService.compare(password, user.password))) {
        return user
      }
    } catch (error) {
      if (error instanceof Error && isRecordNotFoundError(error)) {
        return null
      }
      throw error
    }
  }

  private async validateUserByUsername(password: string, username: string) {
    try {
      const user = await this.userDomainService.findByUsername(username)

      if (user.password && (await this.passwordService.compare(password, user.password))) {
        return user
      }
    } catch {
      return null
    }

    return null
  }
}
