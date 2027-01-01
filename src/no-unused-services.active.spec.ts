// Scope row 439: the backend drops its unused third-party services (Ably, Stripe, Google Cloud Tasks,
// Nest microservices, Ethereum/blockchain clients) and stops asking for @google-cloud/storage directly,
// while keeping firebase-admin for offer push notifications.
// Reads files only, so it does not depend on what happens to be in node_modules.
import { readdirSync, readFileSync } from 'fs'
import { join, relative } from 'path'

const root = join(__dirname, '..')

// Removed from both package.json and yarn.lock, and never imported under src/.
const REMOVED_PACKAGES = [
  'ably',
  'stripe',
  'ethers',
  'viem',
  '@google-cloud/tasks',
  '@nestjs/microservices',
] as const

// @google-cloud/storage may still appear in yarn.lock as a transitive dependency of firebase-admin,
// so it is forbidden in package.json and in src/ imports, but not in yarn.lock.
const FORBIDDEN_DIRECT_AND_IMPORTED = [...REMOVED_PACKAGES, '@google-cloud/storage'] as const

const matchesPackage = (imported: string, list: readonly string[]) =>
  list.some((pkg) => imported === pkg || imported.startsWith(`${pkg}/`))

// Every package a file loads: `from 'x'`, `import 'x'`, `import('x')` and `require('x')`.
const loadedPackages = (source: string) =>
  [...source.matchAll(/(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\()\s*['"`]([^'"`\n]+)['"`]/g)].map(
    (m) => m[1] as string
  )

// Every resolved entry header at the start of a line in Yarn Berry's lockfile: `"<name>@npm:..."`.
const lockfileEntryHeaders = (lockfile: string) =>
  [...lockfile.matchAll(/^"(@?[^@"]+)@npm:/gm)].map((m) => m[1] as string)

const sourceFiles = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name)
    if (entry.isDirectory()) return sourceFiles(path)
    return /\.[cm]?[jt]sx?$/.test(entry.name) && !/\.spec\.ts$/.test(entry.name) ? [path] : []
  })

describe('row 439: removed unused services and packages', () => {
  it('detects every form of package import and lockfile entry header (guard self-check)', () => {
    const sampleSource = [
      `import Ably from 'ably'`,
      `import 'stripe/types'`,
      `const { ethers } = require("ethers")`,
      `const v = await import('viem')`,
      `import { CloudTasksClient } from '@google-cloud/tasks'`,
      `import { Storage } from '@google-cloud/storage'`,
      `import { MicroserviceOptions } from '@nestjs/microservices'`,
      // Firebase stays and must not match the removed list.
      `import * as admin from 'firebase-admin'`,
    ].join('\n')

    expect(loadedPackages(sampleSource).filter((pkg) => matchesPackage(pkg, FORBIDDEN_DIRECT_AND_IMPORTED))).toHaveLength(
      7
    )

    const sampleLock = [
      '"ably@npm:^1.2.48":',
      '  version: 1.2.48',
      '  # ably mentioned in a comment must not be matched by bare word search',
      '"@google-cloud/tasks@npm:^5.0.0":',
      '  version: 5.0.0',
      '"firebase-admin@npm:13.10.0":',
      '  version: 13.10.0',
    ].join('\n')

    const headers = lockfileEntryHeaders(sampleLock)
    expect(headers).toEqual(['ably', '@google-cloud/tasks', 'firebase-admin'])
  })

  it('package.json asks for none of the removed packages or @google-cloud/storage, and keeps firebase-admin', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const asked = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap((section) =>
      Object.keys(manifest[section] ?? {})
    )

    expect(asked).toContain('firebase-admin')
    expect(asked.filter((name) => matchesPackage(name, FORBIDDEN_DIRECT_AND_IMPORTED))).toEqual([])
  })

  it('yarn.lock has no resolved entry header for any removed package, and keeps firebase-admin', () => {
    const lock = readFileSync(join(root, 'yarn.lock'), 'utf8')
    const headers = lockfileEntryHeaders(lock)

    expect(headers).toContain('firebase-admin')
    expect(headers.filter((name) => matchesPackage(name, REMOVED_PACKAGES))).toEqual([])
  })

  it('no source file under src imports a removed package or @google-cloud/storage', () => {
    const files = sourceFiles(join(root, 'src'))
    expect(files.map((file) => relative(root, file))).toContain(join('src', 'main.ts'))

    const found = files.flatMap((file) =>
      loadedPackages(readFileSync(file, 'utf8'))
        .filter((pkg) => matchesPackage(pkg, FORBIDDEN_DIRECT_AND_IMPORTED))
        .map((name) => `${relative(root, file)} imports ${name}`)
    )
    expect(found).toEqual([])
  })
})
