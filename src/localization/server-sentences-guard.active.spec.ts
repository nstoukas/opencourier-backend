// Row 251 guard: fails when a plain English refusal or hardcoded English chat line creeps back
// into the three paths fixed by row 251:
//   1. Partner quote controller (src/rest-api/delivery-quote/partner/delivery-quote.partner.rest-api.controller.ts)
//   2. Instance config numeric setting validation (NUMERIC_SETTING_RULES loop in src/domains/config/instance-config.domain.service.ts)
//   3. Delivery issue report chat line (src/domains/delivery-issue/delivery-issue.domain.service.ts)
//
// Uses the TypeScript AST parser (like event-message-guard.active.spec.ts) so multiline strings,
// template literals and concatenations are all caught reliably.
import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'
import { EnumDeliveryIssueReason } from '@prisma/types'
import { el } from './el'
import { en } from './en'
import { translate } from './translate'

const ROOT = path.resolve(__dirname, '../..')

const PARTNER_QUOTE_CONTROLLER_REL = path.join(
  'src',
  'rest-api',
  'delivery-quote',
  'partner',
  'delivery-quote.partner.rest-api.controller.ts'
)
const INSTANCE_CONFIG_SERVICE_REL = path.join('src', 'domains', 'config', 'instance-config.domain.service.ts')
const DELIVERY_ISSUE_SERVICE_REL = path.join('src', 'domains', 'delivery-issue', 'delivery-issue.domain.service.ts')

function unwrapParens(node: ts.Expression): ts.Expression {
  let current = node
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression
  }
  return current
}

// True when an expression builds a plain string or template literal directly (rather than passing
// a coded sentence via refusalBody(...) or a mapped exported constant).
function isPlainStringOrTemplate(node: ts.Expression): boolean {
  const expr = unwrapParens(node)
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr) || ts.isTemplateExpression(expr)) {
    return true
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return isPlainStringOrTemplate(expr.left) || isPlainStringOrTemplate(expr.right)
  }
  if (ts.isConditionalExpression(expr)) {
    return isPlainStringOrTemplate(expr.whenTrue) && isPlainStringOrTemplate(expr.whenFalse)
  }
  return false
}

// True when `new X(...)` instantiates a Nest HTTP exception (e.g. BadRequestException,
// ServiceUnavailableException, common.ConflictException).
function isNestExceptionConstructor(expr: ts.Expression): boolean {
  const target = unwrapParens(expr)
  if (ts.isIdentifier(target)) {
    return target.text.endsWith('Exception')
  }
  if (ts.isPropertyAccessExpression(target)) {
    return target.name.text.endsWith('Exception')
  }
  return false
}

// Finds `throw new *Exception(<plain string or template literal>)` inside a given AST subtree.
function plainStringExceptionThrowsInNode(name: string, source: ts.SourceFile, root: ts.Node): string[] {
  const offences: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isThrowStatement(node) && node.expression) {
      const thrown = unwrapParens(node.expression)
      if (ts.isNewExpression(thrown) && isNestExceptionConstructor(thrown.expression)) {
        const firstArg = thrown.arguments?.[0]
        if (firstArg && isPlainStringOrTemplate(firstArg)) {
          const { line } = source.getLineAndCharacterOfPosition(node.getStart())
          offences.push(`${name}:${line + 1}`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return offences
}

function scanPartnerQuoteController(name: string, text: string): { throwCount: number; offences: string[] } {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  let throwCount = 0
  const countThrows = (node: ts.Node) => {
    if (ts.isThrowStatement(node)) throwCount += 1
    ts.forEachChild(node, countThrows)
  }
  countThrows(source)

  return {
    throwCount,
    offences: plainStringExceptionThrowsInNode(name, source, source),
  }
}

function scanNumericSettingValidation(
  name: string,
  text: string
): { loopCount: number; throwCount: number; usesRefusalBodyInHelper: boolean; offences: string[] } {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  let loopCount = 0
  let throwCount = 0
  let usesRefusalBodyInHelper = false
  const offences: string[] = []

  const visit = (node: ts.Node) => {
    // Check that settingRefusal itself passes refusalBody(...) into BadRequestException.
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'settingRefusal' && node.body) {
      const checkHelper = (inner: ts.Node) => {
        if (ts.isCallExpression(inner) && inner.expression.getText() === 'refusalBody') {
          usesRefusalBodyInHelper = true
        }
        ts.forEachChild(inner, checkHelper)
      }
      checkHelper(node.body)
    }

    // Check every throw inside `for (... of NUMERIC_SETTING_RULES)`.
    if (ts.isForOfStatement(node) && node.expression.getText() === 'NUMERIC_SETTING_RULES') {
      loopCount += 1
      const countThrows = (inner: ts.Node) => {
        if (ts.isThrowStatement(inner)) throwCount += 1
        ts.forEachChild(inner, countThrows)
      }
      countThrows(node.statement)
      offences.push(...plainStringExceptionThrowsInNode(name, source, node.statement))
    }

    ts.forEachChild(node, visit)
  }
  visit(source)

  return { loopCount, throwCount, usesRefusalBodyInHelper, offences }
}

// Checks delivery-issue.domain.service.ts:
// - must not import or reference DELIVERY_ISSUE_REASON_TO_HUMAN
// - addChatLine must call translate(..., 'server.chat.REPORT_LINE', ...)
// - addChatLine (outside its catch block) must not contain English string/template literals
//   (other than the 'server.chat.REPORT_LINE' translation key itself).
function scanDeliveryIssueService(
  name: string,
  text: string
): { foundAddChatLine: boolean; usesReportLineKey: boolean; offences: string[] } {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  const offences: string[] = []
  let foundAddChatLine = false
  let usesReportLineKey = false

  // Helper: is this string literal the key argument `'server.chat.REPORT_LINE'` of a `translate(...)` call?
  const isTranslateReportKey = (node: ts.Node): boolean =>
    ts.isStringLiteral(node) &&
    node.text === 'server.chat.REPORT_LINE' &&
    ts.isCallExpression(node.parent) &&
    node.parent.expression.getText() === 'translate' &&
    node.parent.arguments[1] === node

  const visitFile = (node: ts.Node) => {
    if (ts.isIdentifier(node) && node.text === 'DELIVERY_ISSUE_REASON_TO_HUMAN') {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart())
      offences.push(`${name}:${line + 1} references DELIVERY_ISSUE_REASON_TO_HUMAN`)
    }

    if (ts.isMethodDeclaration(node) && node.name.getText() === 'addChatLine' && node.body) {
      foundAddChatLine = true
      const visitMethod = (inner: ts.Node) => {
        // Leave the catch block alone: logger.error(...) writes internal server logs, not user chat text.
        if (ts.isCatchClause(inner)) return

        if (isTranslateReportKey(inner)) {
          usesReportLineKey = true
          return
        }

        if (
          ts.isStringLiteral(inner) ||
          ts.isNoSubstitutionTemplateLiteral(inner) ||
          ts.isTemplateHead(inner) ||
          ts.isTemplateMiddle(inner) ||
          ts.isTemplateTail(inner)
        ) {
          if (/[A-Za-z]/.test(inner.text)) {
            const { line } = source.getLineAndCharacterOfPosition(inner.getStart())
            offences.push(`${name}:${line + 1} hardcoded literal in addChatLine: ${JSON.stringify(inner.text)}`)
          }
        }

        ts.forEachChild(inner, visitMethod)
      }
      visitMethod(node.body)
    }

    ts.forEachChild(node, visitFile)
  }
  visitFile(source)

  if (foundAddChatLine && !usesReportLineKey) {
    offences.push(`${name}: addChatLine does not call translate(..., 'server.chat.REPORT_LINE', ...)`)
  }

  return { foundAddChatLine, usesReportLineKey, offences }
}

describe('Row 251 guard: no plain English refusals or chat lines on these paths', () => {
  test('partner quote controller never throws a Nest exception with a plain string or template literal', () => {
    const fullPath = path.join(ROOT, PARTNER_QUOTE_CONTROLLER_REL)
    const content = fs.readFileSync(fullPath, 'utf8')
    const result = scanPartnerQuoteController(PARTNER_QUOTE_CONTROLLER_REL, content)

    // Guard must actually see the controller's throws so it cannot pass on an empty file.
    expect(result.throwCount).toBeGreaterThanOrEqual(4)
    expect(result.offences).toEqual([])
  })

  test('instance config numeric setting validation uses coded refusals, never plain string or template throws', () => {
    const fullPath = path.join(ROOT, INSTANCE_CONFIG_SERVICE_REL)
    const content = fs.readFileSync(fullPath, 'utf8')
    const result = scanNumericSettingValidation(INSTANCE_CONFIG_SERVICE_REL, content)

    expect(result.loopCount).toBe(1)
    expect(result.throwCount).toBeGreaterThanOrEqual(8)
    expect(result.usesRefusalBodyInHelper).toBe(true)
    expect(result.offences).toEqual([])
  })

  test('delivery-issue.domain.service.ts translates the chat line without DELIVERY_ISSUE_REASON_TO_HUMAN or English literals', () => {
    const fullPath = path.join(ROOT, DELIVERY_ISSUE_SERVICE_REL)
    const content = fs.readFileSync(fullPath, 'utf8')
    const result = scanDeliveryIssueService(DELIVERY_ISSUE_SERVICE_REL, content)

    expect(result.foundAddChatLine).toBe(true)
    expect(result.usesReportLineKey).toBe(true)
    expect(result.offences).toEqual([])
  })

  describe('guard self-tests: each scanner catches the bug it guards against', () => {
    test('catches plain string, template literal and concatenated string throws in partner quote controller', () => {
      const sample = [
        "throw new ServiceUnavailableException('Pickup or dropoff location is beyond the geo area this instance serves.')",
        'throw new ServiceUnavailableException(`No couriers are currently available`)',
        "throw new BadRequestException('Bad ' + reason)",
        'throw new ServiceUnavailableException(QUOTE_OUTSIDE_AREA_SENTENCE)',
        'throw new ConflictException(sentence ? refusalBody(409, sentence) : fallback)',
      ].join('\n')

      const result = scanPartnerQuoteController('sample-controller.ts', sample)
      expect(result.offences).toEqual([
        'sample-controller.ts:1',
        'sample-controller.ts:2',
        'sample-controller.ts:3',
      ])
    })

    test('catches a plain BadRequestException template literal inside the NUMERIC_SETTING_RULES loop', () => {
      const sample = [
        'for (const rule of NUMERIC_SETTING_RULES) {',
        '  if (value > rule.max) {',
        '    throw new BadRequestException(`${rule.key} must be ${rule.max} or less`)',
        '  }',
        '  throw settingRefusal("SETTING_MIN", { setting: rule.key, min: 1 }, `${rule.key} must be 1 or more`)',
        '}',
      ].join('\n')

      const result = scanNumericSettingValidation('sample-config.ts', sample)
      expect(result.loopCount).toBe(1)
      expect(result.offences).toEqual(['sample-config.ts:3'])
    })

    test('catches DELIVERY_ISSUE_REASON_TO_HUMAN and hardcoded English "Reported: " in addChatLine', () => {
      const sampleWithMap = [
        "import { DELIVERY_ISSUE_REASON_TO_HUMAN } from 'src/shared-types/delivery-issue'",
        'class Svc {',
        '  private async addChatLine(issue: any) {',
        '    const words = `Reported: ${DELIVERY_ISSUE_REASON_TO_HUMAN[issue.reason]}`',
        '    await this.chatDomainService.addSystemLine(issue.courierId, issue.deliveryId, words)',
        '  }',
        '}',
      ].join('\n')

      const mapResult = scanDeliveryIssueService('sample-issue.ts', sampleWithMap)
      expect(mapResult.usesReportLineKey).toBe(false)
      expect(mapResult.offences.length).toBeGreaterThanOrEqual(3)
      expect(mapResult.offences.some((o) => o.includes('DELIVERY_ISSUE_REASON_TO_HUMAN'))).toBe(true)
      expect(mapResult.offences.some((o) => o.includes('Reported: '))).toBe(true)

      const sampleEnglishLiteral = [
        'class Svc {',
        '  private async addChatLine(issue: any) {',
        '    const words = `Reported: ${issue.reason}`',
        '    await this.chatDomainService.addSystemLine(issue.courierId, issue.deliveryId, words)',
        '  }',
        '}',
      ].join('\n')

      const literalResult = scanDeliveryIssueService('sample-issue-2.ts', sampleEnglishLiteral)
      expect(literalResult.offences.some((o) => o.includes('Reported: '))).toBe(true)
    })
  })

  describe('row 251 copy completeness in en.ts and el.ts', () => {
    const newErrorCodes = [
      'QUOTE_OUTSIDE_AREA',
      'QUOTE_NO_COURIER',
      'SETTING_NOT_NUMBER',
      'SETTING_NEGATIVE',
      'SETTING_WHOLE_CENTS',
      'SETTING_WHOLE_NUMBER',
      'SETTING_ZERO_REFUSED',
      'SETTING_MIN',
      'SETTING_MIN_OR_OFF',
      'SETTING_MAX',
    ] as const

    test('every new error code has non-empty English and Greek copy with Greek words', () => {
      for (const code of newErrorCodes) {
        const enText = en.server.error[code]
        const elText = el.server.error[code]
        expect(typeof enText).toBe('string')
        expect(enText.trim().length).toBeGreaterThan(0)
        expect(typeof elText).toBe('string')
        expect(elText.trim().length).toBeGreaterThan(0)
        expect(elText).not.toBe(enText)
        expect(elText).toMatch(/[Α-Ωα-ωΆ-Ώά-ώ]/)
      }
    })

    test('server.chat.REPORT_LINE renders every delivery issue reason in Greek and English', () => {
      for (const reason of Object.values(EnumDeliveryIssueReason)) {
        const elLine = translate('el', 'server.chat.REPORT_LINE', { reason })
        const enLine = translate('en', 'server.chat.REPORT_LINE', { reason })

        expect(elLine).toBe(`Αναφορά: ${el.server.enum.deliveryIssueReason[reason]}`)
        expect(enLine).toBe(`Reported: ${en.server.enum.deliveryIssueReason[reason]}`)
        expect(elLine).not.toContain(reason)
        expect(enLine).not.toContain(reason)
      }
    })
  })
})
