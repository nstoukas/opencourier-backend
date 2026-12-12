// Row 251 guard: fails when a plain English refusal or hardcoded English chat line creeps back
// into the three paths fixed by row 251:
//   1. Partner quote controller (src/rest-api/delivery-quote/partner/delivery-quote.partner.rest-api.controller.ts)
//   2. Instance config numeric setting validation (NUMERIC_SETTING_RULES loop in src/domains/config/instance-config.domain.service.ts)
//   3. Delivery issue report chat line (src/domains/delivery-issue/delivery-issue.domain.service.ts)
// Row 252 widened it: every throw in the instance config service (the whole settings save, not only the
// number loop), plain strings hidden behind `??`, `||` or one branch of `? :`, a thrown constant that has no
// code in error-sentences.ts, and a coded refusal whose code has no words in en.ts and el.ts.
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
  // Row 252: `a ?? 'plain'` and `a || 'plain'` can still send the plain string, like `+` always does.
  if (
    ts.isBinaryExpression(expr) &&
    (expr.operatorToken.kind === ts.SyntaxKind.PlusToken ||
      expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      expr.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return isPlainStringOrTemplate(expr.left) || isPlainStringOrTemplate(expr.right)
  }
  // Row 252: one plain branch is enough for a person to read it.
  if (ts.isConditionalExpression(expr)) {
    return isPlainStringOrTemplate(expr.whenTrue) || isPlainStringOrTemplate(expr.whenFalse)
  }
  return false
}

// Row 252: the text of error-sentences.ts, where every fixed sentence is imported and mapped to its code.
const ERROR_SENTENCES_TEXT = fs.readFileSync(path.join(ROOT, 'src', 'localization', 'error-sentences.ts'), 'utf8')

// Row 252: a thrown constant (`X` or `GROUP.key`) is fine only when error-sentences.ts maps it to a code;
// anything else of that shape (a variable holding an English sentence, `checked.refusal`) is an offence.
// A call (`refusalBody(...)`) passes: it carries its own code.
function isUnmappedConstant(node: ts.Expression, mappedText: string): boolean {
  const expr = unwrapParens(node)
  if (ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr)) {
    const name = expr.getText()
    return !new RegExp(`\\[${name.replace(/[.$]/g, '\\$&')},`).test(mappedText)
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

// Finds `throw new *Exception(<plain string or template literal>)` inside a given AST subtree. Row 252: with
// `mappedText` (error-sentences.ts), also a thrown constant that is not mapped to a code there.
// Its limit (accepted at row 252's review): it sees only `throw new X(...)` written in one statement. An exception
// built elsewhere and thrown later (`return new BadRequestException('…')` in a helper, `const e = new …; throw e`),
// an object first argument (`new X({ message: '…' })`) and a call as the argument all pass unchecked.
function plainStringExceptionThrowsInNode(
  name: string,
  source: ts.SourceFile,
  root: ts.Node,
  mappedText?: string
): string[] {
  const offences: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isThrowStatement(node) && node.expression) {
      const thrown = unwrapParens(node.expression)
      if (ts.isNewExpression(thrown) && isNestExceptionConstructor(thrown.expression)) {
        const firstArg = thrown.arguments?.[0]
        if (
          firstArg &&
          (isPlainStringOrTemplate(firstArg) || (mappedText !== undefined && isUnmappedConstant(firstArg, mappedText)))
        ) {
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

function scanPartnerQuoteController(
  name: string,
  text: string,
  mappedText: string = ERROR_SENTENCES_TEXT
): { throwCount: number; offences: string[] } {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  let throwCount = 0
  const countThrows = (node: ts.Node) => {
    if (ts.isThrowStatement(node)) throwCount += 1
    ts.forEachChild(node, countThrows)
  }
  countThrows(source)

  return {
    throwCount,
    offences: plainStringExceptionThrowsInNode(name, source, source, mappedText),
  }
}

// Row 252: the whole settings save. Every `throw new *Exception(...)` in the file must carry a code (a call such
// as refusalBody, or a mapped constant), and every code a coded refusal names (`settingRefusal('CODE', ...)`, or
// a `code: 'CODE'` in a returned sentence) must have words in both languages.
function scanCodedRefusalFile(
  name: string,
  text: string,
  mappedText: string = ERROR_SENTENCES_TEXT
): { exceptionThrows: number; codes: string[]; offences: string[] } {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true)
  let exceptionThrows = 0
  const codes: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isThrowStatement(node) && node.expression) {
      const thrown = unwrapParens(node.expression)
      if (ts.isNewExpression(thrown) && isNestExceptionConstructor(thrown.expression)) exceptionThrows += 1
    }
    if (ts.isCallExpression(node) && node.expression.getText() === 'settingRefusal') {
      const first = node.arguments[0]
      if (first && ts.isStringLiteral(first)) codes.push(first.text)
    }
    if (ts.isPropertyAssignment(node) && node.name.getText() === 'code' && ts.isStringLiteral(node.initializer)) {
      codes.push(node.initializer.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  // The `server.error` texts of one language, read as a plain lookup by code.
  const hasWords = (errors: Record<string, string>, code: string) =>
    typeof errors[code] === 'string' && errors[code].trim().length > 0
  const offences = [
    ...plainStringExceptionThrowsInNode(name, source, source, mappedText),
    ...codes
      .filter((code) => !hasWords(en.server.error, code) || !hasWords(el.server.error, code))
      .map((code) => `${name}: ${code} has no words`),
  ]
  return { exceptionThrows, codes, offences }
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

  // Row 252: the whole settings save, and the two helpers that build its returned refusals.
  test.each([
    [INSTANCE_CONFIG_SERVICE_REL, 4, 25],
    [path.join('src', 'domains', 'delivery', 'box.ts'), 0, 1],
    [path.join('src', 'domains', 'config', 'chat-quick-replies.ts'), 0, 5],
  ])('%s throws no plain or unmapped refusal, and every code it names has words', (rel, minThrows, minCodes) => {
    const result = scanCodedRefusalFile(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8'))
    // Floors, so the scan cannot pass on a file it did not read.
    expect(result.exceptionThrows).toBeGreaterThanOrEqual(minThrows)
    expect(result.codes.length).toBeGreaterThanOrEqual(minCodes)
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

      const result = scanPartnerQuoteController('sample-controller.ts', sample, '  [QUOTE_OUTSIDE_AREA_SENTENCE, ')
      expect(result.offences).toEqual([
        'sample-controller.ts:1',
        'sample-controller.ts:2',
        'sample-controller.ts:3',
      ])
    })

    test('row 252: catches a plain string behind ?? or ||, in one branch of ? :, and an unmapped constant', () => {
      const sample = [
        "throw new ConflictException(sentence ? refusalBody(409, sentence) : message ?? 'Plain English.')",
        "throw new ConflictException(message || 'Plain English.')",
        "throw new ConflictException(sentence ? refusalBody(409, sentence) : 'Plain English.')",
        'throw new BadRequestException(SOME_UNMAPPED_SENTENCE)',
        'throw new BadRequestException(checked.refusal)',
        'throw new BadRequestException(MAPPED_SENTENCE)',
        'throw new BadRequestException(refusalBody(400, checked.refusal))',
      ].join('\n')

      const result = scanCodedRefusalFile('sample-config.ts', sample, '  [MAPPED_SENTENCE, ')
      expect(result.offences).toEqual([
        'sample-config.ts:1',
        'sample-config.ts:2',
        'sample-config.ts:3',
        'sample-config.ts:4',
        'sample-config.ts:5',
      ])
    })

    test('row 252: catches a coded refusal whose code has no words', () => {
      const sample = [
        "throw settingRefusal('SETTING_MAX', { setting: 'x', max: 1 }, 'x must be 1 or less')",
        "throw settingRefusal('SETTING_NO_SUCH_CODE', { setting: 'x' }, 'x is wrong')",
        "return { code: 'SETTING_ALSO_MISSING', params: {}, message: 'wrong' }",
      ].join('\n')

      const result = scanCodedRefusalFile('sample-config.ts', sample, '')
      expect(result.codes).toEqual(['SETTING_MAX', 'SETTING_NO_SUCH_CODE', 'SETTING_ALSO_MISSING'])
      expect(result.offences).toEqual([
        'sample-config.ts: SETTING_NO_SUCH_CODE has no words',
        'sample-config.ts: SETTING_ALSO_MISSING has no words',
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
