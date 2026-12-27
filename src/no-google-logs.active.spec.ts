// Scope row 427: the backend sends no log lines to Google Cloud (logs can carry personal data, so they stay on the
// server's own console). This guard fails if Google's logging packages or `flatted` come back. It reads files only,
// so it does not matter what happens to be installed in node_modules.
import { readdirSync, readFileSync } from 'fs'
import { join, relative } from 'path'

const root = join(__dirname, '..')

const GOOGLE_LOG_PACKAGES = ['@google-cloud/logging-winston', '@google-cloud/logging']

const isGoogleLogPackage = (name: string) =>
  GOOGLE_LOG_PACKAGES.some((banned) => name === banned || name.startsWith(`${banned}/`))

// Every package a file loads: `from 'x'`, `import 'x'`, `import('x')` and `require('x')`.
const loadedPackages = (source: string) =>
  [...source.matchAll(/(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\()\s*['"`]([^'"`\n]+)['"`]/g)].map(
    (m) => m[1] as string
  )

const sourceFiles = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.[cm]?[jt]sx?$/.test(entry.name) && !/\.spec\.ts$/.test(entry.name) ? [path] : []
  })

describe('row 427: no Google Cloud logging packages', () => {
  it('sees every way of loading a Google logging package (so the next test cannot pass by seeing nothing)', () => {
    const sample = [
      `import { LoggingWinston } from '@google-cloud/logging-winston'`,
      `import '@google-cloud/logging'`,
      `require("@google-cloud/logging-winston")`,
      `await import('@google-cloud/logging/build/src/log')`,
      // Unrelated Google packages that stay in the project must not trigger this guard.
      `import { Storage } from '@google-cloud/storage'`,
    ].join('\n')
    expect(loadedPackages(sample).filter(isGoogleLogPackage)).toHaveLength(4)
  })

  it('no source file under src loads @google-cloud/logging-winston or @google-cloud/logging', () => {
    const files = sourceFiles(join(root, 'src'))
    const relativePaths = files.map((file) => relative(root, file))
    expect(relativePaths).toContain(join('src', 'services', 'logger', 'index.ts'))
    expect(relativePaths).toContain(join('src', 'main.ts'))

    const found = files.flatMap((file) =>
      loadedPackages(readFileSync(file, 'utf8'))
        .filter(isGoogleLogPackage)
        .map((name) => `${relative(root, file)} loads ${name}`)
    )
    expect(found).toEqual([])
  })

  it('package.json asks for neither Google logging package nor flatted', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const asked = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap((section) =>
      Object.keys(manifest[section] ?? {})
    )
    expect(asked).toContain('winston')
    expect(asked).toContain('@nestjs/core')
    expect(asked.filter((name) => isGoogleLogPackage(name) || name === 'flatted')).toEqual([])
  })

  it('yarn.lock installs neither @google-cloud/logging-winston nor @google-cloud/logging', () => {
    const lock = readFileSync(join(root, 'yarn.lock'), 'utf8')
    const installed = [...lock.matchAll(/^ {2}resolution: "(@?[^@"]+)@/gm)].map((m) => m[1] as string)
    expect(installed).toContain('winston')
    expect(installed.filter(isGoogleLogPackage)).toEqual([])
  })
})
