import { Injectable, NestMiddleware } from '@nestjs/common'
import { Response, NextFunction } from 'express'
import { AuthDomainService } from '../domains/auth/auth.domain.service'
import { AuthedRequest } from '../core/models/AuthedRequest'
import { isRecordNotFoundError } from '../prisma.util'
import { JsonWebTokenError } from '@nestjs/jwt'
import { JwtExpiredException, UnauthorizedException } from '../errors'
import { TokenExpiredError } from 'jsonwebtoken'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { EnumUserRole } from '@prisma/types'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { API_KEY_IN_URL_MESSAGE, queryHasApiKey } from 'src/domains/auth/api-key'
import { errorForConsole } from 'src/utils/errorForLog'
import { COURIER_API_V1_PREFIX } from 'src/constants'
import { hasDashboardRole } from 'src/domains/user/dashboard-login'
import { isRiderRoute, loginIdOfVerifiedToken } from 'src/domains/auth/courier-login-token'
import { runAsAdmin } from 'src/services/acting-admin/acting-admin'

// The 401's sentence when a request carries an API key and a login token together (row 113), or a refresh token
// beside an Authorization header (row 211).
export const MIXED_CREDENTIALS_MESSAGE = 'Send either an API key or a login token, not both'

// "Bearer <token>" as passport-jwt reads it: the word in any case, then any whitespace (row 113 review).
export const BEARER_SCHEME = /^\s*bearer\s+/i

// Row 212: the one route a refresh token is accepted on, the courier app's refresh (the only route marked
// `@PrivateWithRefreshToken()`, in `auth.courier.rest-api.controller.ts`). Rename that route and this must follow.
export const REFRESH_TOKENS_METHOD = 'POST'
export const REFRESH_TOKENS_PATH = `/${COURIER_API_V1_PREFIX}/auth/refresh-tokens`

@Injectable()
export class AuthMiddleware implements NestMiddleware {
  constructor(
    private readonly authService: AuthDomainService,
    private readonly courierDomainService: CourierDomainService,
    private readonly partnerDomainService: PartnerDomainService
  ) {}

  async use(req: AuthedRequest, res: Response, next: NextFunction) {
    // Spec 0037, AC-9: a key in the address is refused first, on every route, whether it is valid or
    // not, and before row 113's check below (this sentence wins). An address is written to logs,
    // browser history and proxies, so a key never belongs in one.
    if (queryHasApiKey(req.query)) {
      next(new UnauthorizedException(API_KEY_IN_URL_MESSAGE))
      return
    }

    const authHeader = req.headers.authorization ?? ''
    const refreshToken = req.headers['x-refresh-token']?.toString() ?? ''
    // The header only (spec 0037). An empty header counts as no key; a repeated one, which Node joins
    // with a comma, simply matches no key (AC-10).
    const apiKey = req.headers['x-api-key']?.toString() ?? ''

    // The route's JWT guard (passport-jwt) reads the scheme in any case with any spacing ("bearer",
    // "BEARER", a tab), so this reads it the same way: a token passport would accept is always looked
    // up here too, with its checks (spec 0013), never skipped for its spelling (row 113 review).
    const hasBearer = BEARER_SCHEME.test(authHeader)

    if (!hasBearer && !refreshToken && !apiKey) {
      return next()
    }

    // Row 113: an API key sent beside any Authorization header or a refresh token is refused, whatever
    // the route. The key would win below, while the route's JWT guard only checks that some valid token
    // came, so any login plus a restaurant's key acted as that restaurant. One credential per request:
    // never guess which one.
    if (apiKey && (authHeader.trim() !== '' || refreshToken)) {
      next(new UnauthorizedException(MIXED_CREDENTIALS_MESSAGE))
      return
    }

    // Row 211: a refresh token beside any Authorization header is refused the same way. The refresh token would win
    // below, so another user's login plus a refresh token acted as the refresh token's user (not an escalation: the
    // sender holds both). No client sends both (the courier app's refresh is a plain call with the refresh token alone),
    // so this refuses only a mixed request.
    // The same sentence as row 113's: one credential per request (decision 211.2).
    if (refreshToken && authHeader.trim() !== '') {
      next(new UnauthorizedException(MIXED_CREDENTIALS_MESSAGE))
      return
    }

    // Row 212: a refresh token alone is a login only on the refresh route. Anywhere else it would become the
    // signed in user below, and the API key guard accepts any signed in user, so on `@ApiKeyAuth()` routes a refresh
    // token worked as a login for its whole, longer life. Refused before any lookup, like rows 113 and 211.
    // The path is compared exactly, query string aside: Express would also route "/Refresh-Tokens" or a trailing
    // slash there, and those are refused too (fails closed; the courier app always sends the exact path).
    // The plain 'Unauthorized' of a bad token: the request is simply not signed in. No co-op app sends a refresh token
    // anywhere else, so no rider or restaurant reads this, and it needs no coded sentence (spec 0054).
    if (refreshToken && !isRefreshRoute(req)) {
      next(new UnauthorizedException('Unauthorized'))
      return
    }

    try {
      let user
      if (refreshToken) {
        user = await this.findUserForRefreshToken(refreshToken)
      } else if (apiKey) {
        user = await this.findUserForApiKey(apiKey)
      } else {
        user = await this.findUserForAuthorizationHeader(authHeader, isRiderRoute(req.originalUrl))
      }

      req.currentUser = user

      if (user.role.includes(EnumUserRole.COURIER)) {
        const courier = await this.courierDomainService.getByUserId(user.id)
        req.currentCourier = courier
        // Spec 0117: which of the rider's phones is asking. The token was verified above.
        const token = refreshToken || authHeader.replace(BEARER_SCHEME, '')
        req.currentLoginId = loginIdOfVerifiedToken(token) ?? undefined
      }

      if (user.role.includes(EnumUserRole.PARTNER)) {
        const partner = await this.partnerDomainService.getByUserId(user.id)
        req.currentPartner = partner
      }
    } catch (error) {
      console.log(errorForConsole(error))
      if (error instanceof TokenExpiredError) {
        next(new JwtExpiredException('Unauthorized'))
        return
      } else if (error instanceof JsonWebTokenError || (error instanceof Error && isRecordNotFoundError(error))) {
        next(new UnauthorizedException('Unauthorized'))
        return
      } else {
        next(error)
        return
      }
    }

    // Spec 0107: everything this request does runs inside `next()`, so an admin remembered here is stored on every
    // delivery event it writes. Here and not in an interceptor, which has returned before the route runs.
    // Spec 0108: a dispatcher's acts carry their name the same way.
    // `as … | undefined`: the type says there is always a user, but a public route or an API key has none.
    const user = req.currentUser as typeof req.currentUser | undefined
    // Only on the admin API: a login can also be a rider's or a restaurant's, and what it does there is theirs.
    const isAdminAct = /^\/api\/admin\//i.test(req.originalUrl) && user && hasDashboardRole(user)
    runAsAdmin(isAdminAct ? user.id : null, () => next())
  }

  async findUserForAuthorizationHeader(authorizationHeader: string, riderRoute: boolean) {
    return this.authService.userForAuthorizationHeader(authorizationHeader, { riderRoute })
  }

  async findUserForRefreshToken(refreshToken: string) {
    return this.authService.userForRefreshToken(refreshToken)
  }

  async findUserForApiKey(apiKey: string) {
    return this.authService.userForApiKey(apiKey)
  }
}

// Row 212: whether this request is the refresh call. `originalUrl` is the whole address as the client sent it
// (a middleware's `req.path` can be cut by where Nest mounted it), so the query string is dropped before comparing.
function isRefreshRoute(req: AuthedRequest): boolean {
  const path = req.originalUrl.split('?')[0]
  return req.method === REFRESH_TOKENS_METHOD && path === REFRESH_TOKENS_PATH
}
