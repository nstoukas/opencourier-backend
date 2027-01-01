import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

// Capture process.env BEFORE loading @prisma/types, because the generated prisma/client/index.js calls
// warnEnvConflicts() at import time, which loads this repo's own .env relative to __dirname (ignoring process.chdir).
const initialEnv = { ...process.env }
const prismaTypes = jest.requireActual<typeof import('@prisma/types')>('@prisma/types')

// Scope row 441: TestingRestApiModule must be excluded from AppModule's imports when NODE_ENV is 'production'
// (including when NODE_ENV comes only from a .env file read by ConfigModule.forRoot) and included everywhere else.
describe('AppModule REST API imports by NODE_ENV (row 441)', () => {
  const originalCwd = process.cwd()
  const tempDirs: string[] = []

  function restoreEnv() {
    for (const key of Object.keys(process.env)) {
      if (!(key in initialEnv)) delete process.env[key]
    }
    Object.assign(process.env, initialEnv)
  }

  // Creates an isolated temporary folder so this machine's .env never leaks into ConfigModule.forRoot.
  function makeTempDir(envFileContents?: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc-app-module-441-'))
    tempDirs.push(dir)
    if (envFileContents !== undefined) {
      fs.writeFileSync(path.join(dir, '.env'), envFileContents, 'utf8')
    }
    return dir
  }

  // Loads src/app.module fresh inside jest.isolateModules so top-level constants and @Module({...}) re-run under
  // the current process.env and working directory, then reads Nest's 'imports' metadata from AppModule.
  function loadAppModuleImportNames(): string[] {
    let imports: unknown[] = []
    jest.isolateModules(() => {
      // Reuse the already-loaded @prisma/types so reloading AppModule does not re-read this repo's .env via prisma/client.
      jest.doMock('@prisma/types', () => prismaTypes)
      // Relative path resolves from __dirname, so process.chdir to a temp folder still loads this repo's AppModule.
      const { AppModule } = require('./app.module') as { AppModule: Function }
      imports = (Reflect.getMetadata('imports', AppModule) as unknown[]) ?? []
    })
    return imports
      .map((entry) => (typeof entry === 'function' ? entry.name : undefined))
      .filter((name): name is string => Boolean(name))
  }

  beforeEach(() => {
    restoreEnv()
  })

  afterEach(() => {
    process.chdir(originalCwd)
    restoreEnv()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  const ALWAYS_PRESENT_REST_MODULES = [
    'AdminRestApiModule',
    'CourierRestApiModule',
    'PartnerRestApiModule',
    'PublicRestApiModule',
  ]

  describe('NODE_ENV from process.env (isolated from any .env file)', () => {
    test('excludes TestingRestApiModule when NODE_ENV is production and keeps the four core REST modules', () => {
      process.chdir(makeTempDir())
      process.env.NODE_ENV = 'production'

      const names = loadAppModuleImportNames()

      expect(names).not.toContain('TestingRestApiModule')
      for (const moduleName of ALWAYS_PRESENT_REST_MODULES) {
        expect(names).toContain(moduleName)
      }
    })

    test.each<[string, string | undefined]>([
      ['development', 'development'],
      ['test', 'test'],
      ['unset', undefined],
    ])(
      'includes TestingRestApiModule when NODE_ENV is %s and keeps the four core REST modules',
      (_label, nodeEnv) => {
        // Empty temp folder ensures this machine's .env is not read when NODE_ENV is unset.
        process.chdir(makeTempDir())
        if (nodeEnv === undefined) {
          delete process.env.NODE_ENV
        } else {
          process.env.NODE_ENV = nodeEnv
        }

        const names = loadAppModuleImportNames()

        if (nodeEnv === undefined) {
          expect(process.env.NODE_ENV).toBeUndefined()
        }
        expect(names).toContain('TestingRestApiModule')
        for (const moduleName of ALWAYS_PRESENT_REST_MODULES) {
          expect(names).toContain(moduleName)
        }
      }
    )
  })

  describe('NODE_ENV set only in .env (evaluated after ConfigModule.forRoot)', () => {
    test('excludes TestingRestApiModule when NODE_ENV is unset in process.env and .env holds only NODE_ENV=production', () => {
      const tempDir = makeTempDir('NODE_ENV=production\n')
      delete process.env.NODE_ENV
      process.chdir(tempDir)

      const names = loadAppModuleImportNames()

      expect(process.env.NODE_ENV).toBe('production')
      expect(names).not.toContain('TestingRestApiModule')
      for (const moduleName of ALWAYS_PRESENT_REST_MODULES) {
        expect(names).toContain(moduleName)
      }
    })

    test('includes TestingRestApiModule when NODE_ENV is unset in process.env and .env holds only NODE_ENV=development', () => {
      const tempDir = makeTempDir('NODE_ENV=development\n')
      delete process.env.NODE_ENV
      process.chdir(tempDir)

      const names = loadAppModuleImportNames()

      expect(process.env.NODE_ENV).toBe('development')
      expect(names).toContain('TestingRestApiModule')
      for (const moduleName of ALWAYS_PRESENT_REST_MODULES) {
        expect(names).toContain(moduleName)
      }
    })
  })
})
