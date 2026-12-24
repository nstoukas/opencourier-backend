import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'
import {
  Controller,
  INestApplication,
  Logger,
  MiddlewareConsumer,
  Module,
  NestModule,
  Param,
  Post,
} from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { EnumDeliveryEventSource, EnumDeliveryEventType, EnumEventActor, EnumUserRole } from '@prisma/types'
import request from 'supertest'
import { AuthDomainService } from 'src/domains/auth/auth.domain.service'
import { CourierDomainService } from 'src/domains/courier/courier.domain.service'
import { PartnerDomainService } from 'src/domains/partner/partner.domain.service'
import { AuthMiddleware } from 'src/middleware/AuthMiddleware'
import { DeliveryEventRepository } from 'src/persistence/repositories/delivery-event.repository'
import { PrismaService } from 'src/services/prisma/prisma.service'
import { runAsAdmin, withActingAdmin } from './acting-admin'

// Spec 0107 (AC-1 to AC-3, AC-6): the acting admin, carried by the real middleware into the real repository's row. The
// database and the sign in are stand ins here; `acting-admin.db.spec.ts` asks the same of the whole server.

type SavedRow = { deliveryId: string; actor: EnumEventActor; adminUserId?: string | null }

describe('The acting admin (Spec 0107)', () => {
  const saved: SavedRow[] = []
  const create = jest.fn(async ({ data }: { data: SavedRow }) => {
    saved.push(data)
    return { id: `event-${saved.length}`, ...data }
  })
  const repository = new DeliveryEventRepository({ deliveryEvent: { create } } as unknown as PrismaService)
  let warn: jest.SpyInstance

  const save = (deliveryId: string, actor: EnumEventActor) =>
    repository.create({
      deliveryId,
      actor,
      type: EnumDeliveryEventType.CANCELED,
      eventSource: EnumDeliveryEventSource.OPENCOURIER,
      transitionSuccessful: true,
      oldStatus: null,
      newStatus: null,
      message: null,
    })
  const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  const whoOf = (deliveryId: string) =>
    Object.fromEntries(
      saved.filter((row) => row.deliveryId === deliveryId).map((row) => [row.actor, row.adminUserId ?? null])
    )

  beforeEach(() => {
    saved.length = 0
    create.mockClear()
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => {
    jest.restoreAllMocks()
  })

  describe('through a request', () => {
    // What a route does: some waiting, a timer, a few calls deep, and one event per actor.
    async function deepWork(deliveryId: string) {
      await wait(5)
      const deeper = async () => {
        await Promise.all(Object.values(EnumEventActor).map((actor) => save(deliveryId, actor)))
      }
      await new Promise<void>((resolve, reject) => {
        setTimeout(() => void Promise.resolve().then(deeper).then(resolve, reject), 5)
      })
    }

    @Controller('api/admin/v1')
    class AdminSide {
      @Post('act/:id')
      act(@Param('id') id: string) {
        return deepWork(id)
      }
    }
    @Controller('api/courier/v1')
    class CourierSide {
      @Post('act/:id')
      act(@Param('id') id: string) {
        return deepWork(id)
      }
    }
    @Controller('api/partner/v1')
    class PartnerSide {
      @Post('act/:id')
      act(@Param('id') id: string) {
        return deepWork(id)
      }
    }

    const users: Record<string, { id: string; role: EnumUserRole[] }> = {
      maria: { id: 'maria', role: [EnumUserRole.ADMIN] },
      nikos: { id: 'nikos', role: [EnumUserRole.ADMIN] },
      rider: { id: 'rider', role: [EnumUserRole.COURIER] },
      shop: { id: 'shop', role: [EnumUserRole.PARTNER] },
      despina: { id: 'despina', role: [EnumUserRole.DISPATCHER] },
      both: { id: 'both', role: [EnumUserRole.ADMIN, EnumUserRole.COURIER, EnumUserRole.PARTNER] },
    }
    const find = async (sent: string) => users[sent.replace('Bearer ', '')]

    @Module({
      controllers: [AdminSide, CourierSide, PartnerSide],
      providers: [
        { provide: AuthDomainService, useValue: { userForAuthorizationHeader: find, userForApiKey: find } },
        { provide: CourierDomainService, useValue: { getByUserId: async () => ({ id: 'c' }) } },
        { provide: PartnerDomainService, useValue: { getByUserId: async () => ({ id: 'p' }) } },
      ],
    })
    class SmallServer implements NestModule {
      configure(consumer: MiddlewareConsumer) {
        consumer.apply(AuthMiddleware).forRoutes('*')
      }
    }

    let app: INestApplication
    beforeAll(async () => {
      app = (await Test.createTestingModule({ imports: [SmallServer] }).compile()).createNestApplication()
      await app.listen(0, '127.0.0.1')
    })
    afterAll(() => app.close())

    const NOBODY = { ADMIN: null, SYSTEM: null, COURIER: null, PARTNER: null }
    const send = (side: string, id: string, headers: Record<string, string> = {}) =>
      request(app.getHttpServer()).post(`/api/${side}/v1/act/${id}`).set(headers).expect(201)

    test('an admin’s id reaches the ADMIN and SYSTEM rows, through awaits, a timer and nested calls, and no other row', async () => {
      await send('admin', 'd1', { Authorization: 'Bearer maria' })
      expect(whoOf('d1')).toEqual({ ...NOBODY, ADMIN: 'maria', SYSTEM: 'maria' })
      // Not even an empty field on a rider's or a restaurant's row.
      for (const row of saved.filter((one) => one.actor === 'COURIER' || one.actor === 'PARTNER')) {
        expect(row).not.toHaveProperty('adminUserId')
      }
    })

    test('a dispatcher’s id is stored as an admin’s is, on the admin API only (Spec 0108, AC-12)', async () => {
      await send('admin', 'd1', { Authorization: 'Bearer despina' })
      expect(whoOf('d1')).toEqual({ ...NOBODY, ADMIN: 'despina', SYSTEM: 'despina' })
      await send('courier', 'd2', { Authorization: 'Bearer despina' })
      await send('partner', 'd3', { Authorization: 'Bearer despina' })
      expect(whoOf('d2')).toEqual(NOBODY)
      expect(whoOf('d3')).toEqual(NOBODY)
    })

    test('forty requests at once, by two admins and a rider: each keeps its own', async () => {
      await Promise.all(
        Array.from({ length: 40 }, (_, index) =>
          send('admin', `d${index}`, { Authorization: `Bearer ${['maria', 'nikos', 'rider'][index % 3]}` })
        )
      )
      for (let index = 0; index < 40; index++) {
        const who = ['maria', 'nikos', null][index % 3]
        expect(whoOf(`d${index}`)).toEqual({ ...NOBODY, ADMIN: who, SYSTEM: who })
      }
    })

    test.each([
      ['a rider', 'courier', { Authorization: 'Bearer rider' }],
      ['a restaurant', 'partner', { Authorization: 'Bearer shop' }],
      ['a restaurant’s API key', 'partner', { 'x-api-key': 'shop' }],
      ['a signed out request', 'admin', {}],
      ['a rider asking the admin side', 'admin', { Authorization: 'Bearer rider' }],
      // Row 365's ruling: what somebody does as a rider or a restaurant is not an admin's act.
      ['an admin who is also a rider, on the courier side', 'courier', { Authorization: 'Bearer both' }],
      ['an admin who is also a restaurant, on the partner side', 'partner', { Authorization: 'Bearer both' }],
    ])('%s remembers nobody', async (_who, side, headers) => {
      await send(side, 'd1', headers)
      expect(whoOf('d1')).toEqual(NOBODY)
    })

    test.each(['admin', 'ADMIN', 'Admin'])(
      'the admin side is recognised written %s, with a query string',
      async (side) => {
        await request(app.getHttpServer())
          .post(`/api/${side}/v1/act/d1?from=/api/courier/v1`)
          .set({ Authorization: 'Bearer both' })
          .expect(201)
        expect(whoOf('d1')).toEqual({ ...NOBODY, ADMIN: 'both', SYSTEM: 'both' })
      }
    )

    test('the admin side named only in the query string does not count', async () => {
      await request(app.getHttpServer())
        .post('/api/courier/v1/act/d1?back=/api/admin/v1')
        .set({ Authorization: 'Bearer both' })
        .expect(201)
      expect(whoOf('d1')).toEqual(NOBODY)
    })
  })

  describe('runAsAdmin and withActingAdmin', () => {
    test('nothing is left behind once the work ends', async () => {
      await runAsAdmin('maria', () => save('in', EnumEventActor.SYSTEM))
      await save('after', EnumEventActor.SYSTEM)
      expect(whoOf('in')).toEqual({ SYSTEM: 'maria' })
      expect(whoOf('after')).toEqual({ SYSTEM: null })
    })

    test.each([null, undefined])('with %p the work names nobody, even inside another admin’s', async (nobody) => {
      await runAsAdmin('maria', async () => {
        await runAsAdmin(nobody, () => save('inner', EnumEventActor.SYSTEM))
        await save('outer', EnumEventActor.SYSTEM)
      })
      expect(whoOf('inner')).toEqual({ SYSTEM: null })
      expect(whoOf('outer')).toEqual({ SYSTEM: 'maria' })
    })

    test('another admin inside an admin’s work counts for that part only', async () => {
      await runAsAdmin('maria', async () => {
        await runAsAdmin('nikos', () => save('inner', EnumEventActor.SYSTEM))
        await save('outer', EnumEventActor.SYSTEM)
      })
      expect(whoOf('inner')).toEqual({ SYSTEM: 'nikos' })
      expect(whoOf('outer')).toEqual({ SYSTEM: 'maria' })
    })

    test('gives back what the work gives, and lets its error through', async () => {
      expect(runAsAdmin('maria', () => 7)).toBe(7)
      await expect(runAsAdmin('maria', async () => Promise.reject(new Error('x')))).rejects.toThrow('x')
    })

    test('an id already on the row wins, and the event object itself is never changed', async () => {
      const event = { actor: EnumEventActor.SYSTEM }
      const row = runAsAdmin('maria', () => withActingAdmin(event))
      expect(row).toEqual({ actor: 'SYSTEM', adminUserId: 'maria' })
      expect(event).toEqual({ actor: 'SYSTEM' })
      expect(runAsAdmin('maria', () => withActingAdmin({ ...event, adminUserId: 'nikos' })).adminUserId).toBe('nikos')
    })
  })

  describe('an admin’s event with no known admin', () => {
    test('is saved all the same, and the log names the saved event, after the save', async () => {
      const answer = await save('d1', EnumEventActor.ADMIN)
      expect(saved).toHaveLength(1)
      expect(answer.id).toBe('event-1')
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/ADMIN_EVENT_WITHOUT_ADMIN.*event-1/)
      const [savedAt, loggedAt] = [create.mock.invocationCallOrder[0], warn.mock.invocationCallOrder[0]]
      expect(savedAt).toBeLessThan(loggedAt ?? 0)
    })

    test('a save that fails logs nothing', async () => {
      create.mockRejectedValueOnce(new Error('down'))
      await expect(save('d1', EnumEventActor.ADMIN)).rejects.toThrow('down')
      expect(warn).not.toHaveBeenCalled()
    })

    test('a named one, or the server’s own, logs nothing', async () => {
      await runAsAdmin('maria', () => save('d1', EnumEventActor.ADMIN))
      await save('d2', EnumEventActor.SYSTEM)
      await save('d3', EnumEventActor.COURIER)
      expect(warn).not.toHaveBeenCalled()
    })
  })

  // Every place under src/ that makes a DeliveryEvent row must pass it through `withActingAdmin`, or its admin is lost.
  describe('no code saves an event around the helper (AC-1)', () => {
    const src = path.resolve(__dirname, '../..')
    const RELATIONS = eventRelations()

    // The names other tables use for their events (`deliveryEvent`, `deliveryEvents`, ...), read from the schema.
    function eventRelations(): string[] {
      const schema = fs.readFileSync(path.join(src, '../prisma/schema.prisma'), 'utf8')
      return [...schema.matchAll(/^\s+(\w+)\s+DeliveryEvent(?:\[\]|\?)?(?=\s|$)/gm)].map((match) => match[1] ?? '')
    }

    function* sourceFiles(dir: string): Generator<string> {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) yield* sourceFiles(full)
        else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) yield full
      }
    }

    // The unguarded writes in one file. It reads the code's structure, not its text, so spacing or a line break can't
    // hide one. `safe`: this value is a call of withActingAdmin, or a name built from one in the same function.
    function unguardedWrites(text: string): string[] {
      const file = ts.createSourceFile('x.ts', text, ts.ScriptTarget.Latest, true)
      const found: string[] = []
      const nameOf = (node: ts.Node): string =>
        ts.isPropertyAccessExpression(node)
          ? node.name.text
          : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
          ? node.argumentExpression.text
          : ''
      const inFunction = (node: ts.Node): ts.Node => {
        let at = node
        while (at.parent && !ts.isFunctionLike(at)) at = at.parent
        return at
      }
      const callsHelper = (node: ts.Node | undefined): boolean =>
        !!node && ts.isCallExpression(node) && node.expression.getText() === 'withActingAdmin'
      const safe = (value: ts.Node | undefined, from: ts.Node): boolean => {
        if (!value) return false
        if (callsHelper(value)) return true
        if (ts.isObjectLiteralExpression(value)) {
          return value.properties.some((one) => ts.isSpreadAssignment(one) && safe(one.expression, from))
        }
        if (!ts.isIdentifier(value)) return false
        let answer = false
        const look = (node: ts.Node): void => {
          if (ts.isVariableDeclaration(node) && node.initializer && node.initializer !== value) {
            const names = ts.isIdentifier(node.name)
              ? [node.name.text]
              : node.name.elements.flatMap((one) => (ts.isBindingElement(one) ? [one.name.getText()] : []))
            if (names.includes(value.text)) answer = answer || safe(node.initializer, from)
          }
          ts.forEachChild(node, look)
        }
        look(inFunction(from))
        return answer
      }
      const field = (object: ts.Node | undefined, name: string): ts.Node | undefined => {
        if (!object || !ts.isObjectLiteralExpression(object)) return undefined
        for (const one of object.properties) {
          if (ts.isPropertyAssignment(one) && one.name.getText().replace(/['"]/g, '') === name) return one.initializer
          if (ts.isShorthandPropertyAssignment(one) && one.name.text === name) return one.name
        }
        return undefined
      }
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const method = nameOf(node.expression)
          const table = (node.expression as Partial<ts.PropertyAccessExpression>).expression
          if (
            table &&
            nameOf(table) === 'deliveryEvent' &&
            /^(create|createMany|createManyAndReturn|upsert)$/.test(method)
          ) {
            const data = field(node.arguments[0], method === 'upsert' ? 'create' : 'data')
            if (!safe(data, node)) found.push(`deliveryEvent.${method}`)
          }
        }
        // `deliveryEvent: { create: ... }` inside another table's write.
        if (ts.isPropertyAssignment(node) && RELATIONS.includes(node.name.getText())) {
          for (const how of ['create', 'createMany', 'connectOrCreate', 'upsert']) {
            if (field(node.initializer, how)) found.push(`nested ${node.name.getText()}.${how}`)
          }
        }
        if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
          if (/INSERT\s+INTO\s+(?:"?public"?\.)?"?DeliveryEvent"?(?![A-Za-z])/i.test(node.getText()))
            found.push('raw INSERT')
        }
        ts.forEachChild(node, visit)
      }
      visit(file)
      return found
    }

    test('nowhere under src/', () => {
      const files = [...sourceFiles(src)]
      const texts = files.map((file) => [path.relative(src, file), fs.readFileSync(file, 'utf8')] as const)
      expect(files.length).toBeGreaterThan(500)
      expect(RELATIONS.length).toBeGreaterThan(1)
      // The files that do write events: a new one is fine, but these two must still be seen.
      const writers = texts.filter(([, text]) => /deliveryEvent\s*\.create/.test(text)).map(([name]) => name)
      expect(writers).toEqual(
        expect.arrayContaining([
          'persistence/repositories/delivery-event.repository.ts',
          'persistence/repositories/review-request.repository.ts',
        ])
      )
      expect(texts.flatMap(([name, text]) => unguardedWrites(text).map((what) => `${name}: ${what}`))).toEqual([])
    })

    test.each([
      ['a plain create', 'await tx.deliveryEvent.create({ data: { actor } })'],
      ['one spread over lines', 'await this.prisma\n  .deliveryEvent\n  .create({\n data: row })'],
      ['by index', "await tx['deliveryEvent'].create({ data: row })"],
      ['many at once', 'await tx.deliveryEvent.createMany({ data: rows })'],
      ['an upsert', 'await tx.deliveryEvent.upsert({ where, update: {}, create: { actor } })'],
      ['a nested create', 'await tx.delivery.update({ where, data: { deliveryEvent: { create: { actor } } } })'],
      ['raw SQL', 'await tx.$executeRaw`\n INSERT INTO\n "DeliveryEvent" ("id") VALUES (1)`'],
      ['a helper called on something else', 'withActingAdmin(other); await tx.deliveryEvent.create({ data: row })'],
    ])('the guard catches %s', (_name, line) => {
      expect(unguardedWrites(`async function f() { ${line} }`)).toHaveLength(1)
    })

    test.each([
      ['directly', 'await tx.deliveryEvent.create({ data: withActingAdmin({ actor }) })'],
      [
        'by a name',
        'const { a, ...rest } = withActingAdmin(d); const row = { ...rest }; tx.deliveryEvent.create({ data: row })',
      ],
      ['reading', 'await tx.deliveryEvent.findMany({ where })'],
      ['another table', 'await tx.$executeRaw`INSERT INTO "DeliveryEventNote" VALUES (1)`'],
    ])('the guard lets through: %s', (_name, line) => {
      expect(unguardedWrites(`async function f() { ${line} }`)).toEqual([])
    })
  })
})
