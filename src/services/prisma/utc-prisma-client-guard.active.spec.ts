import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'

// Scope row 303: every database connection in the backend (server, seeds, and scripts) must go through UtcPrismaClient
// so connections always negotiate UTC. This guard scans every non-spec .ts file under src/ and scripts/ using
// TypeScript's parser so comments and strings never trigger false positives, while `new PrismaClient(...)` and
// `extends PrismaClient` are caught anywhere outside utc-prisma-client.ts.

const ROOT = path.resolve(__dirname, '../../..')
const ALLOWED_FILE = 'src/services/prisma/utc-prisma-client.ts'

// Collect every non-spec .ts file under a folder, as a forward-slash path relative to the repo root.
function collectTypeScriptFiles(relativeDir: string): string[] {
  const fullDir = path.join(ROOT, relativeDir)
  return fs.readdirSync(fullDir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(fullDir, entry.name)
    const rel = path.relative(ROOT, full).split(path.sep).join('/')
    if (entry.isDirectory()) return collectTypeScriptFiles(rel)
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') ? [rel] : []
  })
}

function isPrismaClientRef(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr)) return expr.text === 'PrismaClient'
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text === 'PrismaClient'
  return false
}

// Find every `new PrismaClient(...)` or `extends PrismaClient` expression in TypeScript source text.
function findBarePrismaClientUses(sourceText: string): string[] {
  const sourceFile = ts.createSourceFile('source.ts', sourceText, ts.ScriptTarget.ES2020, true)
  const hits: string[] = []

  const visit = (node: ts.Node) => {
    if (ts.isNewExpression(node) && isPrismaClientRef(node.expression)) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
      hits.push(`line ${line}: ${node.getText(sourceFile)}`)
    }
    if (ts.isHeritageClause(node) && node.token === ts.SyntaxKind.ExtendsKeyword) {
      for (const heritageType of node.types) {
        if (isPrismaClientRef(heritageType.expression)) {
          const line = sourceFile.getLineAndCharacterOfPosition(heritageType.getStart(sourceFile)).line + 1
          hits.push(`line ${line}: extends ${heritageType.getText(sourceFile)}`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return hits
}

describe('no bare PrismaClient outside utc-prisma-client.ts (row 303)', () => {
  const srcFiles = collectTypeScriptFiles('src')
  const scriptFiles = collectTypeScriptFiles('scripts')
  const allFiles = [...srcFiles, ...scriptFiles]

  test('scans a real, non-empty list of source files under both src/ and scripts/', () => {
    expect(srcFiles.length).toBeGreaterThan(50)
    expect(scriptFiles.length).toBeGreaterThanOrEqual(9)
    expect(allFiles).toContain(ALLOWED_FILE)
    expect(allFiles).toContain('src/services/prisma/prisma.service.ts')
    expect(allFiles).toContain('src/db-seeds/seed.ts')
    expect(allFiles).toContain('scripts/createCourierAccount.ts')

    // Confirm the scanner genuinely detects `extends PrismaClient` on the one allowed file itself.
    const allowedSource = fs.readFileSync(path.join(ROOT, ALLOWED_FILE), 'utf8')
    expect(findBarePrismaClientUses(allowedSource)).toHaveLength(1)
  })

  test('no .ts file under src/ or scripts/ instantiates or extends PrismaClient directly', () => {
    const violations: string[] = []

    for (const file of allFiles) {
      if (file === ALLOWED_FILE) continue
      const source = fs.readFileSync(path.join(ROOT, file), 'utf8')
      for (const hit of findBarePrismaClientUses(source)) {
        violations.push(`${file} (${hit})`)
      }
    }

    expect(violations).toEqual([])
  })

  describe('what the guard catches and allows', () => {
    test('flags new PrismaClient() and new Prisma.PrismaClient() and extends PrismaClient', () => {
      const bad = `
        const a = new PrismaClient()
        const b = new PrismaClient({ log: ['error'] })
        const c = new Prisma.PrismaClient()
        class BadService extends PrismaClient {}
        class AlsoBad extends Prisma.PrismaClient {}
      `
      expect(findBarePrismaClientUses(bad)).toHaveLength(5)
    })

    test('allows UtcPrismaClient, PrismaClientKnownRequestError, type annotations, and comments', () => {
      const ok = `
        // Never use new PrismaClient() or extends PrismaClient here.
        /* new PrismaClient() */
        import { PrismaClient } from '@prisma/types'
        const okClient = new UtcPrismaClient()
        class GoodService extends UtcPrismaClient {}
        const err = new PrismaClientKnownRequestError('not found', { code: 'P2025', clientVersion: '5' })
        function seed(prisma: PrismaClient) { return prisma }
      `
      expect(findBarePrismaClientUses(ok)).toEqual([])
    })
  })
})
