import { ArgumentsHost, HttpException } from '@nestjs/common'
import * as fs from 'fs'
import * as path from 'path'
import * as ts from 'typescript'
import {
  ApiException,
  BoxOverCapacityException,
  CantUpdateDeliveryStatusError,
  CourierEmailTakenException,
  CourierPhoneTakenException,
  CredentialsChangedException,
  DeliveryCantBeAcceptedException,
  DeliveryOlderThanHistoryException,
  DispatchStoppedError,
  FinishAlreadyMovedException,
  LoginClosedException,
  OfferHasEndedException,
  PersonalDataWarningException,
  SosClosedException,
} from 'src/errors'
import { PERSONAL_DATA_WARNING_MESSAGE } from 'src/domains/location-note/personal-data-check'
import { CREDENTIALS_CHANGED_MESSAGE } from 'src/domains/auth/credentials-change'
import { HttpExceptionFilter } from 'src/filters/HttpExceptions.filter'
import { el } from './el'
import { en } from './en'

// Row 387: the sentences the server refuses with that have no code, so a Greek screen shows them in English. They are
// counted by file, in one list that may only get shorter.
//
// Did this test fail because of your change? Then:
//  - You wrote a new refusal a person reads: give the sentence a code in error-sentences.ts (or throw it with
//    `refusalBody`) and words in en.ts and el.ts. Do not raise a number for it.
//  - No person reads it (a fault, a developer's mistake): raise the file's `plain`, PLAIN_IN_ALL with it, and say why.
//  - You coded an old one: lower the file's `plain` and PLAIN_IN_ALL. A file with none left loses its line.
//
// Every `new XException(...)` / `new XError(...)` is read, not only `throw new`, so one built in a helper and returned
// counts too. server-sentences-guard.active.spec.ts stays: it is stricter on its own files. class-validator's 400 lists
// are not read here.
// Limit: this counts the calls in a file, not their words: swapping one plain sentence for another changes no number.

interface PlainRefusals {
  plain: number
  why: string
}

// Every `plain` below, added up. It may only go down.
const PLAIN_IN_ALL = 263

const PLAIN: Record<string, PlainRefusals> = {
  'decorators/refuseIfNotSentAsBoolean.decorator.ts': { plain: 1, why: 'shape check for a hand made request' },
  'decorators/refuseIfNotSentAsNumber.decorator.ts': { plain: 2, why: 'shape check for a hand made request' },
  'decorators/refuseIfNotSentAsString.decorator.ts': {
    plain: 1,
    why: `shape check for a hand made request; a caller's own message may be a coded sentence`,
  },
  'decorators/streetAsList.decorator.ts': { plain: 2, why: 'shape check for a hand made request' },
  'domains/auth/auth.domain.service.ts': {
    plain: 9,
    why: 'sign in, token and login refusals: the apps word them from the status',
  },
  'domains/auth/jwt/jwt-refresh.strategy.ts': {
    plain: 1,
    why: 'sign in, token and login refusals: the apps word them from the status',
  },
  'domains/auth/jwt/jwt.strategy.ts': {
    plain: 1,
    why: 'sign in, token and login refusals: the apps word them from the status',
  },
  'domains/auth/token.service.ts': {
    plain: 2,
    why: 'sign in, token and login refusals: the apps word them from the status',
  },
  'domains/chat/chat.domain.service.ts': { plain: 7, why: 'chat tags, lengths and unknown threads: not in row 387' },
  'domains/delivery-issue/delivery-issue.domain.service.ts': {
    plain: 1,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'domains/delivery/delivery.domain.service.ts': {
    plain: 14,
    why: `guidance on the admin's event route (row 411's Failed and spec 0110's three events too: no page offers them, so only a direct call reads it), the reassign refusal, and one refusal passed in a variable`,
  },
  'domains/delivery/utils/reassignment-payout.util.ts': {
    plain: 1,
    why: 'a payout policy that is not configured: the pages only offer configured ones',
  },
  'domains/location-note/location-note.domain.service.ts': {
    plain: 3,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'domains/product-report/product-report.domain.service.ts': { plain: 4, why: 'product reports: not in row 387' },
  'domains/saved-customer/saved-customer.domain.service.ts': {
    plain: 6,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387); a phone clash and an empty field have no code yet',
  },
  'middleware/AuthMiddleware.ts': {
    plain: 3,
    why: 'sign in, token and login refusals: the apps word them from the status',
  },
  'middleware/QueryMiddleware.ts': { plain: 1, why: 'shape check for a hand made request' },
  'persistence/repositories/courier-setting.repository.ts': {
    plain: 1,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'persistence/repositories/courier.repository.ts': {
    plain: 1,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'rest-api/auth/admin/auth.admin.rest-api.controller.ts': {
    plain: 1,
    why: 'sign in, token and login refusals: the apps word them from the status',
  },
  'rest-api/auth/courier/auth.courier.rest-api.controller.ts': {
    plain: 1,
    why: 'sign in, token and login refusals: the apps word them from the status',
  },
  'rest-api/auth/partner/auth.partner.rest-api.controller.ts': {
    plain: 1,
    why: 'sign in, token and login refusals: the apps word them from the status',
  },
  'rest-api/chat/admin/chat.admin.rest-api.controller.ts': { plain: 1, why: 'shape check for a hand made request' },
  'rest-api/chat/partner/chat.partner.rest-api.controller.ts': { plain: 1, why: `'no login' refusal: not in row 387` },
  'rest-api/config/public/config.public.rest-api.controller.ts': {
    plain: 2,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'rest-api/config/public/instance-details.public.rest-api.controller.ts': {
    plain: 2,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'rest-api/courier/admin/courier.admin.rest-api.controller.ts': {
    plain: 1,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'rest-api/courier/admin/courier.admin.rest-api.service.ts': {
    plain: 4,
    why: `"not found" (NOT_FOUND has no words, not in row 387) and 'no login' refusals`,
  },
  'rest-api/delivery-event/admin/history-range.ts': { plain: 3, why: 'shape check for a hand made request' },
  'rest-api/delivery-quote/partner/delivery-quote.partner.rest-api.service.ts': {
    plain: 1,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'rest-api/delivery/admin/delivery.admin.rest-api.controller.ts': {
    plain: 3,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'rest-api/delivery/admin/queries/delivery-finish-for-rider.admin.input.ts': {
    plain: 1,
    why: 'shape check for a hand made request',
  },
  'rest-api/delivery/admin/queries/delivery-food-outcome.admin.input.ts': {
    plain: 1,
    why: 'shape check for a hand made request',
  },
  'rest-api/delivery/admin/queries/delivery-submit-event.admin.input.ts': {
    plain: 1,
    why: 'shape check for a hand made request',
  },
  'rest-api/delivery/admin/queries/delivery-withdraw-offer.admin.input.ts': {
    plain: 1,
    why: 'shape check for a hand made request',
  },
  'rest-api/delivery/courier/cancelled-jobs.courier.service.ts': {
    plain: 6,
    why: `the cancelled job's food answer: not in row 387`,
  },
  'rest-api/delivery/courier/delivery.courier.rest-api.controller.ts': {
    plain: 1,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'rest-api/delivery/courier/delivery.courier.rest-api.service.ts': {
    plain: 11,
    why: `"not found" answers: NOT_FOUND has no words (not in row 387); a rider's cancel, which no screen offers`,
  },
  'rest-api/delivery/courier/dropoff-point.courier.service.ts': {
    plain: 2,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'rest-api/delivery/courier/hand-back.courier.service.ts': {
    plain: 2,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387); the hand back window, a sentence with a number',
  },
  'rest-api/delivery/courier/leave-wait.courier.service.ts': {
    plain: 1,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'rest-api/delivery/courier/route.courier.service.ts': {
    plain: 3,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'rest-api/delivery/partner/delivery.partner.rest-api.service.ts': {
    plain: 21,
    why: 'quote refusals and "not found" (not in row 387); several pass a mapped sentence in a variable',
  },
  'rest-api/delivery/partner/partner-delivery-list-filter.ts': { plain: 3, why: 'shape check for a hand made request' },
  'rest-api/delivery/partner/partner-history.ts': {
    plain: 1,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'rest-api/health/health.controller.ts': { plain: 1, why: 'a health probe, read by no person' },
  'rest-api/location-note/courier/location-note.courier.rest-api.service.ts': {
    plain: 5,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'rest-api/partner/admin/partner-webhook.admin.service.ts': {
    plain: 3,
    why: 'the webhook secret race and "not found"; the address check passes a mapped sentence in a variable',
  },
  'rest-api/partner/admin/partner.admin.rest-api.service.ts': {
    plain: 4,
    why: `USER_EXISTS, 'no login' and shared login refusals: not in row 387`,
  },
  'rest-api/partner/admin/saved-customer.admin.rest-api.controller.ts': {
    plain: 1,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'rest-api/partner/partner/partner.partner.rest-api.controller.ts': {
    plain: 1,
    why: `'no sign in' refusal: not in row 387`,
  },
  'rest-api/partner/partner/queries/saved-customer-list.args.ts': {
    plain: 1,
    why: 'shape check for a hand made request',
  },
  'rest-api/partner-charge/admin/queries/charge-correction.admin.input.ts': {
    plain: 1,
    why: 'shape check for a hand made request',
  },
  'rest-api/privacy-notice/public/privacy-notice.public.rest-api.controller.ts': {
    plain: 1,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'rest-api/testing/admin/testing.admin.rest-api.controller.ts': { plain: 2, why: 'testing routes only' },
  'rest-api/testing/admin/testing.admin.rest-api.service.ts': { plain: 3, why: 'testing routes only' },
  'rest-api/time-worked/admin/time-worked.admin.rest-api.controller.ts': {
    plain: 1,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'services/complaint/complaint.service.ts': {
    plain: 14,
    why: '"not found", photo storage and hand made request refusals the plan leaves out',
  },
  'services/courier-account/courier-account.service.ts': {
    plain: 4,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387); the deactivated account notice carries a phone number',
  },
  'services/dashboard-login/dashboard-login.service.ts': {
    plain: 2,
    why: 'hand made request refusals: the page checks these first',
  },
  'services/delivery-calculation/delivery-calculation.service.ts': {
    plain: 4,
    why: 'faults of a missing record or setting',
  },
  'services/delivery-event/delivery-event.service.ts': {
    plain: 8,
    why: 'developer guidance on events, offers already matched and "not found"',
  },
  'services/delivery-matching/delivery-matching.service.ts': {
    plain: 3,
    why: 'the matcher losing a race, and "not found"',
  },
  'services/dispatch-stop/dispatch-stop.service.ts': {
    plain: 1,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387)',
  },
  'services/partner-billing/partner-billing.service.ts': {
    plain: 14,
    why: 'billing refusals the page checks first, and "not found": not in row 387 (the already billed and waived ones carry their codes inside their classes)',
  },
  'services/charge-correction/charge-correction.service.ts': {
    plain: 1,
    why: 'the same value sent as from and to: the page only offers the other two',
  },
  'services/removal-request/removal-request.service.ts': {
    plain: 9,
    why: '"not found" answers: NOT_FOUND has no words (not in row 387); a reason with no label',
  },
  'services/review-request/review-request.service.ts': {
    plain: 4,
    why: 'an open review and the correction range (sentences with values), and "not found"',
  },
  'services/shift-slot/shift-slot.service.ts': { plain: 5, why: 'shift slots: not in row 387' },
  'services/socketio/socketio.adapter.ts': { plain: 5, why: 'socket refusals: the apps word them from the status' },
  'services/sos/sos.service.ts': {
    plain: 1,
    why: 'SOS_NOT_ACTIVE: the phone acts on the code and shows its own words',
  },
  'services/split-request/split-request.service.ts': {
    plain: 8,
    why: 'split refusals with a value or in a variable, and "not found": not in row 387',
  },
  'services/statement/statement.service.ts': { plain: 4, why: 'statement month and format refusals: not in row 387' },
  'services/taskBus/task-runner-secret.guard.ts': { plain: 1, why: 'the task runner secret: no person' },
  'services/time-worked/time-worked.service.ts': { plain: 8, why: 'date range refusals: not in row 387' },
  'shared-types/cart.ts': { plain: 6, why: `upstream's cart checks: not in row 387` },
}

// Faults no person is meant to read: the apps show their own words for a server fault, or handle the answer.
const NEVER_READ = new Set([
  'InconsistentDataError',
  'EnvVarMissingException',
  'InternalServerError',
  'InternalServerErrorException',
  'NotImplementedException',
  'StoredFileNotFoundError',
  'StorageNotConfiguredError',
  'GeocoderUnavailableError',
  'ChargesAlreadyBilledError',
  // adminweb's "Mark billed" dialog words this one from the ids it carries.
  'PartnerChargesAlreadyBilledException',
])

// Calls that build a refusal's body with a code of its own.
const CODED_BODIES = new Set(['refusalBody', 'settingRefusal'])

// A sentence with values, standing in for any coded one.
const sentenceOf = (code: string) => ({ code, params: {}, message: 'm' })

// Classes that always send a code with words: the code, and one of them as a caller would build it.
const CODED_CLASSES: Record<string, { code: string; build: () => ApiException | HttpException }> = {
  CantUpdateDeliveryStatusError: {
    code: 'CANT_UPDATE_DELIVERY_STATUS',
    build: () => new CantUpdateDeliveryStatusError('Delivery d-1 moved on'),
  },
  DeliveryCantBeAcceptedException: {
    code: 'DELIVERY_CANT_BE_ACCEPTED',
    build: () => new DeliveryCantBeAcceptedException('Delivery d-1'),
  },
  SosClosedException: { code: 'SOS_CLOSED', build: () => new SosClosedException() },
  // These two carry whatever code their sentence names.
  DispatchStoppedError: {
    code: 'DISPATCH_STOPPED',
    build: () => new DispatchStoppedError(sentenceOf('DISPATCH_STOPPED')),
  },
  DeliveryOlderThanHistoryException: {
    code: 'ORDER_OLDER_THAN_HISTORY',
    build: () => new DeliveryOlderThanHistoryException(sentenceOf('ORDER_OLDER_THAN_HISTORY')),
  },
  OfferHasEndedException: { code: 'OFFER_HAS_ENDED', build: () => new OfferHasEndedException() },
  LoginClosedException: { code: 'LOGIN_CLOSED', build: () => new LoginClosedException(403) },
  CredentialsChangedException: {
    code: 'CREDENTIALS_CHANGED',
    build: () => new CredentialsChangedException(CREDENTIALS_CHANGED_MESSAGE),
  },
  PersonalDataWarningException: {
    code: 'PERSONAL_DATA_WARNING',
    build: () => new PersonalDataWarningException(PERSONAL_DATA_WARNING_MESSAGE),
  },
  FinishAlreadyMovedException: { code: 'FINISH_ALREADY_MOVED', build: () => new FinishAlreadyMovedException(false) },
  BoxOverCapacityException: { code: 'BOX_OVER_CAPACITY', build: () => new BoxOverCapacityException(80, 50) },
  CourierEmailTakenException: { code: 'COURIER_EMAIL_TAKEN', build: () => new CourierEmailTakenException() },
  CourierPhoneTakenException: { code: 'COURIER_PHONE_TAKEN', build: () => new CourierPhoneTakenException() },
}

const SRC = path.resolve(__dirname, '..')

function parse(text: string): ts.SourceFile {
  return ts.createSourceFile('source.ts', text, ts.ScriptTarget.ES2020, true)
}

function forEachNode(node: ts.Node, see: (node: ts.Node) => void): void {
  see(node)
  ts.forEachChild(node, (child) => forEachNode(child, see))
}

// The names on the left of each pair of `ERROR_SENTENCE_CODES`, read from the array itself.
function mappedConstants(text: string): Set<string> {
  const names = new Set<string>()
  forEachNode(parse(text), (node) => {
    if (!ts.isVariableDeclaration(node) || node.name.getText() !== 'ERROR_SENTENCE_CODES') return
    if (!node.initializer || !ts.isArrayLiteralExpression(node.initializer)) return
    for (const pair of node.initializer.elements) {
      if (ts.isArrayLiteralExpression(pair) && pair.elements[0]) names.add(pair.elements[0].getText())
    }
  })
  return names
}

// Whether what a refusal is built with brings a code.
function brings(argument: ts.Expression, mapped: Set<string>): boolean {
  if (ts.isParenthesizedExpression(argument)) return brings(argument.expression, mapped)
  if (ts.isConditionalExpression(argument)) {
    return brings(argument.whenTrue, mapped) && brings(argument.whenFalse, mapped)
  }
  if (ts.isBinaryExpression(argument)) {
    const either = [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken]
    return (
      either.includes(argument.operatorToken.kind) && brings(argument.left, mapped) && brings(argument.right, mapped)
    )
  }
  if (ts.isCallExpression(argument)) return CODED_BODIES.has(argument.expression.getText())
  if (ts.isObjectLiteralExpression(argument)) {
    return argument.properties.some((property) => property.name?.getText() === 'code')
  }
  return mapped.has(argument.getText())
}

// How many refusals in a source text have no code.
function plainRefusalsIn(text: string, mapped: Set<string>): number {
  let count = 0
  forEachNode(parse(text), (node) => {
    if (!ts.isNewExpression(node)) return
    // `errors.BadRequestException` and `BadRequestException` are the same class to this check.
    const name = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText()
    if (!/(Exception|Error)$/.test(name) || name === 'Error') return
    if (NEVER_READ.has(name) || Object.prototype.hasOwnProperty.call(CODED_CLASSES, name)) return
    const argument = node.arguments?.[0]
    if (!argument || !brings(argument, mapped)) count += 1
  })
  return count
}

// Every source file, as a path under src/. errors.ts only declares the classes; the seeds run by hand.
function sourceFiles(dir = SRC): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) return ['node_modules', 'client', 'db-seeds'].includes(entry.name) ? [] : sourceFiles(full)
    const file = path.relative(SRC, full).split(path.sep).join('/')
    return /\.ts$/.test(file) && !/\.(spec|d)\.ts$/.test(file) && file !== 'errors.ts' ? [file] : []
  })
}

// What is wrong with the list, one sentence each, so a failure says what to do. Empty means it is true.
function problems(list: Record<string, PlainRefusals>, found: Map<string, number>): string[] {
  const files = new Set([...Object.keys(list), ...found.keys()])
  return [...files].flatMap((file) => {
    const listed = list[file]?.plain ?? 0
    const real = found.get(file) ?? 0
    if (listed === real && (real > 0 || !list[file])) return []
    return [
      `${file} has ${real} refusals with no code, the list says ${listed}: give the sentence a code and words in both ` +
        `languages, or, when no person reads it, change the file's number with the reason`,
    ]
  })
}

const MAPPED = mappedConstants(fs.readFileSync(path.join(__dirname, 'error-sentences.ts'), 'utf8'))

describe('refusals a person can only read in English (row 387)', () => {
  test('the list is true', () => {
    const found = new Map(
      sourceFiles()
        .map((file): [string, number] => [file, plainRefusalsIn(fs.readFileSync(path.join(SRC, file), 'utf8'), MAPPED)])
        .filter(([, plain]) => plain > 0)
    )
    expect(problems(PLAIN, found)).toEqual([])
  })

  test('the sum is the debt in one number, and it may only go down', () => {
    expect(Object.values(PLAIN).reduce((total, { plain }) => total + plain, 0)).toBe(PLAIN_IN_ALL)
  })

  test('every line says why', () => {
    expect(Object.entries(PLAIN).filter(([, line]) => line.why.trim() === '')).toEqual([])
  })

  test('the mapped names are read from the array, not from the lines around it', () => {
    expect(MAPPED.size).toBeGreaterThan(150)
    expect(MAPPED).toContain('ORDER_HAS_RIDER_MESSAGE')
    expect(MAPPED).toContain('DISPATCH_STOP_SENTENCES.startPast')
    // The last lines of error-sentences.ts hold `([sentence, code])`, which is not a mapped constant.
    expect(MAPPED).not.toContain('sentence')
  })
})

describe('the classes the check trusts really send a code with words', () => {
  // The answer the real filter gives.
  function wireCode(refusal: ApiException | HttpException): unknown {
    const json = jest.fn()
    const response = { status: () => ({ json }) }
    const host = { getType: () => 'http', switchToHttp: () => ({ getResponse: () => response }) }
    new HttpExceptionFilter().catch(refusal, host as unknown as ArgumentsHost)
    return json.mock.calls[0][0].code
  }

  const english: Record<string, string> = en.server.error
  const greek: Record<string, string> = el.server.error

  test.each(Object.entries(CODED_CLASSES))('%s', (_name, { code, build }) => {
    expect(wireCode(build())).toBe(code)
    // The two that carry their sentence's own code have words for each such code elsewhere; a made up one has none.
    if (code === 'DISPATCH_STOPPED') return
    expect(english[code]).toBeTruthy()
    expect(greek[code]).toMatch(/[Α-Ωα-ω]/)
  })
})

// The check's own test: a check that finds nothing anywhere would pass too.
describe('what the check catches', () => {
  const mapped = mappedConstants(`
    export const ERROR_SENTENCE_CODES = [
      [KNOWN, 'KNOWN'],
      [GROUP.known, 'GROUP_KNOWN'],
    ]
    const BY_SENTENCE = ERROR_SENTENCE_CODES.map(([sentence, code]) => [sentence, code])
  `)

  test.each([
    ['a plain string', "throw new ConflictException('x')"],
    ['a template', 'throw new errors.BadRequestException(`Delivery ${id}`)'],
    ['a string behind ??', "throw new NotFoundException(KNOWN ?? 'x')"],
    ['a string behind ||', "throw new NotFoundException(value || 'x')"],
    ['a string in one branch of ?:', "throw new ConflictException(ok ? KNOWN : 'x')"],
    ['an unmapped constant', 'throw new ConflictException(OTHER_SENTENCE)'],
    ['one built in a helper and returned', "function f() { return new BadRequestException('x') }"],
    ['a variable named sentence', 'throw new ConflictException(sentence)'],
    ['no sentence at all', 'throw new NotFoundException()'],
    ['another call', 'throw new ConflictException(String(value))'],
    ['an object with no code', "throw new ConflictException({ message: 'x' })"],
  ])('counts %s', (_what, source) => {
    expect(plainRefusalsIn(source, mapped)).toBe(1)
  })

  test.each([
    ['a coded body', 'throw new ConflictException(refusalBody(HttpStatus.CONFLICT, value))'],
    ['an object with a code', "throw new ConflictException({ code: 'X', message: 'x' })"],
    ['a mapped constant', 'throw new ConflictException(KNOWN)'],
    ['a mapped group key, behind ?:', 'throw new ConflictException(ok ? KNOWN : GROUP.known)'],
    ['a coded class', 'throw new CantUpdateDeliveryStatusError(`Delivery ${id}`)'],
    ['a class never read', "throw new InconsistentDataError('x')"],
    ['a plain Error', "throw new Error('x')"],
    ['a comment', "// throw new ConflictException('x')"],
  ])('passes %s', (_what, source) => {
    expect(plainRefusalsIn(source, mapped)).toBe(0)
  })

  const listed = { 'a.ts': { plain: 2, why: 'w' } }

  test.each([
    ['nothing, when the list is true', { 'a.ts': 2 }, 0],
    ['a new file', { 'a.ts': 2, 'b.ts': 1 }, 1],
    ['a higher number', { 'a.ts': 3 }, 1],
    ['a lower number', { 'a.ts': 1 }, 1],
    ['a line for a file with none left', {}, 1],
  ])('finds %s', (_what, found, count) => {
    expect(problems(listed, new Map(Object.entries(found)))).toHaveLength(count)
  })
})
