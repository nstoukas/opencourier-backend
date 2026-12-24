import 'reflect-metadata'
import { RequestMethod, Type } from '@nestjs/common'
import { METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants'
import { EnumUserRole } from '@prisma/types'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'
import { ADMIN_API_V1_PREFIX } from 'src/constants'
import { IS_PUBLIC_KEY } from 'src/decorators/public.decorator'
import { ROLES_KEY } from 'src/decorators/roles.decorator'
import { ADMIN_ONLY, BOTH, PUBLIC } from './admin-routes-list.spec'

// Spec 0108 (AC-1, AC-2, AC-3): what every admin handler names, compared with the written list in both directions. The
// controllers are found from the modules themselves, so a new route can't be left out of this test by forgetting it.

const SRC = join(__dirname, '..')

// Every REST root module (admin, testing, courier, partner, public), then everything each one imports.
function registeredControllers(): Set<Type> {
  const found = new Set<Type>()
  const seen = new Set<unknown>()
  const walk = (imported: any) => {
    // `forwardRef` is a wrapper, and a dynamic module is an object with `module`.
    const one = imported?.forwardRef ? imported.forwardRef() : imported
    const module = one?.module ?? one
    if (typeof module !== 'function' || seen.has(module)) return
    seen.add(module)
    for (const controller of Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, module) ?? []) found.add(controller)
    for (const next of Reflect.getMetadata(MODULE_METADATA.IMPORTS, module) ?? []) walk(next)
  }
  for (const file of readdirSync(join(SRC, 'rest-api'))) {
    if (!file.endsWith('.rest-api.module.ts')) continue
    Object.values(require(join(SRC, 'rest-api', file))).forEach(walk)
  }
  return found
}

// Every class in the source that carries `@Controller`, registered anywhere or not.
function controllersInTheSource(): Set<Type> {
  const found = new Set<Type>()
  const read = (folder: string) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = join(folder, entry.name)
      if (entry.isDirectory()) read(path)
      else if (path.endsWith('.ts') && !path.endsWith('.spec.ts')) {
        if (!/^@(\w+\.)?Controller\(/m.test(readFileSync(path, 'utf8'))) continue
        for (const exported of Object.values(require(path))) {
          if (typeof exported === 'function' && Reflect.hasMetadata(PATH_METADATA, exported)) {
            found.add(exported as Type)
          }
        }
      }
    }
  }
  read(SRC)
  return found
}

const clean = (path: string) => path.replace(/\/+/g, '/').replace(/^\/|\/$/g, '')
const isAdminController = (controller: Type) =>
  clean(Reflect.getMetadata(PATH_METADATA, controller)).startsWith(clean(ADMIN_API_V1_PREFIX))

type Handler = { route: string; name: string; roles: string[] | undefined; isPublic: boolean }

function handlersOf(controller: Type): Handler[] {
  const base = clean(Reflect.getMetadata(PATH_METADATA, controller))
  const found: Handler[] = []
  for (let proto = controller.prototype; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      const handler = Object.getOwnPropertyDescriptor(proto, key)?.value
      if (typeof handler !== 'function' || !Reflect.hasMetadata(METHOD_METADATA, handler)) continue
      const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler)]
      for (const path of [Reflect.getMetadata(PATH_METADATA, handler)].flat()) {
        const full = clean(`${base}/${path}`).slice(clean(ADMIN_API_V1_PREFIX).length + 1)
        found.push({
          route: `${method} ${full}`,
          name: `${controller.name}.${key}`,
          // As RolesGuard reads it: the handler's list, else the class's.
          roles: Reflect.getMetadata(ROLES_KEY, handler) ?? Reflect.getMetadata(ROLES_KEY, controller),
          isPublic: Reflect.getMetadata(IS_PUBLIC_KEY, handler) === true,
        })
      }
    }
  }
  return found
}

const HOW_TO_FIX =
  'An admin route differs from src/guards/admin-routes-list.spec.ts. Give the handler @Roles(EnumUserRole.ADMIN), or ' +
  'add EnumUserRole.DISPATCHER only if a dispatcher should use it (spec 0108, Access table), then add its line to the list.'

describe('Who may use each admin route (Spec 0108)', () => {
  const admin = [...registeredControllers()].filter(isAdminController)
  const handlers = admin.flatMap(handlersOf)

  // An empty walk would pass every comparison below.
  test('finds the admin handlers (a floor, so nothing passes by finding nothing)', () => {
    expect(admin.length).toBeGreaterThanOrEqual(31)
    expect(handlers.length).toBeGreaterThanOrEqual(140)
  })

  test('every admin controller in the source is one a REST root module registers', () => {
    const names = (controllers: Iterable<Type>) => [...controllers].map((one) => one.name).sort()
    expect(names(admin)).toEqual(names([...controllersInTheSource()].filter(isAdminController)))
  })

  test('every handler names its roles or is public (AC-2)', () => {
    const unnamed = handlers.filter((one) => !one.isPublic && !one.roles?.length).map((one) => one.name)
    expect({ howToFix: HOW_TO_FIX, unnamed }).toEqual({ howToFix: HOW_TO_FIX, unnamed: [] })
  })

  test('each route names exactly the roles the written list gives it, both ways (AC-1, AC-2, AC-3)', () => {
    const written = [
      ...PUBLIC.map((route) => `${route} -> public`),
      ...BOTH.map((route) => `${route} -> ${EnumUserRole.ADMIN}+${EnumUserRole.DISPATCHER}`),
      ...ADMIN_ONLY.map((route) => `${route} -> ${EnumUserRole.ADMIN}`),
    ]
    const named = handlers.map(
      (one) => `${one.route} -> ${one.isPublic ? 'public' : [...(one.roles ?? [])].sort().join('+')}`
    )
    const differences = {
      howToFix: HOW_TO_FIX,
      inTheCodeButNotTheList: named.filter((line) => !written.includes(line)).sort(),
      inTheListButNotTheCode: written.filter((line) => !named.includes(line)).sort(),
    }
    expect(differences).toEqual({ howToFix: HOW_TO_FIX, inTheCodeButNotTheList: [], inTheListButNotTheCode: [] })
    // And no route twice in either.
    expect(named).toHaveLength(written.length)
  })
})
