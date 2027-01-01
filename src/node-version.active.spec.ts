// Scope row 443 (spec 0119, AC-1): one Node line across every backend file that names or reads it.
// This test never hardcodes a version number, so a later upgrade or rollback needs no edit here.
import { readFileSync } from 'fs'
import { join, resolve } from 'path'

const root = resolve(__dirname, '..')

interface PackageManifest {
  engines?: {
    node?: string
  }
}

interface SetupNodeStep {
  uses: string
  nodeVersionFiles: string[]
}

interface ChecksWorkflowReport {
  nodeVersionLines: string[]
  setupNodeSteps: SetupNodeStep[]
}

// Parse `.nvmrc`: must be exactly one line holding a positive integer major version (e.g. `20`, never `v18.16.0`).
function parseNvmrcMajor(raw: string): number | null {
  const withoutFinalNewline = raw.replace(/\r?\n$/, '')
  if (!/^[1-9]\d*$/.test(withoutFinalNewline)) {
    return null
  }
  return Number(withoutFinalNewline)
}

function expectedEnginesNode(major: number): string {
  return `>=${major} <${major + 1}`
}

// Remove a YAML `#` comment outside single or double quotes.
function stripYamlComment(line: string): string {
  let inSingle = false
  let inDouble = false

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle
    } else if (ch === '"' && !inSingle && line[i - 1] !== '\\') {
      inDouble = !inDouble
    } else if (ch === '#' && !inSingle && !inDouble) {
      const prev = i === 0 ? '' : line[i - 1]
      if (i === 0 || prev === ' ' || prev === '\t') {
        return line.slice(0, i)
      }
    }
  }

  return line
}

function unquoteYamlScalar(value: string): string {
  const trimmed = value.trim()
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"')))
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

// Inspect a GitHub Actions workflow without pulling in an extra YAML parser dependency.
function inspectChecksWorkflow(yaml: string): ChecksWorkflowReport {
  const rawLines = yaml.split(/\r?\n/)
  const nodeVersionLines: string[] = []
  const setupNodeSteps: SetupNodeStep[] = []

  for (const rawLine of rawLines) {
    const clean = stripYamlComment(rawLine)
    if (/^\s*(?:-\s*)?['"]?node-version['"]?\s*:/.test(clean)) {
      nodeVersionLines.push(clean.trim())
    }
  }

  for (let i = 0; i < rawLines.length; i += 1) {
    const firstClean = stripYamlComment(rawLines[i] ?? '')
    const itemMatch = /^(\s*)-\s+(.*)$/.exec(firstClean)
    if (!itemMatch) continue

    const dashIndent = (itemMatch[1] ?? '').length
    const firstContent = itemMatch[2] ?? ''
    // Column where sibling keys of this step align (`uses:` and `with:` under `- uses:`).
    const stepPropIndent = firstClean.length - firstContent.length

    const block: Array<{ indent: number; text: string }> = [{ indent: stepPropIndent, text: firstContent.trim() }]

    for (let j = i + 1; j < rawLines.length; j += 1) {
      const nextClean = stripYamlComment(rawLines[j] ?? '')
      if (nextClean.trim() === '') continue
      const indentMatch = /^(\s*)/.exec(nextClean)
      const indent = (indentMatch?.[1] ?? '').length
      if (indent <= dashIndent) break
      block.push({ indent, text: nextClean.trim() })
    }

    const usesEntry = block.find((entry) => entry.indent === stepPropIndent && /^uses\s*:/.test(entry.text))
    if (!usesEntry) continue

    const usesValue = unquoteYamlScalar(usesEntry.text.replace(/^uses\s*:/, ''))
    if (!/^actions\/setup-node(?:@|$)/.test(usesValue)) continue

    const nodeVersionFiles: string[] = []
    const withIndex = block.findIndex((entry) => entry.indent === stepPropIndent && /^with\s*:$/.test(entry.text))
    if (withIndex !== -1) {
      for (let k = withIndex + 1; k < block.length; k += 1) {
        const entry = block[k]
        if (!entry || entry.indent <= stepPropIndent) break
        const fileMatch = /^['"]?node-version-file['"]?\s*:(.*)$/.exec(entry.text)
        if (fileMatch) {
          nodeVersionFiles.push(unquoteYamlScalar(fileMatch[1] ?? ''))
        }
      }
    }

    setupNodeSteps.push({ uses: usesValue, nodeVersionFiles })
  }

  return { nodeVersionLines, setupNodeSteps }
}

function findRenderNodeVersionLines(yaml: string): string[] {
  return yaml
    .split(/\r?\n/)
    .map((line) => stripYamlComment(line).trim())
    .filter((line) => /\bNODE_VERSION\b/.test(line))
}

describe('row 443: one Node version across backend config files (spec 0119, AC-1)', () => {
  it('.nvmrc holds exactly one positive major version number', () => {
    const raw = readFileSync(join(root, '.nvmrc'), 'utf8')
    const major = parseNvmrcMajor(raw)
    expect(major).not.toBeNull()
  })

  it('package.json engines.node matches ">=N <N+1" for the major number in .nvmrc', () => {
    const major = parseNvmrcMajor(readFileSync(join(root, '.nvmrc'), 'utf8'))
    expect(major).not.toBeNull()
    if (major === null) return

    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as PackageManifest
    expect(manifest.engines?.node).toBe(expectedEnginesNode(major))
  })

  it('.github/workflows/checks.yml reads .nvmrc at every setup-node step and never sets node-version', () => {
    const workflow = readFileSync(join(root, '.github', 'workflows', 'checks.yml'), 'utf8')
    const report = inspectChecksWorkflow(workflow)

    expect(report.nodeVersionLines).toEqual([])
    expect(report.setupNodeSteps.length).toBeGreaterThan(0)
    for (const step of report.setupNodeSteps) {
      expect(step.nodeVersionFiles).toEqual(['.nvmrc'])
    }
  })

  it('render.yaml exists and does not pin NODE_VERSION', () => {
    const renderConfig = readFileSync(join(root, 'render.yaml'), 'utf8')
    // Sanity check so this cannot pass vacuously on a blank file.
    expect(renderConfig).toContain('opencourier-backend')
    expect(findRenderNodeVersionLines(renderConfig)).toEqual([])
  })

  describe('parsers catch malformed and broken inputs', () => {
    it('parseNvmrcMajor accepts a single major line and rejects empty, multi-line, prefixed, or dotted values', () => {
      expect(parseNvmrcMajor('20\n')).toBe(20)
      expect(parseNvmrcMajor('22\r\n')).toBe(22)
      expect(parseNvmrcMajor('26')).toBe(26)

      expect(parseNvmrcMajor('')).toBeNull()
      expect(parseNvmrcMajor('\n')).toBeNull()
      expect(parseNvmrcMajor('   \n')).toBeNull()
      expect(parseNvmrcMajor('20\n22\n')).toBeNull()
      expect(parseNvmrcMajor('20\n\n')).toBeNull()
      expect(parseNvmrcMajor('\n20\n')).toBeNull()
      expect(parseNvmrcMajor('v18.16.0\n')).toBeNull()
      expect(parseNvmrcMajor('v20\n')).toBeNull()
      expect(parseNvmrcMajor('20.20.2\n')).toBeNull()
      expect(parseNvmrcMajor('lts/*\n')).toBeNull()
      expect(parseNvmrcMajor('0\n')).toBeNull()
      expect(parseNvmrcMajor(' 20\n')).toBeNull()
    })

    it('inspectChecksWorkflow catches node-version beside node-version-file and setup-node steps missing .nvmrc', () => {
      const yamlWithBoth = [
        '    steps:',
        '      - uses: actions/setup-node@abc # v7',
        '        with:',
        '          node-version-file: .nvmrc',
        '          node-version: 20',
      ].join('\n')
      const bothReport = inspectChecksWorkflow(yamlWithBoth)
      expect(bothReport.nodeVersionLines).toEqual(['node-version: 20'])
      expect(bothReport.setupNodeSteps).toEqual([{ uses: 'actions/setup-node@abc', nodeVersionFiles: ['.nvmrc'] }])

      const yamlWithSecondBadStep = [
        '    steps:',
        '      - name: First Node setup',
        "        uses: 'actions/setup-node@abc'",
        '        with:',
        "          node-version-file: '.nvmrc' # pinned to repo file",
        '      - uses: actions/setup-node@def',
        '        with:',
        '          cache: yarn',
      ].join('\n')
      const secondReport = inspectChecksWorkflow(yamlWithSecondBadStep)
      expect(secondReport.nodeVersionLines).toEqual([])
      expect(secondReport.setupNodeSteps).toEqual([
        { uses: 'actions/setup-node@abc', nodeVersionFiles: ['.nvmrc'] },
        { uses: 'actions/setup-node@def', nodeVersionFiles: [] },
      ])

      const yamlWithCommentOnly = [
        '    steps:',
        '      - uses: actions/setup-node@abc',
        '        with:',
        '          # node-version: 20',
        '          node-version-file: .nvmrc',
      ].join('\n')
      const commentReport = inspectChecksWorkflow(yamlWithCommentOnly)
      expect(commentReport.nodeVersionLines).toEqual([])
      expect(commentReport.setupNodeSteps[0]?.nodeVersionFiles).toEqual(['.nvmrc'])
    })

    it('findRenderNodeVersionLines catches NODE_VERSION in envVars and ignores comments', () => {
      const withPinnedNode = [
        '    envVars:',
        '      - key: NODE_ENV',
        '        value: production',
        '      - key: NODE_VERSION',
        '        value: 20.x',
      ].join('\n')
      expect(findRenderNodeVersionLines(withPinnedNode)).toEqual(['- key: NODE_VERSION'])

      const withCommentOnly = [
        '    envVars:',
        '      # Render reads .nvmrc when NODE_VERSION is omitted.',
        '      - key: NODE_ENV',
        '        value: production',
      ].join('\n')
      expect(findRenderNodeVersionLines(withCommentOnly)).toEqual([])
    })
  })
})
