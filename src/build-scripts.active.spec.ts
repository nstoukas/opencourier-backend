// Scope row 427: the backend starts from its own build. A real `yarn build` is too heavy for the unit suite, so
// these tests pin the two things that broke production startup:
//   1. `build:prisma-client` copies the generated Prisma client cleanly into `dist/prisma/client` on every run.
//   2. `build` runs `build:prisma-client` after `nest build` (only on success), and `start:prod` starts the exact
//      compiled file that TypeScript writes for `src/main.ts`.
import { execSync } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { delimiter, join, relative, resolve } from 'path'
import * as ts from 'typescript'

const root = resolve(__dirname, '..')

interface PackageManifest {
  scripts: Record<string, string>
}

// Always read scripts live from package.json so a change there is tested directly, never a copy of the command.
function readScripts(): Record<string, string> {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as PackageManifest
  return manifest.scripts
}

function writeTextFile(filePath: string, content: string): void {
  mkdirSync(resolve(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

function makeFakeBin(dir: string, traceFile: string): string {
  const binDir = join(dir, 'fake-bin')
  mkdirSync(binDir, { recursive: true })

  // Tiny POSIX shell stubs so `scripts.build` really runs through `/bin/sh` with `&&` / `;` semantics intact.
  const nestStub = join(binDir, 'nest')
  writeFileSync(nestStub, `#!/bin/sh\necho "nest $*" >> "${traceFile}"\nexit "\${FAKE_NEST_EXIT:-0}"\n`, 'utf8')
  chmodSync(nestStub, 0o755)

  const yarnStub = join(binDir, 'yarn')
  writeFileSync(yarnStub, `#!/bin/sh\necho "yarn $*" >> "${traceFile}"\nexit 0\n`, 'utf8')
  chmodSync(yarnStub, 0o755)

  return binDir
}

describe('row 427: production build and start scripts', () => {
  const tempDirs: string[] = []
  const repoBin = join(root, 'node_modules', '.bin')

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  describe('build:prisma-client', () => {
    it('copies every file and nested folder from prisma/client into dist/prisma/client', () => {
      const scripts = readScripts()
      expect(scripts['build:prisma-client']).toBeDefined()

      const workDir = makeTempDir('oc-build-prisma-copy-')
      writeTextFile(join(workDir, 'prisma', 'client', 'index.js'), '// generated prisma client\n')
      writeTextFile(join(workDir, 'prisma', 'client', 'schema.prisma'), 'datasource db {}\n')
      writeTextFile(join(workDir, 'prisma', 'client', 'runtime', 'library.js'), '// nested runtime\n')
      // Existing compiled app code under dist/src must stay untouched when copying the Prisma client.
      writeTextFile(join(workDir, 'dist', 'src', 'main.js'), '// compiled main\n')

      execSync(scripts['build:prisma-client'] as string, {
        cwd: workDir,
        env: { ...process.env, PATH: `${repoBin}${delimiter}${process.env.PATH ?? ''}` },
        stdio: 'pipe',
      })

      expect(readFileSync(join(workDir, 'dist', 'prisma', 'client', 'index.js'), 'utf8')).toBe(
        '// generated prisma client\n'
      )
      expect(readFileSync(join(workDir, 'dist', 'prisma', 'client', 'schema.prisma'), 'utf8')).toBe(
        'datasource db {}\n'
      )
      expect(readFileSync(join(workDir, 'dist', 'prisma', 'client', 'runtime', 'library.js'), 'utf8')).toBe(
        '// nested runtime\n'
      )
      expect(readFileSync(join(workDir, 'dist', 'src', 'main.js'), 'utf8')).toBe('// compiled main\n')
    })

    it('when run twice after a file is removed, leaves no dist/prisma/client/client and no stale files', () => {
      const scripts = readScripts()
      const workDir = makeTempDir('oc-build-prisma-twice-')
      const env = { ...process.env, PATH: `${repoBin}${delimiter}${process.env.PATH ?? ''}` }

      writeTextFile(join(workDir, 'prisma', 'client', 'index.js'), '// version 1\n')
      writeTextFile(join(workDir, 'prisma', 'client', 'stale.js'), '// removed before second run\n')
      writeTextFile(join(workDir, 'prisma', 'client', 'runtime', 'library.js'), '// runtime v1\n')
      writeTextFile(join(workDir, 'prisma', 'client', 'runtime', 'old-helper.js'), '// removed nested\n')

      execSync(scripts['build:prisma-client'] as string, { cwd: workDir, env, stdio: 'pipe' })
      expect(existsSync(join(workDir, 'dist', 'prisma', 'client', 'stale.js'))).toBe(true)
      expect(existsSync(join(workDir, 'dist', 'prisma', 'client', 'runtime', 'old-helper.js'))).toBe(true)

      // Simulate regenerating prisma/client without the stale files and with updated code.
      rmSync(join(workDir, 'prisma', 'client', 'stale.js'))
      rmSync(join(workDir, 'prisma', 'client', 'runtime', 'old-helper.js'))
      writeTextFile(join(workDir, 'prisma', 'client', 'index.js'), '// version 2\n')

      execSync(scripts['build:prisma-client'] as string, { cwd: workDir, env, stdio: 'pipe' })

      expect(existsSync(join(workDir, 'dist', 'prisma', 'client', 'client'))).toBe(false)
      expect(existsSync(join(workDir, 'dist', 'prisma', 'client', 'stale.js'))).toBe(false)
      expect(existsSync(join(workDir, 'dist', 'prisma', 'client', 'runtime', 'old-helper.js'))).toBe(false)
      expect(readFileSync(join(workDir, 'dist', 'prisma', 'client', 'index.js'), 'utf8')).toBe('// version 2\n')
      expect(readFileSync(join(workDir, 'dist', 'prisma', 'client', 'runtime', 'library.js'), 'utf8')).toBe(
        '// runtime v1\n'
      )
    })

    it('fails when prisma/client does not exist yet', () => {
      const scripts = readScripts()
      const workDir = makeTempDir('oc-build-prisma-missing-')

      expect(() =>
        execSync(scripts['build:prisma-client'] as string, {
          cwd: workDir,
          env: { ...process.env, PATH: `${repoBin}${delimiter}${process.env.PATH ?? ''}` },
          stdio: 'pipe',
        })
      ).toThrow()
    })
  })

  describe('build', () => {
    it('runs build:prisma-client after nest build when nest build succeeds', () => {
      const scripts = readScripts()
      const workDir = makeTempDir('oc-build-order-')
      const traceFile = join(workDir, 'trace.log')
      const fakeBin = makeFakeBin(workDir, traceFile)

      execSync(scripts.build as string, {
        cwd: workDir,
        env: {
          ...process.env,
          PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
          FAKE_NEST_EXIT: '0',
        },
        stdio: 'pipe',
      })

      const calls = readFileSync(traceFile, 'utf8').trim().split('\n')
      expect(calls).toEqual(['nest build', 'yarn build:prisma-client'])
    })

    it('stops and does not run build:prisma-client when nest build fails', () => {
      const scripts = readScripts()
      const workDir = makeTempDir('oc-build-fail-')
      const traceFile = join(workDir, 'trace.log')
      const fakeBin = makeFakeBin(workDir, traceFile)

      expect(() =>
        execSync(scripts.build as string, {
          cwd: workDir,
          env: {
            ...process.env,
            PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ''}`,
            FAKE_NEST_EXIT: '1',
          },
          stdio: 'pipe',
        })
      ).toThrow()

      const calls = readFileSync(traceFile, 'utf8').trim().split('\n')
      expect(calls).toEqual(['nest build'])
    })
  })

  describe('start:prod', () => {
    // Ask TypeScript itself where the plain compiler writes the .js file for src/main.ts under tsconfig.json.
    function plainCompilerMainOutput(): string {
      const configPath = join(root, 'tsconfig.json')
      const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile)
      expect(error).toBeUndefined()

      const parsed = ts.parseJsonConfigFileContent(config, ts.sys, root, undefined, configPath)
      const outputs = ts.getOutputFileNames(parsed, join(root, 'src', 'main.ts'), false)
      const jsOutput = outputs.find((file) => file.endsWith('.js'))
      expect(jsOutput).toBeDefined()
      return relative(root, jsOutput as string)
    }

    it('starts the exact file the plain TypeScript compiler writes for src/main.ts', () => {
      const scripts = readScripts()
      const expectedEntry = plainCompilerMainOutput()
      expect(expectedEntry).toBe(join('dist', 'src', 'main.js'))

      const workDir = makeTempDir('oc-start-prod-')
      const markerFile = join(workDir, 'started.txt')
      writeTextFile(
        join(workDir, expectedEntry),
        `require('fs').writeFileSync(${JSON.stringify(markerFile)}, 'started', 'utf8')\n`
      )

      execSync(scripts['start:prod'] as string, { cwd: workDir, stdio: 'pipe' })
      expect(readFileSync(markerFile, 'utf8')).toBe('started')
    })

    it('fails if only webpack output (dist/main.js) exists instead of the plain compiler output', () => {
      const scripts = readScripts()
      const workDir = makeTempDir('oc-start-prod-wrong-path-')
      writeTextFile(join(workDir, 'dist', 'main.js'), 'process.exit(0)\n')

      expect(() => execSync(scripts['start:prod'] as string, { cwd: workDir, stdio: 'pipe' })).toThrow()
    })
  })
})
