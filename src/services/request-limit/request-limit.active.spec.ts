import { DynamicModule, ExecutionContext, ValueProvider } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { ThrottlerGuard, ThrottlerModule, getOptionsToken } from '@nestjs/throttler'
import { AppModule } from 'src/app.module'
import { AUTH_ROUTE_THROTTLE, REQUEST_LIMIT, SEARCH_THROTTLE } from 'src/constants'
import { AuthAdminRestApiController } from 'src/rest-api/auth/admin/auth.admin.rest-api.controller'
import { AuthCourierRestApiController } from 'src/rest-api/auth/courier/auth.courier.rest-api.controller'
import { AuthPartnerRestApiController } from 'src/rest-api/auth/partner/auth.partner.rest-api.controller'
import { CourierCourierRestApiController } from 'src/rest-api/courier/courier/courier.courier.rest-api.controller'
import { SavedCustomerPartnerRestApiController } from 'src/rest-api/partner/partner/saved-customer.partner.rest-api.controller'
import {
  ACCOUNT_THROTTLER,
  COUNT_BY_ACCOUNT,
  REQUEST_LIMIT_THROTTLERS,
  accountEmail,
  accountTracker,
  addressOf,
  addressTracker,
  skipAccountCount,
  userOrAddressTracker,
} from './request-limit'
import { RequestLimitGuard } from './request-limit.guard'

// Builds a minimal Nest ExecutionContext with just the handler and HTTP request that skipAccountCount reads.
const makeContext = (handler: Function, req: Record<string, unknown>): ExecutionContext =>
  ({
    getHandler: () => handler,
    switchToHttp: () => ({
      getRequest: () => req,
    }),
  }) as unknown as ExecutionContext

describe('Request limit helpers, constants, and auth route markers (Spec 0065 AC-1, AC-2, AC-3, AC-7)', () => {
  describe('addressOf and addressTracker (AC-2)', () => {
    test('uses req.ip prefixed with "ip:"', () => {
      const req = { ip: '203.0.113.10', socket: { remoteAddress: '127.0.0.1' } }

      expect(addressOf(req as any)).toBe('203.0.113.10')
      expect(addressTracker(req)).toBe('ip:203.0.113.10')
    })

    test('falls back to req.socket.remoteAddress when req.ip is absent, else "unknown"', () => {
      expect(addressTracker({ socket: { remoteAddress: '10.0.0.9' } })).toBe('ip:10.0.0.9')
      expect(addressTracker({ ip: '', socket: {} })).toBe('ip:unknown')
    })
  })

  describe('userOrAddressTracker (AC-1, AC-2)', () => {
    test('returns "user:<id>" when AuthMiddleware set req.currentUser, never the address', () => {
      const req = {
        currentUser: { id: 'partner-user-42' },
        ip: '127.0.0.1',
        socket: { remoteAddress: '127.0.0.1' },
      }

      expect(userOrAddressTracker(req)).toBe('user:partner-user-42')
    })

    test('returns "ip:<address>" when req.currentUser is absent or has no id', () => {
      expect(userOrAddressTracker({ ip: '198.51.100.7', socket: {} })).toBe('ip:198.51.100.7')
      expect(userOrAddressTracker({ currentUser: {}, ip: '198.51.100.7', socket: {} })).toBe('ip:198.51.100.7')
    })

    test('ignores Passport req.user and only reads req.currentUser', () => {
      // Passport fills req.user only after the throttler guard has already run; req.currentUser is the source of truth.
      const req = {
        user: { id: 'passport-only-user' },
        ip: '198.51.100.8',
        socket: { remoteAddress: '198.51.100.8' },
      }

      expect(userOrAddressTracker(req)).toBe('ip:198.51.100.8')
    })
  })

  describe('accountEmail and accountTracker (AC-3)', () => {
    test('trims and lower-cases the body email', () => {
      expect(accountEmail({ email: '  Taverna@Volos.GR  ' })).toBe('taverna@volos.gr')
    })

    test('returns null when body or email is missing, blank, or not a string', () => {
      expect(accountEmail(undefined)).toBeNull()
      expect(accountEmail(null)).toBeNull()
      expect(accountEmail('not-an-object')).toBeNull()
      expect(accountEmail({})).toBeNull()
      expect(accountEmail({ email: '' })).toBeNull()
      expect(accountEmail({ email: '   ' })).toBeNull()
      expect(accountEmail({ email: 12345 })).toBeNull()
      expect(accountEmail({ email: true })).toBeNull()
      expect(accountEmail({ email: { nested: 'a@b.gr' } })).toBeNull()
      expect(accountEmail({ email: ['a@b.gr'] })).toBeNull()
    })

    test('combines normalized email and caller address so another address gets a distinct key', () => {
      const fromAddressA = accountTracker({
        body: { email: '  Rider@Volos.GR ' },
        ip: '203.0.113.10',
        socket: {},
      })
      const fromAddressB = accountTracker({
        body: { email: 'rider@volos.gr' },
        ip: '203.0.113.11',
        socket: {},
      })

      expect(fromAddressA).toBe('account:rider@volos.gr|203.0.113.10')
      expect(fromAddressB).toBe('account:rider@volos.gr|203.0.113.11')
      expect(fromAddressA).not.toBe(fromAddressB)
    })
  })

  describe('skipAccountCount (AC-3)', () => {
    const markedHandler = () => undefined
    Reflect.defineMetadata(COUNT_BY_ACCOUNT, true, markedHandler)

    const unmarkedHandler = () => undefined

    test('skips any route not marked with @CountByAccount(), even when body carries an email', () => {
      const ctx = makeContext(unmarkedHandler, { body: { email: 'alice@volos.gr' } })
      expect(skipAccountCount(ctx)).toBe(true)
    })

    test('skips a marked route when body has no usable email', () => {
      expect(skipAccountCount(makeContext(markedHandler, { body: {} }))).toBe(true)
      expect(skipAccountCount(makeContext(markedHandler, { body: { email: '   ' } }))).toBe(true)
      expect(skipAccountCount(makeContext(markedHandler, { body: { email: 42 } }))).toBe(true)
      expect(skipAccountCount(makeContext(markedHandler, {}))).toBe(true)
    })

    test('does not skip a marked route when body carries a valid email', () => {
      const ctx = makeContext(markedHandler, { body: { email: 'Alice@Volos.gr' } })
      expect(skipAccountCount(ctx)).toBe(false)
    })
  })

  describe('Limit constants (AC-7)', () => {
    test('REQUEST_LIMIT is 30 requests per 60000 ms', () => {
      expect(REQUEST_LIMIT).toEqual({ limit: 30, ttl: 60000 })
    })

    test('AUTH_ROUTE_THROTTLE has default 30 and account 3 per 60000 ms', () => {
      expect(ACCOUNT_THROTTLER).toBe('account')
      expect(AUTH_ROUTE_THROTTLE).toEqual({
        default: { limit: 30, ttl: 60000 },
        account: { limit: 3, ttl: 60000 },
      })
    })

    test('SEARCH_THROTTLE remains unchanged at 120 per 60000 ms', () => {
      expect(SEARCH_THROTTLE).toEqual({
        default: { limit: 120, ttl: 60000 },
      })
    })
  })

  describe('Seven public auth routes carry @CountByAccount() metadata (AC-3)', () => {
    const sevenRoutes: Array<[string, Function]> = [
      ['courier login', AuthCourierRestApiController.prototype.login],
      ['courier forgot-password', AuthCourierRestApiController.prototype.forgotPassword],
      ['courier reset-password', AuthCourierRestApiController.prototype.resetPassword],
      ['admin login', AuthAdminRestApiController.prototype.login],
      ['partner login', AuthPartnerRestApiController.prototype.login],
      ['partner forgot-password', AuthPartnerRestApiController.prototype.forgotPassword],
      ['partner reset-password', AuthPartnerRestApiController.prototype.resetPassword],
    ]

    test.each(sevenRoutes)('%s has COUNT_BY_ACCOUNT=true and default limit 30 by address', (_label, handler) => {
      expect(Reflect.getMetadata(COUNT_BY_ACCOUNT, handler)).toBe(true)
      expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(30)
      expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60000)
      expect(Reflect.getMetadata('THROTTLER:TRACKERdefault', handler)).toBe(addressTracker)
    })
  })

  describe('Neighbouring non-public auth routes carry no @CountByAccount() marker (AC-3, AC-7)', () => {
    // Note: the backend has no dedicated /auth/logout endpoint; rider logout goes through courier status update.
    const unmarkedRoutes: Array<[string, Function]> = [
      ['courier refresh-tokens', AuthCourierRestApiController.prototype.refreshTokens],
      ['courier me', AuthCourierRestApiController.prototype.getMe],
      ['courier change-password', AuthCourierRestApiController.prototype.changePassword],
      ['courier ably-token', AuthCourierRestApiController.prototype.getAblyToken],
      ['courier status update (logout path)', CourierCourierRestApiController.prototype.updateStatus],
      ['partner me', AuthPartnerRestApiController.prototype.getMe],
      ['partner language', AuthPartnerRestApiController.prototype.setLanguage],
      ['admin me', AuthAdminRestApiController.prototype.getMe],
      ['admin language', AuthAdminRestApiController.prototype.setLanguage],
    ]

    test.each(unmarkedRoutes)('%s has no COUNT_BY_ACCOUNT metadata and does not force addressTracker', (_label, handler) => {
      expect(Reflect.getMetadata(COUNT_BY_ACCOUNT, handler)).toBeUndefined()
      expect(Reflect.getMetadata('THROTTLER:TRACKERdefault', handler)).toBeUndefined()
    })

    test('only the seven public sign in and reset handlers across the auth controllers carry COUNT_BY_ACCOUNT', () => {
      const markedNames: string[] = []
      const controllers: Array<[string, Function]> = [
        ['courier', AuthCourierRestApiController],
        ['partner', AuthPartnerRestApiController],
        ['admin', AuthAdminRestApiController],
      ]

      for (const [namespace, controllerClass] of controllers) {
        const proto = controllerClass.prototype as Record<string, unknown>
        for (const name of Object.getOwnPropertyNames(proto)) {
          if (name === 'constructor') continue
          const handler = proto[name]
          if (typeof handler === 'function' && Reflect.getMetadata(COUNT_BY_ACCOUNT, handler) === true) {
            markedNames.push(`${namespace}.${name}`)
          }
        }
      }

      expect(markedNames.sort()).toEqual([
        'admin.login',
        'courier.forgotPassword',
        'courier.login',
        'courier.resetPassword',
        'partner.forgotPassword',
        'partner.login',
        'partner.resetPassword',
      ])
    })
  })

  describe('Saved customer search route metadata (AC-1)', () => {
    test('SavedCustomerPartnerRestApiController.list uses SEARCH_THROTTLE (120/60000) without overriding the per-user tracker', () => {
      const handler = SavedCustomerPartnerRestApiController.prototype.list
      expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(120)
      expect(Reflect.getMetadata('THROTTLER:TTLdefault', handler)).toBe(60000)
      // Leaving THROTTLER:TRACKERdefault undefined lets RequestLimitGuard count it per signed-in user.
      expect(Reflect.getMetadata('THROTTLER:TRACKERdefault', handler)).toBeUndefined()
      expect(Reflect.getMetadata(COUNT_BY_ACCOUNT, handler)).toBeUndefined()
    })
  })

  describe('REQUEST_LIMIT_THROTTLERS and AppModule wiring (AC-1, AC-3, AC-7)', () => {
    test('REQUEST_LIMIT_THROTTLERS lists default (30) before account (3) with equal ttls, accountTracker, and skipAccountCount', () => {
      expect(REQUEST_LIMIT_THROTTLERS).toHaveLength(2)
      const [defaultThrottler, accountThrottler] = REQUEST_LIMIT_THROTTLERS

      expect(defaultThrottler).toEqual({
        name: 'default',
        limit: 30,
        ttl: 60000,
      })
      expect(accountThrottler).toEqual({
        name: ACCOUNT_THROTTLER,
        limit: 3,
        ttl: 60000,
        getTracker: accountTracker,
        skipIf: skipAccountCount,
      })
      // @nestjs/throttler sorts throttlers by ttl; equal ttls keep `default` (address) checked before `account`.
      expect(defaultThrottler?.ttl).toBe(accountThrottler?.ttl)
    })

    test('AppModule registers ThrottlerModule with REQUEST_LIMIT_THROTTLERS and RequestLimitGuard as an APP_GUARD', () => {
      // Reflect.getMetadata reads the @Module({ imports, providers }) arrays directly without booting the app.
      const imports = Reflect.getMetadata('imports', AppModule) as Array<DynamicModule | Function>
      const throttlerImport = imports.find(
        (entry): entry is DynamicModule =>
          typeof entry === 'object' && entry !== null && 'module' in entry && entry.module === ThrottlerModule
      )

      expect(throttlerImport).toBeDefined()
      const optionsProvider = (throttlerImport?.providers ?? []).find(
        (provider): provider is ValueProvider =>
          typeof provider === 'object' &&
          provider !== null &&
          'provide' in provider &&
          provider.provide === getOptionsToken()
      )
      expect(optionsProvider?.useValue).toBe(REQUEST_LIMIT_THROTTLERS)

      const providers = Reflect.getMetadata('providers', AppModule) as Array<{ provide?: unknown; useClass?: unknown }>
      const appGuards = providers
        .filter((provider) => typeof provider === 'object' && provider !== null && provider.provide === APP_GUARD)
        .map((provider) => provider.useClass)

      expect(appGuards).toContain(RequestLimitGuard)
      expect(appGuards).not.toContain(ThrottlerGuard)
    })
  })
})
