import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'

// Row 289, read from the source with TypeScript's own type checker: no test route for restaurants, riders or the public,
// and no route of theirs that answers a stored record (an entity or a database row) instead of its own DTO. The route
// that did both, `POST partner/v1/deliveries/test/:deliveryId/assign-courier`, hid behind `Promise<any>`, so `any`
// counts as a fault too. Admin routes are left out: an admin may see these records.

const ROOT = path.resolve(__dirname, '../..')
const ROUTE_DECORATORS = ['Get', 'Post', 'Put', 'Patch', 'Delete', 'All', 'Head', 'Options']

interface Route {
  controller: string
  handler: string
  path: string
  // Where a stored record or an unchecked type sits in the answer, for example "answer.courier: CourierEntity".
  faults: string[]
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return sourceFiles(full)
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [full] : []
  })
}

// Every route of the given controller files. `extra` is a file that exists only in memory (see the guard's own test).
function readRoutes(files: string[], extra?: { file: string; text: string }): Route[] {
  const config = ts.readConfigFile(path.join(ROOT, 'tsconfig.json'), ts.sys.readFile).config
  const options: ts.CompilerOptions = {
    ...ts.parseJsonConfigFileContent({ ...config, files: [], include: [] }, ts.sys, ROOT).options,
    noEmit: true,
    incremental: false,
    declaration: false,
    declarationMap: false,
  }
  const host = ts.createCompilerHost(options)
  if (extra) {
    const { fileExists, readFile, getSourceFile } = host
    host.fileExists = (name) => name === extra.file || fileExists(name)
    host.readFile = (name) => (name === extra.file ? extra.text : readFile(name))
    host.getSourceFile = (name, version, ...rest) =>
      name === extra.file ? ts.createSourceFile(name, extra.text, version) : getSourceFile(name, version, ...rest)
  }
  const roots = extra ? [...files, extra.file] : files
  const program = ts.createProgram(roots, options, host)
  const checker = program.getTypeChecker()

  // The text of a path: a plain string, a constant, or a template of them. Anything else stops the guard loudly.
  function textOf(node: ts.Expression | undefined): string {
    if (!node) return ''
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    if (ts.isTemplateExpression(node)) {
      return node.head.text + node.templateSpans.map((span) => textOf(span.expression) + span.literal.text).join('')
    }
    if (ts.isIdentifier(node)) {
      let symbol = checker.getSymbolAtLocation(node)
      if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol)
      const declaration = symbol?.valueDeclaration
      if (declaration && ts.isVariableDeclaration(declaration)) return textOf(declaration.initializer)
    }
    throw new Error(`The guard cannot read this route path: ${node.getText()}`)
  }

  // The call of a decorator by its last name, so `@common.Get('x')` and `@Get('x')` both answer for 'Get'.
  function decoratorCall(node: ts.HasDecorators, names: string[]): ts.CallExpression | undefined {
    return (ts.getDecorators(node) ?? [])
      .map((decorator) => decorator.expression)
      .filter(ts.isCallExpression)
      .find((call) => {
        const callee = call.expression
        const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.getText()
        return names.includes(name)
      })
  }

  const isStored = (symbol: ts.Symbol) =>
    (symbol.declarations ?? []).some((declaration) => {
      const file = path.relative(ROOT, declaration.getSourceFile().fileName).split(path.sep).join('/')
      return file === 'prisma/client/index.d.ts' || /^src\/domains\/.*\/entities\//.test(file)
    })
  const isOutsideOurCode = (symbol: ts.Symbol | undefined) =>
    (symbol?.declarations ?? []).some((declaration) => declaration.getSourceFile().fileName.includes('/node_modules/'))

  // Walks an answer's type field by field. A field declared in an entity or in the generated Prisma client is stored
  // data passed on, whatever the object around it is called (a spread, an Omit<> and a plain entity all keep it).
  function faultsIn(type: ts.Type, at: string, seen: Set<ts.Type>): string[] {
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return [`${at}: ${checker.typeToString(type)}`]
    if (type.isUnionOrIntersection() && !(type.flags & ts.TypeFlags.Intersection)) {
      // Prisma.JsonValue is free form data the sender wrote (order items), not a record.
      if (type.aliasSymbol?.name === 'JsonValue') return []
      return type.types.flatMap((part) => faultsIn(part, at, seen))
    }
    if (!(type.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) || seen.has(type)) return []
    seen.add(type)

    const element = checker.getIndexTypeOfType(type, ts.IndexKind.Number)
    if (element && checker.isArrayLikeType(type)) return faultsIn(element, `${at}[]`, seen)
    const fields = checker.getPropertiesOfType(type)
    if (fields.some(isStored)) return [`${at}: ${checker.typeToString(type)}`]
    if (isOutsideOurCode(type.getSymbol())) return []
    return fields.flatMap((field) => {
      const declaration = field.valueDeclaration ?? field.declarations?.[0]
      // A method of a DTO is never sent.
      if (!declaration || field.flags & ts.SymbolFlags.Method) return []
      return faultsIn(checker.getTypeOfSymbolAtLocation(field, declaration), `${at}.${field.name}`, seen)
    })
  }

  // What a handler answers: its declared type, and what each `return` really hands back. TypeScript lets an entity
  // stand where a DTO with fewer fields is declared, so the declared type alone is not enough.
  function faultsOf(method: ts.MethodDeclaration): string[] {
    const awaited = (type: ts.Type) => checker.getAwaitedType(type) ?? type
    const signature = checker.getSignatureFromDeclaration(method)
    if (!signature) throw new Error(`The guard cannot read ${method.name.getText()}`)
    const types = [awaited(checker.getReturnTypeOfSignature(signature))]
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionLike(node)) return
      if (ts.isReturnStatement(node) && node.expression) types.push(awaited(checker.getTypeAtLocation(node.expression)))
      // An answer written by hand: res.json(...), res.status(200).send(...).
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ['json', 'send'].includes(node.expression.name.text)
      ) {
        for (const argument of node.arguments) types.push(checker.getTypeAtLocation(argument))
      }
      ts.forEachChild(node, visit)
    }
    if (method.body) ts.forEachChild(method.body, visit)
    return [...new Set(types.flatMap((type) => faultsIn(type, 'answer', new Set())))]
  }

  const routes: Route[] = []
  for (const file of roots) {
    const source = program.getSourceFile(file)
    if (!source) throw new Error(`The guard cannot read ${file}`)
    for (const node of source.statements) {
      if (!ts.isClassDeclaration(node)) continue
      const controller = decoratorCall(node, ['Controller'])
      if (!controller) continue
      const prefix = textOf(controller.arguments[0])
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member)) continue
        const route = decoratorCall(member, ROUTE_DECORATORS)
        if (!route) continue
        routes.push({
          controller: node.name?.text ?? '',
          handler: member.name.getText(),
          path: [prefix, textOf(route.arguments[0])].filter(Boolean).join('/'),
          faults: faultsOf(member),
        })
      }
    }
  }
  return routes
}

// The instance's own service area, a GeoJSON shape kept in its settings: no one's record.
const ALLOWED_FAULTS = ['answer.details.region: any']

const isAdmin = (route: Route) => route.path.startsWith('api/admin/')
const isTestRoute = (route: Route) => route.path.split('/').some((part) => /^test(s|ing)?$/i.test(part))

describe('Row 289: routes for restaurants, riders and the public', () => {
  const controllerFiles = sourceFiles(path.join(ROOT, 'src')).filter((file) =>
    /@(\w+\.)?Controller\(/.test(fs.readFileSync(file, 'utf8'))
  )
  let outside: Route[]

  beforeAll(() => {
    outside = readRoutes(controllerFiles)
      .filter((route) => !isAdmin(route))
      .map((route) => ({ ...route, faults: route.faults.filter((fault) => !ALLOWED_FAULTS.includes(fault)) }))
  }, 60_000)

  test('the guard reads the real routes of all three audiences', () => {
    const paths = outside.map((route) => route.path)
    expect(paths).toContain('api/partner/v1/deliveries/:deliveryId')
    expect(paths).toContain('api/partner/v1/delivery-quotes/:deliveryQuoteId')
    expect(paths).toContain('api/courier/v1/deliveries/:deliveryId/accept')
    expect(paths.some((route) => route.startsWith('api/public/'))).toBe(true)
    expect(outside.length).toBeGreaterThanOrEqual(130)
  })

  test('none of them is a test route', () => {
    expect(outside.filter(isTestRoute).map((route) => `${route.controller}.${route.handler} ${route.path}`)).toEqual([])
  })

  test('none of them answers a stored record, or a type that hides one', () => {
    expect(
      outside.filter((route) => route.faults.length).map((route) => `${route.path} ${route.faults.join(' | ')}`)
    ).toEqual([])
  })

  // The guard's own test, on a controller that exists only in memory: each way a record could come back is caught, and
  // a plain DTO is not. Without it a guard that stopped seeing types would stay green.
  test('it catches every way such a route could come back', () => {
    const file = path.join(ROOT, 'src/rest-api/guard-probe.ts')
    const text = `
      import * as common from '@nestjs/common'
      import { Courier } from '@prisma/types'
      import { PARTNER_API_V1_PREFIX } from 'src/constants'
      import { CourierEntity } from 'src/domains/courier/entities/courier.entity'
      import { DeliveryEntity } from 'src/domains/delivery/entities/delivery.entity'

      class SmallDto { id: string; firstName: string }
      class WrapperDto { riders: CourierEntity[] }
      declare const rider: CourierEntity
      declare const row: Courier
      declare const delivery: DeliveryEntity

      @common.Controller(\`\${PARTNER_API_V1_PREFIX}/deliveries\`)
      export class ProbeController {
        @common.Post('test/:deliveryId/assign-courier') async asAny(): Promise<any> { return { courier: rider } }
        @common.Get('entity') async entity(): Promise<CourierEntity> { return rider }
        @common.Get('row') async row(): Promise<Courier | null> { return row }
        @common.Get('behind-a-dto') async behindADto(): Promise<SmallDto> { return rider }
        @common.Get('wrapped') async wrapped(): Promise<WrapperDto> { return { riders: [rider] } }
        @common.Get('undeclared') async undeclared() { return { delivery } }
        @common.Get('spread') async spread() { return { ...delivery, extra: 1 } }
        @common.Get('by-hand') async byHand(@common.Res() res: any): Promise<void> { res.status(200).json(rider) }
        @common.Get('fine') async fine(): Promise<SmallDto> { return { id: rider.id, firstName: rider.firstName } }
      }`
    const routes = readRoutes([], { file, text })

    const faulty = Object.fromEntries(routes.map((route) => [route.handler, route.faults.length > 0]))
    expect(faulty).toEqual({
      asAny: true,
      entity: true,
      row: true,
      behindADto: true,
      wrapped: true,
      undeclared: true,
      spread: true,
      byHand: true,
      fine: false,
    })
    expect(routes.filter(isTestRoute).map((route) => route.path)).toEqual([
      'api/partner/v1/deliveries/test/:deliveryId/assign-courier',
    ])
  }, 60_000)
})
