// Scope row 410: the backend sends no request traces anywhere (they carried each request's web address, and a customer
// search carries the name in it). This fails if the tracing code or its packages come back. It reads files only, so it
// does not matter what happens to be installed in node_modules.
import { readdirSync, readFileSync } from 'fs'
import { join, relative } from 'path'

const root = join(__dirname, '..')

// Anything that records or ships traces. An entry ending in "/" means every package of that scope.
const TRACE_PACKAGES = [
  '@opentelemetry/',
  '@google-cloud/opentelemetry-cloud-trace-exporter',
  '@google-cloud/trace-agent',
  '@prisma/instrumentation',
]

const isTracePackage = (name: string) =>
  TRACE_PACKAGES.some((banned) => (banned.endsWith('/') ? name.startsWith(banned) : name === banned))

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

describe('row 410: no request traces', () => {
  it('sees every way of loading a package (so the next test cannot pass by seeing nothing)', () => {
    const sample = `import a from '@opentelemetry/a'\nimport '@opentelemetry/b'\nrequire("@opentelemetry/c")\nawait import('@opentelemetry/d')`
    expect(loadedPackages(sample).filter(isTracePackage)).toHaveLength(4)
  })

  it('no source file under src loads a tracing package', () => {
    const files = sourceFiles(join(root, 'src'))
    expect(files.map((file) => relative(root, file))).toContain(join('src', 'main.ts'))

    const found = files.flatMap((file) =>
      loadedPackages(readFileSync(file, 'utf8'))
        .filter(isTracePackage)
        .map((name) => `${relative(root, file)} loads ${name}`)
    )
    expect(found).toEqual([])
  })

  it('package.json asks for no tracing package', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    const asked = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap((section) =>
      Object.keys(manifest[section] ?? {})
    )
    expect(asked).toContain('@nestjs/core')
    expect(asked.filter(isTracePackage)).toEqual([])
  })

  it('yarn.lock installs none of the packages only the traces used', () => {
    // @opentelemetry/api is left out on purpose: Google's Firestore client (through firebase-admin) still needs it,
    // and by itself it sends nothing.
    const lock = readFileSync(join(root, 'yarn.lock'), 'utf8')
    const installed = [...lock.matchAll(/^ {2}resolution: "(@?[^@"]+)@/gm)].map((m) => m[1] as string)
    expect(installed).toContain('@opentelemetry/api')
    const onlyForTraces =
      /^(@google-cloud\/opentelemetry-|@google-cloud\/trace-agent$|@prisma\/instrumentation$|@opentelemetry\/(instrumentation|sdk-trace-))/
    expect(installed.filter((name) => onlyForTraces.test(name))).toEqual([])
  })
})
